//! Cross-device notifications and background monitors for `rudder_agents` MCP.
//!
//! Agents call `notify_send` to push an alert to the user's phone, Mac app,
//! browser tabs and in-app inbox by appending to `<rudder_home>/notifications/events.jsonl`.
//! Agents call `monitor_create`, `monitor_list` and `monitor_delete` to manage
//! zero-infra HTTP checks, shell command checks and timed reminders stored in
//! `<rudder_home>/monitors/monitors.json` and executed by the home supervisor.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const MAX_TITLE: usize = 200;
const MAX_SUBTITLE: usize = 200;
const MAX_BODY: usize = 2000;
const MAX_URL: usize = 1024;
const MAX_DEDUPE: usize = 160;
const MAX_NAME: usize = 140;
const MAX_TARGET: usize = 4000;
const MAX_CONTAINS: usize = 500;
const MAX_MONITORS: usize = 200;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NotifySendArgs {
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) body: Option<String>,
    #[serde(default)]
    pub(crate) subtitle: Option<String>,
    #[serde(default)]
    pub(crate) level: Option<String>,
    #[serde(default)]
    pub(crate) url: Option<String>,
    #[serde(default)]
    pub(crate) dedupe_key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MonitorCreateArgs {
    pub(crate) name: String,
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) target: Option<String>,
    #[serde(default)]
    pub(crate) interval_sec: Option<u64>,
    #[serde(default)]
    pub(crate) delay_sec: Option<u64>,
    #[serde(default)]
    pub(crate) notify_on: Option<String>,
    #[serde(default)]
    pub(crate) expect_status: Option<u16>,
    #[serde(default)]
    pub(crate) contains: Option<String>,
    #[serde(default)]
    pub(crate) cwd: Option<String>,
    #[serde(default)]
    pub(crate) urgent: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MonitorListArgs {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MonitorDeleteArgs {
    pub(crate) id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorRecord {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) target: Option<String>,
    #[serde(default)]
    pub(crate) interval_sec: Option<u64>,
    #[serde(default)]
    pub(crate) delay_sec: Option<u64>,
    #[serde(default)]
    pub(crate) fire_at: Option<u64>,
    pub(crate) notify_on: String,
    #[serde(default)]
    pub(crate) expect_status: Option<u16>,
    #[serde(default)]
    pub(crate) contains: Option<String>,
    #[serde(default)]
    pub(crate) cwd: Option<String>,
    pub(crate) urgent: bool,
    pub(crate) enabled: bool,
    pub(crate) status: String,
    pub(crate) created_at: u64,
    #[serde(default)]
    pub(crate) last_checked_at: Option<u64>,
    #[serde(default)]
    pub(crate) last_latency_ms: Option<u64>,
    #[serde(default)]
    pub(crate) last_output: Option<String>,
    #[serde(default)]
    pub(crate) last_hash: Option<String>,
    #[serde(default)]
    pub(crate) workspace_path: Option<String>,
    #[serde(default)]
    pub(crate) run_id: Option<String>,
    /// What only the home writes (cloud/worker/monitors.mjs): kept through a
    /// rewrite of the file here.
    #[serde(flatten)]
    pub(crate) home_fields: serde_json::Map<String, Value>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct MonitorFile {
    #[serde(default)]
    monitors: Vec<MonitorRecord>,
}

fn now_ms() -> Result<u64> {
    Ok(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64)
}

fn short_id(prefix: &str) -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &raw[..12])
}

fn clean_single_line(label: &str, value: &str, max: usize) -> Result<String> {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        bail!("{label} is empty");
    }
    if collapsed.chars().count() > max {
        bail!("{label} exceeds {max} characters");
    }
    Ok(collapsed)
}

fn clean_optional_text(label: &str, value: Option<String>, max: usize, single_line: bool) -> Result<Option<String>> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let cleaned = if single_line {
        raw.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        raw.trim().to_string()
    };
    if cleaned.is_empty() {
        return Ok(None);
    }
    if cleaned.chars().count() > max {
        bail!("{label} exceeds {max} characters");
    }
    Ok(Some(cleaned))
}

fn validate_url(raw: Option<String>) -> Result<Option<String>> {
    let Some(url) = clean_optional_text("url", raw, MAX_URL, true)? else {
        return Ok(None);
    };
    if !(url.starts_with("/app") || url.starts_with("https://") || url.starts_with("http://")) {
        bail!("url must start with /app, https:// or http://");
    }
    Ok(Some(url))
}

fn monitors_path(rudder_home: &Path) -> PathBuf {
    rudder_home.join("monitors").join("monitors.json")
}

fn events_path(rudder_home: &Path) -> PathBuf {
    rudder_home.join("notifications").join("events.jsonl")
}

fn read_monitors_file(path: &Path) -> Result<MonitorFile> {
    match fs::read(path) {
        Ok(bytes) => {
            if bytes.iter().all(|b| b.is_ascii_whitespace()) {
                return Ok(MonitorFile::default());
            }
            serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(MonitorFile::default()),
        Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
    }
}

fn write_monitors_file(path: &Path, data: &MonitorFile) -> Result<()> {
    let dir = path.parent().context("monitors file has no parent directory")?;
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let temp = dir.join(format!(".monitors-{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut bytes = serde_json::to_vec_pretty(data)?;
    bytes.push(b'\n');
    fs::write(&temp, &bytes)
        .and_then(|()| fs::rename(&temp, path))
        .with_context(|| format!("write {}", path.display()))
}

/// Whether the user chose to keep a monitor of chat `run_id` going ("Keep it
/// going" in the app, cloud/worker/kept-monitors.mjs). Its chat is not deleted
/// for good while it is on: the monitor sends the work it finds there.
pub(crate) fn has_kept_monitor(rudder_home: &Path, run_id: &str) -> Result<bool> {
    Ok(read_monitors_file(&monitors_path(rudder_home))?.monitors.iter().any(|monitor| {
        monitor.enabled && monitor.run_id.as_deref() == Some(run_id) && monitor.home_fields.get("keep").is_some_and(Value::is_object)
    }))
}

pub(crate) fn notify_send(
    rudder_home: &Path,
    project: &Path,
    run_id: &str,
    args: NotifySendArgs,
) -> Result<Value> {
    let title = clean_single_line("title", &args.title, MAX_TITLE)?;
    let subtitle = clean_optional_text("subtitle", args.subtitle, MAX_SUBTITLE, true)?;
    let body = clean_optional_text("body", args.body, MAX_BODY, false)?;
    let level = match args.level.as_deref().unwrap_or("info") {
        "info" | "success" | "warning" | "urgent" => args.level.unwrap_or_else(|| "info".to_string()),
        other => bail!("level must be info, success, warning or urgent, got {other:?}"),
    };
    let url = validate_url(args.url)?;
    let dedupe_key = clean_optional_text("dedupe_key", args.dedupe_key, MAX_DEDUPE, true)?;
    let id = short_id("ntf");
    let ts = now_ms()?;

    let event = json!({
        "id": id,
        "ts": ts,
        "title": title,
        "body": body,
        "subtitle": subtitle,
        "level": level,
        "url": url,
        "dedupeKey": dedupe_key,
        "source": "agent",
        "workspacePath": project.to_string_lossy(),
        "runId": run_id,
    });

    let path = events_path(rudder_home);
    let dir = path.parent().context("events path has no parent directory")?;
    fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let mut line = serde_json::to_vec(&event)?;
    line.push(b'\n');
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;
    file.write_all(&line)
        .with_context(|| format!("append {}", path.display()))?;

    Ok(json!({
        "id": id,
        "queued": true,
    }))
}

/// Where a Cloud home keeps files across restarts. Its home folder is rebuilt
/// at every boot (only entries linked into the volume survive) and `/tmp` is
/// wiped, while chat scratch and chat workspaces on the volume are deleted
/// once their chat is done. A monitor outlives all of them.
pub(crate) struct KeptFiles {
    pub(crate) volume: PathBuf,
    pub(crate) home: PathBuf,
}

impl KeptFiles {
    /// Only a Linux Cloud home loses files on restart.
    pub(crate) fn on_this_machine() -> Option<KeptFiles> {
        if !cfg!(target_os = "linux")
            || std::env::var("RUDDER_CLOUD_RUNTIME").ok().as_deref() != Some("home")
        {
            return None;
        }
        let volume = std::env::var("RUDDER_HOME_VOLUME").unwrap_or_else(|_| "/workspace".to_string());
        let home = std::env::var_os("HOME")?;
        Some(KeptFiles { volume: PathBuf::from(volume), home: PathBuf::from(home) })
    }

    /// Why `raw` (a path a monitor names) will be gone later, if it will. A
    /// path that does not exist yet (an output file) or is not a file or
    /// folder (the tailscaled socket) is recreated by whatever writes it.
    fn vanishes(&self, raw: &str) -> Option<String> {
        let expanded = if let Some(rest) = raw
            .strip_prefix("~/")
            .or_else(|| raw.strip_prefix("$HOME/"))
            .or_else(|| raw.strip_prefix("${HOME}/"))
        {
            self.home.join(rest)
        } else if raw.starts_with('/') {
            PathBuf::from(raw)
        } else {
            return None;
        };
        let meta = fs::metadata(&expanded).ok()?;
        if !meta.is_file() && !meta.is_dir() {
            return None;
        }
        let real = fs::canonicalize(&expanded).ok()?;
        let below = |root: &Path| real.starts_with(root) && real != root;
        let volume = fs::canonicalize(&self.volume).unwrap_or_else(|_| self.volume.clone());
        if below(&volume.join("scratch")) || below(&volume.join("rudder-scratch")) {
            return Some(format!("{raw} is scratch, which the cleanup deletes once its chat or task is done"));
        }
        if real
            .components()
            .any(|part| matches!(part.as_os_str().to_str(), Some(".rudder-workspaces" | ".rudder-worktrees")))
        {
            return Some(format!("{raw} is in a chat's workspace, which is deleted once the chat is merged or closed"));
        }
        if below(&volume) {
            return None;
        }
        let home = fs::canonicalize(&self.home).unwrap_or_else(|_| self.home.clone());
        let wiped = [home.as_path(), Path::new("/tmp"), Path::new("/var/tmp"), Path::new("/dev/shm")];
        if wiped.iter().any(|root| below(root)) {
            return Some(format!("{raw} is wiped when this machine restarts"));
        }
        None
    }

    /// Refuses a monitor whose working folder or named files will be gone,
    /// so it never fails later in a restart loop.
    fn check(&self, cwd: &str, target: &str) -> Result<()> {
        let paths = std::iter::once(cwd).chain(
            target
                .split(|c: char| c.is_whitespace() || "'\"=:;&|()<>`,".contains(c))
                .filter(|token| !token.is_empty()),
        );
        for path in paths {
            if let Some(why) = self.vanishes(path) {
                bail!(
                    "{why}, and the monitor would fail from then on. Keep its files in a folder \
                     that lasts, such as {}/home/<name> or the project's own checkout, and point \
                     the monitor there.",
                    self.volume.display()
                );
            }
        }
        Ok(())
    }
}

pub(crate) fn monitor_create(
    rudder_home: &Path,
    project: &Path,
    run_id: &str,
    kept: Option<&KeptFiles>,
    args: MonitorCreateArgs,
) -> Result<Value> {
    let default_cwd = project;
    let name = clean_single_line("name", &args.name, MAX_NAME)?;
    let kind = match args.kind.as_str() {
        "http" | "command" | "stream" | "reminder" => args.kind,
        other => bail!("kind must be http, command, stream or reminder, got {other:?}"),
    };
    let target = clean_optional_text("target", args.target, MAX_TARGET, false)?;
    let contains = clean_optional_text("contains", args.contains, MAX_CONTAINS, false)?;
    let now = now_ms()?;

    let resolve_cwd = |raw_cwd: Option<String>| -> Result<String> {
        Ok(match clean_optional_text("cwd", raw_cwd, MAX_TARGET, false)? {
            Some(raw) => {
                let candidate = PathBuf::from(&raw);
                if candidate.is_absolute() {
                    raw
                } else {
                    default_cwd.join(candidate).to_string_lossy().into_owned()
                }
            }
            None => default_cwd.to_string_lossy().into_owned(),
        })
    };

    let (interval_sec, delay_sec, fire_at, expect_status, cwd, default_notify_on, status) = match kind.as_str() {
        "http" => {
            let Some(url) = &target else {
                bail!("target URL is required for http monitors");
            };
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                bail!("http monitor target must start with https:// or http://");
            }
            let interval = args.interval_sec.unwrap_or(60);
            if interval < 15 {
                bail!("interval_sec must be at least 15 seconds for http monitors");
            }
            let expect = args.expect_status.unwrap_or(200);
            if !(100..=599).contains(&expect) {
                bail!("expect_status must be between 100 and 599");
            }
            (Some(interval), None, None, Some(expect), None, "failure", "pending")
        }
        "command" => {
            if target.is_none() {
                bail!("target shell command is required for command monitors");
            }
            let interval = args.interval_sec.unwrap_or(60);
            if interval < 15 {
                bail!("interval_sec must be at least 15 seconds for command monitors");
            }
            let resolved_cwd = resolve_cwd(args.cwd)?;
            (Some(interval), None, None, None, Some(resolved_cwd), "failure", "pending")
        }
        "stream" => {
            if target.is_none() {
                bail!("target shell command is required for stream monitors");
            }
            let resolved_cwd = resolve_cwd(args.cwd)?;
            (None, None, None, None, Some(resolved_cwd), "always", "starting")
        }
        "reminder" => {
            let delay = args.delay_sec.context("delay_sec is required for reminder monitors")?;
            if delay < 5 {
                bail!("delay_sec must be at least 5 seconds for reminder monitors");
            }
            let at = now.saturating_add(delay.saturating_mul(1000));
            (None, Some(delay), Some(at), None, None, "always", "scheduled")
        }
        _ => unreachable!(),
    };

    if let (Some(kept), Some(cwd), Some(target)) = (kept, cwd.as_deref(), target.as_deref()) {
        kept.check(cwd, target)?;
    }

    let notify_on = match args.notify_on.as_deref() {
        None => default_notify_on.to_string(),
        Some("failure" | "change" | "always") => args.notify_on.unwrap(),
        Some(other) => bail!("notify_on must be failure, change or always, got {other:?}"),
    };
    let urgent = args
        .urgent
        .unwrap_or(kind == "reminder" || kind == "stream" || notify_on == "failure");

    let path = monitors_path(rudder_home);
    let mut store = read_monitors_file(&path)?;
    if store.monitors.len() >= MAX_MONITORS {
        bail!("cannot exceed {MAX_MONITORS} monitors; delete unused monitors first");
    }

    let monitor = MonitorRecord {
        id: short_id("mon"),
        name,
        kind,
        target,
        interval_sec,
        delay_sec,
        fire_at,
        notify_on,
        expect_status,
        contains,
        cwd,
        urgent,
        enabled: true,
        status: status.to_string(),
        created_at: now,
        last_checked_at: None,
        last_latency_ms: None,
        last_output: None,
        last_hash: None,
        workspace_path: Some(project.to_string_lossy().into_owned()),
        run_id: Some(run_id.to_string()),
        home_fields: serde_json::Map::new(),
    };
    store.monitors.push(monitor.clone());
    write_monitors_file(&path, &store)?;

    serde_json::to_value(monitor).context("serialize monitor")
}

pub(crate) fn monitor_list(rudder_home: &Path, _args: MonitorListArgs) -> Result<Value> {
    let store = read_monitors_file(&monitors_path(rudder_home))?;
    Ok(json!({ "monitors": store.monitors }))
}

pub(crate) fn monitor_delete(rudder_home: &Path, args: MonitorDeleteArgs) -> Result<Value> {
    let id = clean_single_line("id", &args.id, 80)?;
    let path = monitors_path(rudder_home);
    let mut store = read_monitors_file(&path)?;
    let before = store.monitors.len();
    store.monitors.retain(|item| item.id != id);
    if store.monitors.len() == before {
        bail!("monitor {id} not found");
    }
    write_monitors_file(&path, &store)?;
    Ok(json!({
        "id": id,
        "deleted": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn create(dir: &Path, cwd: &str, target: &str, kept: &KeptFiles) -> Result<Value> {
        let args: MonitorCreateArgs = serde_json::from_value(json!({
            "name": "watch", "kind": "stream", "cwd": cwd, "target": target,
        }))
        .unwrap();
        monitor_create(&dir.join("rudder"), &dir.join("volume/code/app"), "run-1", Some(kept), args)
    }

    #[test]
    fn a_monitor_naming_files_a_restart_or_the_cleanup_removes_is_refused() {
        let root = TempDir(std::env::temp_dir().join(format!("rudder-monitor-kept-{}", std::process::id())));
        let _ = fs::remove_dir_all(&root.0);
        let (volume, home) = (root.0.join("volume"), root.0.join("home"));
        for dir in [
            volume.join("code/app/.rudder-workspaces/app-1/chat"),
            volume.join("home/.rudder"),
            volume.join("home/watch"),
            volume.join("scratch/run-1"),
            home.join(".local/share/watch"),
        ] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(home.join(".local/share/watch/watch.js"), "").unwrap();
        fs::write(volume.join("home/watch/watch.js"), "").unwrap();
        fs::write(volume.join("scratch/run-1/probe.sh"), "").unwrap();
        fs::write(volume.join("code/app/.rudder-workspaces/app-1/chat/check.sh"), "").unwrap();
        std::os::unix::fs::symlink(volume.join("home/.rudder"), home.join(".rudder")).unwrap();
        fs::write(home.join(".rudder/loop.mjs"), "").unwrap();
        let kept = KeptFiles { volume: volume.clone(), home: home.clone() };
        let v = volume.display();
        let h = home.display();

        let refused = |cwd: &str, target: &str| create(&root.0, cwd, target, &kept).unwrap_err().to_string();
        assert!(refused(&format!("{h}/.local/share/watch"), "node watch.js").contains("wiped when this machine restarts"));
        assert!(refused(&format!("{v}/home"), "WATCH_EVERY_MS=1 node ~/.local/share/watch/watch.js")
            .contains("~/.local/share/watch/watch.js is wiped"));
        assert!(refused(&format!("{v}/home"), &format!("sh -c '{v}/scratch/run-1/probe.sh'")).contains("is scratch"));
        assert!(refused(&format!("{v}/code/app/.rudder-workspaces/app-1/chat"), "sh check.sh").contains("chat's workspace"));

        for (cwd, target) in [
            (format!("{v}/home/watch"), "node watch.js > /tmp/watch.log".to_string()),
            (format!("{v}/home"), "node \"$HOME/.rudder/loop.mjs\" --watch".to_string()),
            (format!("{v}/home"), "curl --proxy http://localhost:1056 https://checkip.amazonaws.com".to_string()),
        ] {
            create(&root.0, &cwd, &target, &kept).unwrap();
        }
        let args: MonitorCreateArgs = serde_json::from_value(json!({
            "name": "default folder", "kind": "command", "target": "true",
        }))
        .unwrap();
        let made = monitor_create(&root.0.join("rudder"), &volume.join("code/app"), "run-1", Some(&kept), args).unwrap();
        assert_eq!(made["cwd"], json!(volume.join("code/app").to_string_lossy()));
    }
}
