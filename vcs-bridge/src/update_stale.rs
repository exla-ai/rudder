//! `rudder-jj rudder-update-stale`: updates a workspace whose commit another
//! workspace rewrote ("The working copy is stale") and keeps what is on disk.
//!
//! `jj workspace update-stale` commits the disk on the side and then checks the
//! rewritten commit out over it, so files go back to older versions. This merges
//! the disk into the rewritten commit first, and writes only the files that
//! differ after that.
//!
//! The disk is saved in a commit of its own before any file is written, each
//! file is replaced in one step, and the workspace stays stale until the end:
//! after a kill at any point, running it again finishes the update.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures::StreamExt as _;
use jj_cli::cli_util::{CommandHelper, start_repo_transaction};
use jj_cli::command_error::{CommandError, internal_error, internal_error_with_message, user_error};
use jj_cli::ui::Ui;
use jj_lib::backend::TreeValue;
use jj_lib::matchers::{EverythingMatcher, Matcher as _, PrefixMatcher};
use jj_lib::merge::Merge;
use jj_lib::merged_tree::MergedTree;
use jj_lib::merged_tree_builder::MergedTreeBuilder;
use jj_lib::repo::Repo as _;
use jj_lib::repo_path::RepoPathBuf;
use jj_lib::store::Store;
use jj_lib::working_copy::WorkingCopyFreshness;

/// How often to start over because a file changed on disk meanwhile.
const TRIES: u32 = 20;
/// Holds a file's new content until it is moved into place.
const NEXT_FILE: &str = ".rudder-update-stale.tmp";

pub async fn run(ui: &mut Ui, helper: &CommandHelper) -> Result<(), CommandError> {
    for _ in 0..TRIES {
        if update(ui, helper).await? {
            return Ok(());
        }
    }
    Err(user_error("Files in the stale workspace keep changing while it is updated. Try again"))
}

/// Returns false when a file it would have replaced changed on disk meanwhile.
async fn update(ui: &mut Ui, helper: &CommandHelper) -> Result<bool, CommandError> {
    let mut workspace = helper.workspace_helper_no_snapshot(ui)?;
    let name = workspace.workspace_name().to_owned();
    let root = workspace.workspace_root().to_owned();
    // Writing a fork's files from outside its mount would empty its own layer.
    #[cfg(target_os = "linux")]
    if is_fork(&root)? && !rudder_engine::jj_working_copy::overlay_mounted_at(&root).map_err(internal_error)? {
        return Err(user_error(format!("The fork {} is not mounted here, so its files were left as they are", root.display())));
    }
    let mut repo = workspace.repo().clone();
    let tracked = workspace.auto_tracking_matcher(ui)?;
    let options = workspace.snapshot_options_with_start_tracking_matcher(&tracked)?;
    let (mut locked, new) = workspace.unchecked_start_working_copy_mutation().await?;
    match WorkingCopyFreshness::check_stale(locked.locked_wc(), &new, &repo).await? {
        WorkingCopyFreshness::Fresh | WorkingCopyFreshness::Updated(_) => return Ok(true),
        WorkingCopyFreshness::WorkingCopyStale => {}
        WorkingCopyFreshness::SiblingOperation => {
            return Err(user_error("The workspace was last updated by an operation that is not in this repo's history"));
        }
    }
    let old_op = repo.loader().load_operation(locked.locked_wc().old_operation_id()).await?;
    let old_repo = repo.loader().load_at(&old_op).await?;
    let old_id = old_repo
        .view()
        .get_wc_commit_id(&name)
        .ok_or_else(|| user_error("The workspace had no commit when it was last updated"))?;
    let old = repo.store().get_commit(old_id)?;
    let old_parent = old.parent_tree(old_repo.as_ref()).await?;
    // Left by a killed run.
    match fs::remove_file(root.join(NEXT_FILE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(internal_error(error)),
        _ => {}
    }

    // Read the disk until two reads agree: `changes` then describes the files
    // the merge was made from.
    let (disk, tree, changes) = loop {
        let (disk, _) = locked.locked_wc().snapshot(&options).await?;
        let tree = merge_disk(&new.tree(), &old.tree(), &old_parent, &disk).await?;
        let mut changes = Vec::new();
        for path in differing(&disk, &tree).await? {
            let file = path.to_fs_path(&root).map_err(internal_error)?;
            changes.push(Change { seen: stamp(&file), path, file });
        }
        let (again, _) = locked.locked_wc().snapshot(&options).await?;
        if again.tree_ids_and_labels() == disk.tree_ids_and_labels() {
            break (disk, tree, changes);
        }
    };

    // On the root commit, so that it brings no rewritten commit back into view.
    let mut saved = None;
    if disk.tree_ids_and_labels() != old.tree().tree_ids_and_labels() {
        let mut tx = start_repo_transaction(&repo, &name, helper.string_args());
        let commit = tx
            .repo_mut()
            .new_commit(vec![repo.store().root_commit_id().clone()], disk.clone())
            .set_description(format!("Rudder: the files of workspace {} before it was updated\n", name.as_symbol()))
            .write()
            .await?;
        repo = tx.commit(format!("save the files of stale workspace {}", name.as_symbol())).await?;
        saved = Some(commit);
    }
    let mut tx = start_repo_transaction(&repo, &name, helper.string_args());
    if let Some(saved) = &saved {
        tx.repo_mut().record_abandoned_commit(saved);
        tx.repo_mut().rebase_descendants().await?;
    }

    let sparse = PrefixMatcher::new(locked.locked_wc().sparse_patterns()?);
    let mut left = match replace_files(repo.store(), &root, &disk, &tree, &changes, &sparse).await {
        Ok(left) => left,
        Err(error) => {
            // A full disk, say. Every file is whole and holds its edits, so the
            // copies would only pile up with each new try. Report the first
            // error, even when these cannot be removed either.
            let _ = fs::remove_file(root.join(NEXT_FILE));
            let _ = tx.commit(format!("leave stale workspace {}", name.as_symbol())).await;
            return Err(error);
        }
    };
    if left.is_some() {
        // What jj has to write itself (conflicts, submodules) is all that may
        // still differ; anything else was edited after it was replaced.
        let (now, _) = locked.locked_wc().snapshot(&options).await?;
        let rest = differing(&now, &tree).await?;
        left = left.filter(|left| {
            rest.iter().all(|path| left.iter().any(|change| change.path == *path))
                && left.iter().all(|change| stamp(&change.file) == change.seen)
        });
    }
    if left.is_none() {
        // What was replaced holds the edits too, so the next try starts from the
        // disk as it is now.
        tx.commit(format!("start over with stale workspace {}", name.as_symbol())).await?;
        return Ok(false);
    }
    let mut target = new.clone();
    if tree.tree_ids_and_labels() != new.tree().tree_ids_and_labels() {
        target = tx.repo_mut().rewrite_commit(&new).set_tree(tree).write().await?;
        tx.repo_mut().set_wc_commit(name.clone(), target.id().clone()).map_err(internal_error)?;
        tx.repo_mut().rebase_descendants().await?;
    }
    locked
        .locked_wc()
        .check_out(&target)
        .await
        .map_err(|error| internal_error_with_message("Failed to update the workspace's files", error))?;
    if tx.repo().has_changes() {
        repo = tx.commit(format!("update stale workspace {}", name.as_symbol())).await?;
    }
    locked.finish(repo.op_id().clone()).await?;
    writeln!(ui.status(), "Updated stale workspace {}: {} files changed", name.as_symbol(), changes.len())?;
    Ok(true)
}

/// The rewritten commit's files (`new`) with what the disk changed since the
/// workspace's last commit (`old`) merged in. The disk's version of a file wins
/// whole when the merge conflicts, or when the rewrite dropped the work on it
/// (an undo, abandon, squash or restore): the file is then what it was before
/// that work.
async fn merge_disk(
    new: &MergedTree,
    old: &MergedTree,
    old_parent: &MergedTree,
    disk: &MergedTree,
) -> Result<MergedTree, CommandError> {
    let merged = MergedTree::merge(Merge::from_vec(vec![
        (new.clone(), "rewritten commit".to_owned()),
        (old.clone(), "last commit of the workspace".to_owned()),
        (disk.clone(), "files on disk".to_owned()),
    ]))
    .await?;
    let edited = differing(old, disk).await?;
    let mut keep = Vec::new();
    // A conflict can be a folder's: one side made it a file, the other edited a
    // file in it.
    for (path, value) in merged.conflicts() {
        value?;
        if edited.iter().any(|edit| edit.starts_with(&path)) {
            keep.push(path);
        }
    }
    for path in differing(old_parent, disk).await? {
        if new.path_value(&path).await? == old_parent.path_value(&path).await? {
            keep.push(path);
        }
    }
    let mut builder = MergedTreeBuilder::new(merged);
    for path in &keep {
        // Kept with the folder it is in, or replaced by the file that is there.
        if keep.iter().any(|kept| kept != path && path.starts_with(kept)) {
            continue;
        }
        let value = disk.path_value(path).await?;
        builder.set_or_remove(path.clone(), value);
    }
    Ok(builder.write_tree().await?)
}

async fn differing(from: &MergedTree, to: &MergedTree) -> Result<Vec<RepoPathBuf>, CommandError> {
    let mut paths = Vec::new();
    let mut diff = from.diff_stream(to, &EverythingMatcher);
    while let Some(entry) = diff.next().await {
        entry.values?;
        paths.push(entry.path);
    }
    Ok(paths)
}

/// A path the update changes, and the file that was there when the disk was read.
struct Change {
    path: RepoPathBuf,
    file: PathBuf,
    seen: Stamp,
}

type Stamp = Option<(u64, u64, i64, i64)>;

/// Which file is at a path and when it last changed; None when there is no file.
fn stamp(file: &Path) -> Stamp {
    use std::os::unix::fs::MetadataExt as _;
    let meta = fs::symlink_metadata(file).ok().filter(|meta| !meta.is_dir())?;
    Some((meta.ino(), meta.size(), meta.ctime(), meta.ctime_nsec()))
}

/// Removes and replaces the changed files. jj's own check-out deletes a file and
/// then fills a new one without looking at what it deletes: a kill in between
/// would leave a cut-off file that the next run takes for an edit. Returns the
/// changes left for jj, or None when a file is not the one seen before.
async fn replace_files<'a>(
    store: &Arc<Store>,
    root: &Path,
    disk: &MergedTree,
    tree: &MergedTree,
    changes: &'a [Change],
    sparse: &PrefixMatcher,
) -> Result<Option<Vec<&'a Change>>, CommandError> {
    let mut left = Vec::new();
    let mut writes = Vec::new();
    // Removals first: a file can become a folder, and a folder a file.
    for change in changes {
        let after = tree.path_value(&change.path).await?;
        let reserved = change.path.components().any(|part| {
            [".git", ".jj"].iter().any(|name| part.as_internal_str().eq_ignore_ascii_case(name))
        });
        let before = disk.path_value(&change.path).await?;
        let submodule = matches!(before.as_resolved(), Some(Some(TreeValue::GitSubmodule(_))));
        match after.into_resolved() {
            Ok(None) if sparse.matches(&change.path) && !reserved && !submodule => {
                if stamp(&change.file) != change.seen {
                    return Ok(None);
                }
                fs::remove_file(&change.file).map_err(internal_error)?;
                let mut folder = change.file.parent();
                while let Some(empty) = folder.filter(|folder| *folder != root && fs::remove_dir(folder).is_ok()) {
                    folder = empty.parent();
                }
            }
            Ok(Some(value @ (TreeValue::File { .. } | TreeValue::Symlink(_))))
                if sparse.matches(&change.path) && !reserved && !submodule =>
            {
                writes.push((change, value, before.is_absent()));
            }
            _ => left.push(change),
        }
    }
    let next = root.join(NEXT_FILE);
    for (change, value, added) in writes {
        // jj skips a path that holds an untracked file, or lies behind one.
        let at = fs::symlink_metadata(&change.file).ok();
        if at.as_ref().is_some_and(|meta| added || meta.is_dir()) || !make_folders(root, &change.file).map_err(internal_error)? {
            left.push(change);
            continue;
        }
        match value {
            TreeValue::File { id, executable, .. } => {
                use std::os::unix::fs::PermissionsExt as _;
                let mut file = fs::File::create_new(&next).map_err(internal_error)?;
                let content = store.read_file(&change.path, &id).await?;
                jj_lib::file_util::copy_async_to_sync(content, &mut file).await.map_err(internal_error)?;
                if executable {
                    let mode = file.metadata().map_err(internal_error)?.permissions().mode();
                    file.set_permissions(fs::Permissions::from_mode(mode | (mode & 0o444) >> 2)).map_err(internal_error)?;
                }
            }
            TreeValue::Symlink(id) => {
                std::os::unix::fs::symlink(store.read_symlink(&change.path, &id).await?, &next).map_err(internal_error)?;
            }
            _ => unreachable!("only files and symlinks are replaced"),
        }
        if stamp(&change.file) != change.seen {
            fs::remove_file(&next).map_err(internal_error)?;
            return Ok(None);
        }
        fs::rename(&next, &change.file).map_err(internal_error)?;
    }
    Ok(Some(left))
}

/// Makes the folders `file` goes in. False when something else is in the way,
/// a symlink included: writing through one would leave the workspace.
fn make_folders(root: &Path, file: &Path) -> std::io::Result<bool> {
    let mut folder = root.to_owned();
    for part in file.strip_prefix(root).ok().and_then(Path::parent).into_iter().flatten() {
        folder.push(part);
        match fs::symlink_metadata(&folder) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&folder)?,
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

/// Whether the workspace at `root` is an overlay fork (src/warm-snapshot.ts).
#[cfg(target_os = "linux")]
fn is_fork(root: &Path) -> Result<bool, CommandError> {
    let kind = fs::read_to_string(root.join(".jj/working_copy/type")).map_err(internal_error)?;
    Ok(kind.trim() == rudder_engine::jj_working_copy::OverlayWorkingCopy::name())
}

/// Set once this went through a fork's `enter`, so that it goes only once.
#[cfg(target_os = "linux")]
const ENTERED: &str = "RUDDER_UPDATE_STALE_ENTERED";

/// A fork's files are at its path only inside its mount. Runs this command
/// again through the fork's `enter`, which joins the mount its agent is in or
/// makes one.
#[cfg(target_os = "linux")]
pub fn enter_fork() -> anyhow::Result<()> {
    use std::os::unix::process::CommandExt as _;
    let cwd = std::env::current_dir()?;
    let Some(root) = cwd.ancestors().find(|dir| dir.join(".jj").is_dir()) else {
        return Ok(());
    };
    let mut enter = root.as_os_str().to_owned();
    enter.push(".fork/enter");
    let enter = PathBuf::from(enter);
    if !enter.is_file()
        || std::env::var_os(ENTERED).is_some()
        || rudder_engine::jj_working_copy::overlay_mounted_at(root)?
    {
        return Ok(());
    }
    let error = std::process::Command::new(&enter)
        .arg(std::env::current_exe()?)
        .args(std::env::args_os().skip(1))
        .env(ENTERED, "1")
        .exec();
    Err(anyhow::Error::new(error).context(format!("run {}", enter.display())))
}
