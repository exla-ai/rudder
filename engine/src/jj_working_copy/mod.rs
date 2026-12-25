//! jj working copy backed by a copy-on-write overlay fork.
//!
//! The directory an agent works in is an OverlayFS mount (mounted by the
//! workspace namespace helper, see `workspace/linux.rs`):
//!
//! - lower: a read-only directory holding one jj tree, materialized once into a
//!   shared cache (`lowers/<tree-key>`) and reused by every fork of that tree.
//!   A stacked warm snapshot's top layer lists its whole stack in
//!   `<dir>.lowerdir` (see [`lower_layers`]); the mount helper passes that list.
//! - upper: this working copy's private changes (`<state>/upper`);
//! - work: OverlayFS scratch (`<state>/work`).
//!
//! Creating a fork of a tree whose lower already exists copies no file bytes:
//! it is two empty directories plus a small state file.
//!
//! Snapshot reads only the upper layer: regular files and symlinks there are
//! changed or added paths, character devices 0/0 are whiteouts (deletions) and
//! directories with `user.overlay.opaque=y` replace the lower directory. It
//! never scans the full tree. Check-out points the lower layer at the new
//! tree's cached directory and resets the upper layer; no per-fork file copies.
//!
//! Limits (callers fall back to jj's `LocalWorkingCopy` there):
//! - Linux only (rootless OverlayFS with `userxattr`). macOS uses jj's local
//!   working copy.
//! - Sparse patterns are not supported (always the whole tree).
//! - Conflicted paths are left out of the lower directory (or, in a live
//!   mount, removed through it); they stay conflicted in snapshots until the
//!   agent writes the path. Conflict markers are not materialized or parsed.
//! - Outside the fork's namespace, `check_out` swaps the lower directory and
//!   resets the upper; the next mount shows the new tree. Inside it (an
//!   agent's own `jj new`, `jj rebase`, `jj edit`), the overlay is live and
//!   keeps the lower it was mounted with, so `check_out` writes the difference
//!   through the mount instead and the upper records it.
//! - The `.jj` and `.git` entries at the root of the upper layer are ignored.

use std::fs;
use std::fs::File;
use std::io::Write as _;
use std::os::unix::fs::FileTypeExt as _;
use std::os::unix::fs::MetadataExt as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context as _;
use async_trait::async_trait;
use futures::StreamExt as _;
use jj_lib::backend::CopyId;
use jj_lib::backend::TreeId;
use jj_lib::backend::TreeValue;
use jj_lib::commit::Commit;
use jj_lib::conflict_labels::ConflictLabels;
use jj_lib::gitignore::GitIgnoreFile;
use jj_lib::matchers::EverythingMatcher;
use jj_lib::matchers::PrefixMatcher;
use jj_lib::merge::Merge;
use jj_lib::merge::MergedTreeValue;
use jj_lib::merged_tree::MergedTree;
use jj_lib::merged_tree_builder::MergedTreeBuilder;
use jj_lib::object_id::ObjectId as _;
use jj_lib::op_store::OperationId;
use jj_lib::ref_name::WorkspaceName;
use jj_lib::ref_name::WorkspaceNameBuf;
use jj_lib::repo_path::RepoPath;
use jj_lib::repo_path::RepoPathBuf;
use jj_lib::settings::UserSettings;
use jj_lib::store::Store;
use jj_lib::working_copy::CheckoutError;
use jj_lib::working_copy::CheckoutStats;
use jj_lib::working_copy::LockedWorkingCopy;
use jj_lib::working_copy::ResetError;
use jj_lib::working_copy::SnapshotError;
use jj_lib::working_copy::SnapshotOptions;
use jj_lib::working_copy::SnapshotStats;
use jj_lib::working_copy::UntrackedReason;
use jj_lib::working_copy::WorkingCopy;
use jj_lib::working_copy::WorkingCopyFactory;
use jj_lib::working_copy::WorkingCopyStateError;
use serde::Deserialize;
use serde::Serialize;

#[cfg(test)]
mod tests;

const STATE_FILE: &str = "overlay_state.json";
const LOCK_FILE: &str = "overlay.lock";

/// Paths the namespace helper mounts:
/// `mount -t overlay overlay -o <options()> <merged>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OverlayMount {
    pub lower: PathBuf,
    pub upper: PathBuf,
    pub work: PathBuf,
    pub merged: PathBuf,
}

impl OverlayMount {
    pub fn options(&self) -> String {
        let lowers: Vec<String> = lower_layers(&self.lower).iter().map(|l| l.display().to_string()).collect();
        format!(
            "lowerdir={},upperdir={},workdir={},userxattr",
            lowers.join(":"),
            self.upper.display(),
            self.work.display()
        )
    }
}

/// The read-only layers under a working copy, top first: the lower directory
/// itself, or, when it is the top layer of a stacked warm snapshot, the layers
/// listed in `<real path>.lowerdir` (colon-separated, as OverlayFS takes them).
pub fn lower_layers(lower: &Path) -> Vec<PathBuf> {
    use std::os::unix::ffi::OsStrExt as _;
    let real = fs::canonicalize(lower).unwrap_or_else(|_| lower.to_owned());
    let mut list = real.clone().into_os_string();
    list.push(".lowerdir");
    let layers: Vec<PathBuf> = fs::read(&list)
        .map(|bytes| {
            bytes
                .split(|b| *b == b':' || *b == b'\n')
                .filter(|part| !part.is_empty())
                .map(|part| PathBuf::from(std::ffi::OsStr::from_bytes(part)))
                .collect()
        })
        .unwrap_or_default();
    if layers.is_empty() { vec![real] } else { layers }
}

/// Where OverlayFS finds directory `name` below the given layers: each layer's
/// `name` directory, top first, until an opaque directory or a non-directory
/// entry (a file, symlink or whiteout) hides the layers beneath.
fn child_layers(layers: &[PathBuf], name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for layer in layers {
        let path = layer.join(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                let opaque = is_opaque(&path);
                out.push(path);
                if opaque {
                    break;
                }
            }
            Ok(_) => break,
            Err(_) => {}
        }
    }
    out
}

/// The entry `name` the overlay shows in a directory: the topmost one in the
/// upper directory or the layers. A whiteout is returned as well.
fn topmost(upper: &Path, layers: &[PathBuf], name: &str) -> Option<PathBuf> {
    std::iter::once(upper)
        .chain(layers.iter().map(PathBuf::as_path))
        .map(|dir| dir.join(name))
        .find(|path| fs::symlink_metadata(path).is_ok())
}

/// The `.gitignore` the overlay shows in a directory. A whiteout is not a
/// file, so it adds no patterns and hides the ones below.
fn ignore_file(upper: &Path, layers: &[PathBuf]) -> PathBuf {
    topmost(upper, layers, ".gitignore").unwrap_or_else(|| upper.join(".gitignore"))
}

/// Whether the overlay shows a directory as a Git or jj repo of its own.
fn is_nested_repo(upper: &Path, layers: &[PathBuf]) -> bool {
    [".git", ".jj"].iter().any(|name| {
        topmost(upper, layers, name)
            .and_then(|path| fs::symlink_metadata(path).ok())
            .is_some_and(|meta| !(meta.file_type().is_char_device() && meta.rdev() == 0))
    })
}

/// Submodules are not files: as in jj's local working copy, what is on disk at
/// one never changes its entry, so only the current commit's value counts.
fn is_submodule(value: &MergedTreeValue) -> bool {
    value.iter().any(|side| matches!(side, Some(TreeValue::GitSubmodule(_))))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct State {
    operation_id: String,
    workspace_name: String,
    working_copy_path: PathBuf,
    lowers_root: PathBuf,
    tree_ids: Vec<String>,
    conflict_labels: Vec<String>,
    /// The tree the lower directory holds. Differs from `tree_ids` only after
    /// `reset`, which records a new tree without touching files.
    lower_tree_ids: Vec<String>,
    lower_conflict_labels: Vec<String>,
}

fn tree_to_ids(tree: &MergedTree) -> (Vec<String>, Vec<String>) {
    (
        tree.tree_ids().iter().map(|id| id.hex()).collect(),
        tree.labels().as_slice().to_vec(),
    )
}

fn tree_from_ids(store: &Arc<Store>, ids: &[String], labels: &[String]) -> anyhow::Result<MergedTree> {
    let ids = ids
        .iter()
        .map(|hex_id| Ok(TreeId::new(hex::decode(hex_id)?)))
        .collect::<anyhow::Result<Vec<_>>>()?;
    anyhow::ensure!(ids.len() % 2 == 1, "invalid tree id count");
    Ok(MergedTree::new(
        store.clone(),
        Merge::from_vec(ids),
        ConflictLabels::from_vec(labels.to_vec()),
    ))
}

fn tree_key(tree: &MergedTree) -> String {
    tree.tree_ids()
        .iter()
        .map(|id| id.hex())
        .collect::<Vec<_>>()
        .join("-")
}

fn state_err(message: &str, err: impl Into<anyhow::Error>) -> WorkingCopyStateError {
    let err: anyhow::Error = err.into();
    WorkingCopyStateError {
        message: message.to_owned(),
        err: err.into(),
    }
}

fn write_state(state_path: &Path, state: &State) -> anyhow::Result<()> {
    let tmp = state_path.join(format!("{STATE_FILE}.tmp"));
    let mut file = File::create(&tmp)?;
    file.write_all(&serde_json::to_vec_pretty(state)?)?;
    file.sync_all()?;
    fs::rename(&tmp, state_path.join(STATE_FILE))?;
    // Plain-text lower path for the namespace helper script (no JSON parsing).
    let lower_tmp = state_path.join("lower.tmp");
    fs::write(&lower_tmp, mount_from_state(state_path, state).lower.as_os_str().as_encoded_bytes())?;
    fs::rename(&lower_tmp, state_path.join("lower"))?;
    Ok(())
}

fn read_state(state_path: &Path) -> anyhow::Result<State> {
    let path = state_path.join(STATE_FILE);
    let bytes = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn mount_from_state(state_path: &Path, state: &State) -> OverlayMount {
    OverlayMount {
        lower: state.lowers_root.join(state.lower_tree_ids.join("-")),
        upper: state_path.join("upper"),
        work: state_path.join("work"),
        merged: state.working_copy_path.clone(),
    }
}

/// Mount paths for a working copy without loading the jj store (launch path).
pub fn read_mount(state_path: &Path) -> anyhow::Result<OverlayMount> {
    Ok(mount_from_state(state_path, &read_state(state_path)?))
}

/// Points `<root>/<tree-key>` at an existing directory holding `tree` (for
/// example a warm snapshot with dependencies installed), so check-out of that
/// tree reuses it instead of materializing a copy, and returns that root for
/// the fork to use. Keeps an existing link. The root is `lowers_root`, unless
/// [`ensure_lower`] wrote a bare tree there: forks may have that tree mounted,
/// so it stays, and the link goes in `<dir>.links`, removed with the snapshot.
pub fn link_lower(lowers_root: &Path, tree: &MergedTree, dir: &Path) -> anyhow::Result<PathBuf> {
    let mut beside = dir.as_os_str().to_owned();
    beside.push(".links");
    for root in [lowers_root.to_owned(), PathBuf::from(beside)] {
        fs::create_dir_all(&root)?;
        let link = root.join(tree_key(tree));
        if !link.is_dir() {
            let _ = fs::remove_file(&link);
            match std::os::unix::fs::symlink(dir, &link) {
                Ok(()) => {}
                Err(_) if link.is_dir() => {}
                Err(err) => return Err(err.into()),
            }
        }
        if link.is_symlink() {
            return Ok(root);
        }
    }
    anyhow::bail!("bare trees hold every link name for {}", dir.display())
}

/// Writes `tree` into `lowers_root/<tree-key>` once; later forks reuse it.
/// Returns the directory and whether it had to be written.
pub async fn ensure_lower(lowers_root: &Path, tree: &MergedTree) -> anyhow::Result<(PathBuf, bool)> {
    let dir = lowers_root.join(tree_key(tree));
    if dir.is_dir() {
        // Lowers written before the mount point existed get it now.
        let _ = fs::create_dir(dir.join(".jj"));
        return Ok((dir, false));
    }
    fs::create_dir_all(lowers_root)?;
    let tmp = lowers_root.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&tmp)?;
    let store = tree.store().clone();
    let result = async {
        for (path, value) in tree.entries() {
            let value = value?;
            // Conflicted paths are left out; see the module docs.
            let Some(Some(value)) = value.as_resolved() else {
                continue;
            };
            let disk = path.to_fs_path(&tmp)?;
            if let Some(parent) = disk.parent() {
                fs::create_dir_all(parent)?;
            }
            write_value(&store, &path, value, &disk).await?;
        }
        anyhow::Ok(())
    }
    .await;
    // The fork's enter script binds the workspace's real `.jj` over this
    // path; without it the mount fails and the agent can never relaunch.
    let result = result.and_then(|()| Ok(fs::create_dir(tmp.join(".jj"))?));
    if let Err(err) = result {
        let _ = fs::remove_dir_all(&tmp);
        return Err(err);
    }
    match fs::rename(&tmp, &dir) {
        Ok(()) => Ok((dir, true)),
        // Another fork materialized the same tree concurrently.
        Err(_) if dir.is_dir() => {
            let _ = fs::remove_dir_all(&tmp);
            Ok((dir, false))
        }
        Err(err) => Err(err.into()),
    }
}

/// Writes one resolved tree value at `disk`, where nothing is. Trees and
/// submodules have nothing to write.
async fn write_value(store: &Store, path: &RepoPath, value: &TreeValue, disk: &Path) -> anyhow::Result<()> {
    match value {
        TreeValue::File { id, executable, .. } => {
            let mut reader = store.read_file(path, id).await?;
            let mut bytes = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut bytes).await?;
            fs::write(disk, &bytes)?;
            if *executable {
                fs::set_permissions(disk, fs::Permissions::from_mode(0o755))?;
            }
        }
        TreeValue::Symlink(id) => {
            let target = store.read_symlink(path, id).await?;
            std::os::unix::fs::symlink(target, disk)?;
        }
        TreeValue::Tree(_) | TreeValue::GitSubmodule(_) => {}
    }
    Ok(())
}

/// Whether the upper layer shows the agent wrote conflicted `path`, which a
/// check-out never puts on disk: anything at it but a whiteout, or a
/// whiteout, non-directory or opaque (recreated) directory above it.
fn written_since_check_out(upper: &Path, path: &RepoPath) -> anyhow::Result<bool> {
    let components: Vec<_> = path.components().collect();
    let mut disk = upper.to_owned();
    for (index, component) in components.iter().enumerate() {
        disk.push(component.as_internal_str());
        let meta = match fs::symlink_metadata(&disk) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(anyhow::Error::new(err).context(format!("read {}", disk.display()))),
        };
        let whiteout = meta.file_type().is_char_device() && meta.rdev() == 0;
        if index + 1 == components.len() {
            return Ok(!whiteout);
        }
        if !meta.is_dir() || is_opaque(&disk) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether this process sees an overlay mounted at `path`: true inside the
/// namespace a fork's enter script makes, false outside it, where the
/// workspace directory holds only `.jj`. Nothing is mounted at a path that
/// does not exist yet.
pub fn overlay_mounted_at(path: &Path) -> anyhow::Result<bool> {
    let path = match fs::canonicalize(path) {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(anyhow::Error::new(err).context(format!("resolve {}", path.display()))),
    };
    let mountinfo = fs::read_to_string("/proc/self/mountinfo").context("read /proc/self/mountinfo")?;
    Ok(mounted_overlay(&mountinfo, &path))
}

/// Whether a `/proc/self/mountinfo` listing has an overlay mounted at `path`.
/// Field 5 is the mount point, with space, tab, newline and backslash written
/// as octal escapes; the first field after ` - ` is the filesystem type.
fn mounted_overlay(mountinfo: &str, path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt as _;
    mountinfo.lines().any(|line| {
        let Some((head, tail)) = line.split_once(" - ") else {
            return false;
        };
        tail.split(' ').next() == Some("overlay")
            && head
                .split(' ')
                .nth(4)
                .is_some_and(|point| std::ffi::OsStr::from_bytes(&unescape_mount_field(point)) == path.as_os_str())
    })
}

fn unescape_mount_field(field: &str) -> Vec<u8> {
    let bytes = field.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let code = (bytes[i] == b'\\')
            .then(|| bytes.get(i + 1..i + 4))
            .flatten()
            .filter(|digits| digits.iter().all(|d| (b'0'..=b'7').contains(d)))
            .and_then(|digits| u8::from_str_radix(std::str::from_utf8(digits).ok()?, 8).ok());
        match code {
            Some(code) => {
                out.push(code);
                i += 4;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    out
}

fn reset_dir(path: &Path) -> anyhow::Result<()> {
    if path.exists() {
        crate::workspace::remove_managed_tree(path)
            .with_context(|| format!("remove {}", path.display()))?;
    }
    fs::create_dir_all(path)?;
    Ok(())
}

/// A jj working copy whose files live in an overlay fork.
pub struct OverlayWorkingCopy {
    store: Arc<Store>,
    state_path: PathBuf,
    state: State,
    workspace_name: WorkspaceNameBuf,
    operation_id: OperationId,
    tree: MergedTree,
    lower_tree: MergedTree,
}

impl OverlayWorkingCopy {
    pub fn name() -> &'static str {
        "rudder-overlay"
    }

    fn from_state(store: Arc<Store>, state_path: PathBuf, state: State) -> anyhow::Result<Self> {
        let tree = tree_from_ids(&store, &state.tree_ids, &state.conflict_labels)?;
        let lower_tree = tree_from_ids(&store, &state.lower_tree_ids, &state.lower_conflict_labels)?;
        Ok(Self {
            workspace_name: WorkspaceNameBuf::from(state.workspace_name.clone()),
            operation_id: OperationId::new(hex::decode(&state.operation_id)?),
            store,
            state_path,
            state,
            tree,
            lower_tree,
        })
    }

    pub fn mount(&self) -> OverlayMount {
        mount_from_state(&self.state_path, &self.state)
    }

    pub fn state_path(&self) -> &Path {
        &self.state_path
    }
}

#[async_trait(?Send)]
impl WorkingCopy for OverlayWorkingCopy {
    fn name(&self) -> &str {
        Self::name()
    }

    fn workspace_name(&self) -> &WorkspaceName {
        &self.workspace_name
    }

    fn operation_id(&self) -> &OperationId {
        &self.operation_id
    }

    fn tree(&self) -> Result<&MergedTree, WorkingCopyStateError> {
        Ok(&self.tree)
    }

    fn sparse_patterns(&self) -> Result<&[RepoPathBuf], WorkingCopyStateError> {
        Ok(ROOT_PATTERNS.as_slice())
    }

    async fn start_mutation(&self) -> Result<Box<dyn LockedWorkingCopy>, WorkingCopyStateError> {
        let lock_path = self.state_path.join(LOCK_FILE);
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&lock_path)
            .map_err(|err| state_err("open working copy lock", err))?;
        fs2::FileExt::lock_exclusive(&lock).map_err(|err| state_err("lock working copy", err))?;
        // Reload under the lock so a concurrent finish() is observed.
        let state = read_state(&self.state_path).map_err(|err| state_err("read working copy state", err))?;
        let wc = Self::from_state(self.store.clone(), self.state_path.clone(), state)
            .map_err(|err| state_err("load working copy state", err))?;
        Ok(Box::new(LockedOverlayWorkingCopy {
            old_operation_id: wc.operation_id.clone(),
            old_tree: wc.tree.clone(),
            wc,
            _lock: lock,
        }))
    }
}

static ROOT_PATTERNS: std::sync::LazyLock<Vec<RepoPathBuf>> =
    std::sync::LazyLock::new(|| vec![RepoPathBuf::root()]);

/// Factory registered under [`OverlayWorkingCopy::name`]. `lowers_root` is the
/// shared tree cache; forks of one repository should share it.
pub struct OverlayWorkingCopyFactory {
    pub lowers_root: Option<PathBuf>,
}

impl WorkingCopyFactory for OverlayWorkingCopyFactory {
    fn init_working_copy(
        &self,
        store: Arc<Store>,
        working_copy_path: PathBuf,
        state_path: PathBuf,
        operation_id: OperationId,
        workspace_name: WorkspaceNameBuf,
        _settings: &UserSettings,
    ) -> Result<Box<dyn WorkingCopy>, WorkingCopyStateError> {
        let init = || -> anyhow::Result<OverlayWorkingCopy> {
            let lowers_root = self
                .lowers_root
                .clone()
                .unwrap_or_else(|| state_path.join("lowers"));
            let tree = store.empty_merged_tree();
            pollster::block_on(ensure_lower(&lowers_root, &tree))?;
            fs::create_dir_all(&state_path)?;
            reset_dir(&state_path.join("upper"))?;
            reset_dir(&state_path.join("work"))?;
            let (tree_ids, conflict_labels) = tree_to_ids(&tree);
            let state = State {
                operation_id: operation_id.hex(),
                workspace_name: workspace_name.as_str().to_owned(),
                working_copy_path,
                lowers_root,
                lower_tree_ids: tree_ids.clone(),
                lower_conflict_labels: conflict_labels.clone(),
                tree_ids,
                conflict_labels,
            };
            write_state(&state_path, &state)?;
            OverlayWorkingCopy::from_state(store, state_path.clone(), state)
        };
        Ok(Box::new(init().map_err(|err| state_err("init overlay working copy", err))?))
    }

    fn load_working_copy(
        &self,
        store: Arc<Store>,
        working_copy_path: PathBuf,
        state_path: PathBuf,
        _settings: &UserSettings,
    ) -> Result<Box<dyn WorkingCopy>, WorkingCopyStateError> {
        let mut state = read_state(&state_path).map_err(|err| state_err("read working copy state", err))?;
        state.working_copy_path = working_copy_path;
        let wc = OverlayWorkingCopy::from_state(store, state_path, state)
            .map_err(|err| state_err("load working copy state", err))?;
        Ok(Box::new(wc))
    }
}

/// jj's default working-copy factories plus the overlay one.
pub fn working_copy_factories(lowers_root: Option<PathBuf>) -> jj_lib::workspace::WorkingCopyFactories {
    let mut factories = jj_lib::workspace::default_working_copy_factories();
    factories.insert(
        OverlayWorkingCopy::name().to_owned(),
        Box::new(OverlayWorkingCopyFactory { lowers_root }),
    );
    factories
}

pub struct LockedOverlayWorkingCopy {
    wc: OverlayWorkingCopy,
    old_operation_id: OperationId,
    old_tree: MergedTree,
    _lock: File,
}

impl LockedOverlayWorkingCopy {
    pub fn mount(&self) -> OverlayMount {
        self.wc.mount()
    }
}

fn other_snapshot(err: anyhow::Error) -> SnapshotError {
    SnapshotError::Other {
        message: format!("overlay snapshot failed: {err:#}"),
        err: err.into(),
    }
}

fn other_checkout(err: anyhow::Error) -> CheckoutError {
    CheckoutError::Other {
        message: format!("overlay check-out failed: {err:#}"),
        err: err.into(),
    }
}

fn is_opaque(path: &Path) -> bool {
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()) else {
        return false;
    };
    let mut buf = [0u8; 4];
    // SAFETY: valid NUL-terminated strings and a buffer of the given length.
    let n = unsafe {
        libc::lgetxattr(
            c_path.as_ptr(),
            c"user.overlay.opaque".as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    n == 1 && buf[0] == b'y'
}

struct Walk<'a> {
    base: &'a MergedTree,
    /// The working copy's tree: what jj tracks now.
    current: &'a MergedTree,
    builder: MergedTreeBuilder,
    options: &'a SnapshotOptions<'a>,
    stats: SnapshotStats,
}

impl Walk<'_> {
    /// Removes every base entry at or under `path`, submodules aside.
    async fn remove_subtree(&mut self, path: &RepoPath) -> anyhow::Result<()> {
        let matcher = PrefixMatcher::new([path]);
        let removed: Vec<RepoPathBuf> = self
            .base
            .entries_matching(&matcher)
            .map(|(entry, _)| entry)
            .collect();
        for entry in removed {
            if !is_submodule(&self.current.path_value(&entry).await?) {
                self.builder.set_or_remove(entry, Merge::absent());
            }
        }
        Ok(())
    }

    /// `lowers` are this directory in each read-only layer that shows through
    /// (used for `.gitignore` and nested repo lookups only). `ignored`: an
    /// enclosing directory is ignored, so everything untracked in here is too,
    /// whatever a `.gitignore` inside it says. `in_tree` is whether the base or
    /// the current commit holds this directory: nothing in one they lack, such
    /// as `node_modules`, needs looking up.
    async fn dir(
        &mut self,
        upper: &Path,
        dir: &RepoPath,
        lowers: &[PathBuf],
        ignores: Arc<GitIgnoreFile>,
        ignored: bool,
        in_tree: bool,
    ) -> anyhow::Result<()> {
        for entry in fs::read_dir(upper)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return Err(SnapshotErrorBox(SnapshotError::InvalidUtf8Path { path: entry.file_name() }).into());
            };
            // At any depth: Git refuses a tree that holds one.
            if name == ".jj" || name == ".git" {
                continue;
            }
            let path = RepoPathBuf::from_internal_string(format!("{}{}", dir.to_internal_dir_string(), name))?;
            let (base_value, current) = if in_tree {
                (self.base.path_value(&path).await?, self.current.path_value(&path).await?)
            } else {
                (Merge::absent(), Merge::absent())
            };
            if is_submodule(&current) {
                continue;
            }
            let disk = entry.path();
            let meta = fs::symlink_metadata(&disk)?;
            let file_type = meta.file_type();
            if file_type.is_char_device() && meta.rdev() == 0 {
                self.remove_subtree(&path).await?;
            } else if file_type.is_dir() {
                let opaque = is_opaque(&disk);
                if opaque || (base_value.is_present() && !base_value.is_tree()) {
                    self.remove_subtree(&path).await?;
                }
                let child_ignored = ignored || ignores.matches_dir(&path);
                let child_in_tree = base_value.is_tree() || current.is_tree();
                // Nothing under an ignored directory outside both trees can be
                // recorded, so build output and dependencies are not read.
                if child_ignored && !child_in_tree && self.options.force_tracking_matcher.visit(&path).is_nothing() {
                    continue;
                }
                let child_lowers = if opaque { Vec::new() } else { child_layers(lowers, name) };
                // A repo cloned here is left out, as jj does. jj also drops the
                // tracked files of a directory someone runs `git init` in;
                // those stay.
                if !current.is_tree() && is_nested_repo(&disk, &child_lowers) {
                    self.remove_subtree(&path).await?;
                    continue;
                }
                let gitignore = ignore_file(&disk, &child_lowers);
                let child_ignores = ignores.chain_with_file(&path, gitignore)?;
                Box::pin(self.dir(&disk, &path, &child_lowers, child_ignores, child_ignored, child_in_tree)).await?;
            } else if file_type.is_file() || file_type.is_symlink() {
                self.file(&disk, &path, &meta, &ignores, ignored, &base_value, &current).await?;
            } else {
                // A pipe, socket or device took the place of what was here.
                self.remove_subtree(&path).await?;
            }
        }
        Ok(())
    }

    async fn file(
        &mut self,
        disk: &Path,
        path: &RepoPath,
        meta: &fs::Metadata,
        ignores: &GitIgnoreFile,
        ignored: bool,
        base_value: &MergedTreeValue,
        current: &MergedTreeValue,
    ) -> anyhow::Result<()> {
        if let Some(progress) = self.options.progress {
            progress(path);
        }
        if base_value.is_tree() {
            self.remove_subtree(path).await?;
        }
        // The current commit decides, not the lower: it can hold ignored or large
        // files the lower lacks (force-tracked here, or from the commit a fork
        // was moved onto), and leaving those out would delete them from it.
        let tracked = current.is_present() && !current.is_tree();
        if !tracked && base_value.is_present() && !base_value.is_tree() {
            self.builder.set_or_remove(path.to_owned(), Merge::absent());
        }
        if !tracked && !self.options.force_tracking_matcher.matches(path) {
            if ignored || ignores.matches_file(path) {
                return Ok(());
            }
            if !self.options.start_tracking_matcher.matches(path) {
                self.stats
                    .untracked_paths
                    .insert(path.to_owned(), UntrackedReason::FileNotAutoTracked);
                return Ok(());
            }
            if meta.is_file() && meta.len() > self.options.max_new_file_size {
                self.stats.untracked_paths.insert(
                    path.to_owned(),
                    UntrackedReason::FileTooLarge {
                        size: meta.len(),
                        max_size: self.options.max_new_file_size,
                    },
                );
                return Ok(());
            }
        }
        let store = self.base.store().clone();
        let value = if meta.file_type().is_symlink() {
            let target = fs::read_link(disk)?;
            let target = target
                .to_str()
                .ok_or_else(|| SnapshotErrorBox(SnapshotError::InvalidUtf8SymlinkTarget { path: disk.to_owned() }))?;
            TreeValue::Symlink(store.write_symlink(path, target).await?)
        } else {
            let bytes = fs::read(disk)?;
            let id = store.write_file(path, &mut bytes.as_slice()).await?;
            let copy_id = match base_value.as_resolved() {
                Some(Some(TreeValue::File { copy_id, .. })) => copy_id.clone(),
                _ => CopyId::placeholder(),
            };
            TreeValue::File {
                id,
                executable: meta.permissions().mode() & 0o111 != 0,
                copy_id,
            }
        };
        self.builder.set_or_remove(path.to_owned(), Merge::normal(value));
        Ok(())
    }
}

/// Carries a typed `SnapshotError` through anyhow so it is returned as-is.
#[derive(Debug)]
struct SnapshotErrorBox(SnapshotError);
impl std::fmt::Display for SnapshotErrorBox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for SnapshotErrorBox {}

impl LockedOverlayWorkingCopy {
    async fn snapshot_inner(&mut self, options: &SnapshotOptions<'_>) -> anyhow::Result<(MergedTree, SnapshotStats)> {
        let mount = self.wc.mount();
        let base = self.wc.lower_tree.clone();
        let mut walk = Walk {
            base: &base,
            current: &self.wc.tree,
            builder: MergedTreeBuilder::new(base.clone()),
            options,
            stats: SnapshotStats::default(),
        };
        // The lower may hold other submodule versions than the current commit.
        let mut diff = base.diff_stream(&self.wc.tree, &EverythingMatcher);
        while let Some(entry) = diff.next().await {
            let values = entry.values?;
            if is_submodule(&values.after) {
                walk.builder.set_or_remove(entry.path, values.after);
            } else if is_submodule(&values.before) {
                walk.builder.set_or_remove(entry.path, Merge::absent());
            }
        }
        drop(diff);
        let lowers = lower_layers(&mount.lower);
        let ignores = options.base_ignores.chain_with_file(RepoPath::root(), ignore_file(&mount.upper, &lowers))?;
        walk.dir(&mount.upper, RepoPath::root(), &lowers, ignores, false, true).await?;
        // Conflicted paths have no file on disk: one the agent has not written
        // stays conflicted. A lower leaves it out; a live check-out removed it
        // through the mount, which left a whiteout in the upper.
        for (path, value) in self.wc.tree.conflicts() {
            if !written_since_check_out(&mount.upper, &path)? {
                walk.builder.set_or_remove(path, value?);
            }
        }
        let stats = walk.stats;
        let tree = walk.builder.write_tree().await?;
        // The builder starts from the lower's tree, so conflicts kept from the
        // working copy's tree lose their labels; a snapshot of an untouched
        // conflicted check-out must equal that tree, labels included.
        let labels = self.wc.tree.labels();
        let tree = if labels.num_sides() == Some(tree.tree_ids().num_sides()) && tree.labels() != labels {
            MergedTree::new(tree.store().clone(), tree.tree_ids().clone(), labels.clone())
        } else {
            tree
        };
        Ok((tree, stats))
    }

    async fn check_out_inner(&mut self, new_tree: MergedTree) -> anyhow::Result<CheckoutStats> {
        let mut stats = CheckoutStats::default();
        // Same content (a rebase onto a commit whose files the fork already
        // holds): keep the warm lower and the upper as they are. Swapping the
        // lower would drop the snapshot's dependencies and build output.
        if tree_to_ids(&new_tree) == tree_to_ids(&self.wc.tree) {
            self.set_tree(new_tree);
            write_state(&self.wc.state_path, &self.wc.state)?;
            return Ok(stats);
        }
        if overlay_mounted_at(&self.wc.state.working_copy_path)? {
            let stats = self.write_through_mount(&new_tree).await?;
            self.set_tree(new_tree);
            write_state(&self.wc.state_path, &self.wc.state)?;
            return Ok(stats);
        }
        let mut diff = self.wc.tree.diff_stream(&new_tree, &EverythingMatcher);
        while let Some(entry) = diff.next().await {
            let values = entry.values?;
            if values.before.is_absent() {
                stats.added_files += 1;
            } else if values.after.is_absent() {
                stats.removed_files += 1;
            } else {
                stats.updated_files += 1;
            }
        }
        drop(diff);
        ensure_lower(&self.wc.state.lowers_root, &new_tree).await?;
        reset_dir(&self.wc.state_path.join("upper"))?;
        reset_dir(&self.wc.state_path.join("work"))?;
        self.set_tree(new_tree.clone());
        self.set_lower_tree(new_tree);
        write_state(&self.wc.state_path, &self.wc.state)?;
        Ok(stats)
    }

    /// Check-out inside the fork's namespace, where the overlay is live. The
    /// mount keeps the lower it was made with, and clearing the upper and work
    /// directories under it would leave the agent on the old files with every
    /// later write failing (ENOENT). So the lower stays and the difference
    /// between the current and the new tree is written through the mount, the
    /// way fork-add moves a fork onto its base (`MOVE_TO_BASE` in
    /// src/warm-snapshot.ts). Snapshot then reads the new tree back from the
    /// lower plus the upper. A path conflicted in the new tree is removed from
    /// the view, as it is left out of a lower; snapshot keeps it conflicted.
    async fn write_through_mount(&self, new_tree: &MergedTree) -> anyhow::Result<CheckoutStats> {
        let root = &self.wc.state.working_copy_path;
        let mut stats = CheckoutStats::default();
        let mut removed = Vec::new();
        let mut written = Vec::new();
        let mut diff = self.wc.tree.diff_stream(new_tree, &EverythingMatcher);
        while let Some(entry) = diff.next().await {
            let values = entry.values?;
            // A submodule's directory is not ours to replace or remove.
            if is_submodule(&values.before) && (values.after.is_absent() || is_submodule(&values.after)) {
                continue;
            }
            match values.after.as_resolved() {
                Some(Some(value)) => written.push((entry.path, value.clone(), values.before.is_absent())),
                Some(None) => {
                    stats.removed_files += 1;
                    removed.push(entry.path);
                }
                None => {
                    if values.before.is_absent() {
                        stats.added_files += 1;
                    } else {
                        stats.updated_files += 1;
                    }
                    removed.push(entry.path);
                }
            }
        }
        drop(diff);
        // Removals first: a file the new tree turns into a directory must go
        // before the directory's files are written.
        for path in &removed {
            let disk = path.to_fs_path(root)?;
            match fs::remove_file(&disk) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                // A folder that is a conflicted file in the new tree: its
                // files are removed one by one.
                Err(err) if err.kind() == std::io::ErrorKind::IsADirectory => {}
                Err(err) => return Err(anyhow::Error::new(err).context(format!("remove {}", disk.display()))),
            }
            // As jj's local working copy does, drop directories this left
            // empty; the first one that is not empty ends it.
            let mut dir = disk.parent();
            while let Some(parent) = dir.filter(|dir| *dir != root.as_path()) {
                if fs::remove_dir(parent).is_err() {
                    break;
                }
                dir = parent.parent();
            }
        }
        let store = new_tree.store();
        for (path, value, added) in &written {
            let disk = path.to_fs_path(root)?;
            // As jj's local working copy does, keep a file the fork made
            // itself and jj does not track (ignored, or too large).
            let own = path.to_fs_path(&self.wc.state_path.join("upper"))?;
            if *added && fs::symlink_metadata(&disk).is_ok_and(|meta| !meta.is_dir()) && fs::symlink_metadata(&own).is_ok() {
                stats.skipped_files += 1;
                continue;
            }
            match fs::symlink_metadata(&disk) {
                // A directory the new tree has as a file: the removals emptied it.
                Ok(meta) if meta.is_dir() => match fs::remove_dir(&disk) {
                    Ok(()) => {}
                    // It still holds untracked files, which stay (as above).
                    Err(err) if err.kind() == std::io::ErrorKind::DirectoryNotEmpty => {
                        stats.skipped_files += 1;
                        continue;
                    }
                    Err(err) => return Err(anyhow::Error::new(err).context(format!("replace directory {} with a file", disk.display()))),
                },
                Ok(_) => fs::remove_file(&disk).with_context(|| format!("remove {}", disk.display()))?,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(anyhow::Error::new(err).context(format!("read {}", disk.display()))),
            }
            if let Some(parent) = disk.parent() {
                fs::create_dir_all(parent)?;
            }
            write_value(store, path, value, &disk)
                .await
                .with_context(|| format!("write {}", disk.display()))?;
            if *added {
                stats.added_files += 1;
            } else {
                stats.updated_files += 1;
            }
        }
        Ok(stats)
    }

    fn set_tree(&mut self, tree: MergedTree) {
        let (ids, labels) = tree_to_ids(&tree);
        self.wc.state.tree_ids = ids;
        self.wc.state.conflict_labels = labels;
        self.wc.tree = tree;
    }

    fn set_lower_tree(&mut self, tree: MergedTree) {
        let (ids, labels) = tree_to_ids(&tree);
        self.wc.state.lower_tree_ids = ids;
        self.wc.state.lower_conflict_labels = labels;
        self.wc.lower_tree = tree;
    }
}

#[async_trait]
impl LockedWorkingCopy for LockedOverlayWorkingCopy {
    fn old_operation_id(&self) -> &OperationId {
        &self.old_operation_id
    }

    fn old_tree(&self) -> &MergedTree {
        &self.old_tree
    }

    async fn snapshot(
        &mut self,
        options: &SnapshotOptions,
    ) -> Result<(MergedTree, SnapshotStats), SnapshotError> {
        match self.snapshot_inner(options).await {
            Ok((tree, stats)) => {
                self.set_tree(tree.clone());
                Ok((tree, stats))
            }
            Err(err) => match err.downcast::<SnapshotErrorBox>() {
                Ok(typed) => Err(typed.0),
                Err(err) => Err(other_snapshot(err)),
            },
        }
    }

    async fn check_out(&mut self, commit: &Commit) -> Result<CheckoutStats, CheckoutError> {
        self.check_out_inner(commit.tree()).await.map_err(other_checkout)
    }

    fn rename_workspace(&mut self, new_workspace_name: WorkspaceNameBuf) {
        self.wc.state.workspace_name = new_workspace_name.as_str().to_owned();
        self.wc.workspace_name = new_workspace_name;
    }

    /// Records `commit`'s tree without touching files. The next snapshot still
    /// reads lower + upper, so it reports what is on disk.
    async fn reset(&mut self, commit: &Commit) -> Result<(), ResetError> {
        self.set_tree(commit.tree());
        Ok(())
    }

    async fn recover(&mut self, commit: &Commit) -> Result<(), ResetError> {
        self.set_tree(commit.tree());
        Ok(())
    }

    fn sparse_patterns(&self) -> Result<&[RepoPathBuf], WorkingCopyStateError> {
        Ok(ROOT_PATTERNS.as_slice())
    }

    async fn set_sparse_patterns(
        &mut self,
        new_sparse_patterns: Vec<RepoPathBuf>,
    ) -> Result<CheckoutStats, CheckoutError> {
        if new_sparse_patterns == *ROOT_PATTERNS {
            return Ok(CheckoutStats::default());
        }
        Err(other_checkout(anyhow::anyhow!(
            "sparse patterns are not supported by the overlay working copy"
        )))
    }

    async fn finish(
        mut self: Box<Self>,
        operation_id: OperationId,
    ) -> Result<Box<dyn WorkingCopy>, WorkingCopyStateError> {
        self.wc.state.operation_id = operation_id.hex();
        self.wc.operation_id = operation_id;
        write_state(&self.wc.state_path, &self.wc.state)
            .map_err(|err| state_err("write working copy state", err))?;
        let this = *self;
        Ok(Box::new(this.wc))
    }
}
