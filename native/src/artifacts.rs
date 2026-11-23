//! Artifacts: pages an agent makes for the user to look at (an HTML report,
//! dashboard, mockup or diagram, a Markdown doc, an image or a PDF), kept per
//! project and shown in the app under the project's Artifacts.
//!
//! Every harness publishes the same way, through its `rudder_agents` server
//! (agent_mcp.rs): `artifact_publish` copies the file (or takes the text) into
//! `<project>/.rudder/artifacts/<id>/`, beside `meta.json`, which names the
//! chat it came from. Publishing again with the id replaces the content and
//! keeps the link. The home lists and serves them (cloud/worker/artifacts.mjs).
//!
//! An artifact is whole or absent: a new one is built in a temporary folder
//! and renamed into place, an update writes its content beside the old one
//! and `meta.json` last, each by rename.

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The largest file an artifact holds.
pub(crate) const MAX_BYTES: u64 = 10 * 1024 * 1024;
const MAX_TITLE: usize = 120;
const MAX_DESCRIPTION: usize = 500;
const MAX_LIST: usize = 200;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublishArgs {
    pub(crate) id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) description: Option<String>,
    pub(crate) path: Option<String>,
    pub(crate) content: Option<String>,
    pub(crate) kind: Option<String>,
}

pub(crate) fn artifacts_dir(project: &Path) -> PathBuf {
    project.join(".rudder").join("artifacts")
}

/// What a file holds, by its extension: the kind and the name it is kept under.
fn kind_of(path: &Path) -> Result<(&'static str, &'static str)> {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    Ok(match ext.as_str() {
        "html" | "htm" => ("html", "content.html"),
        "md" | "markdown" => ("markdown", "content.md"),
        "svg" => ("image", "content.svg"),
        "png" => ("image", "content.png"),
        "jpg" | "jpeg" => ("image", "content.jpg"),
        "gif" => ("image", "content.gif"),
        "webp" => ("image", "content.webp"),
        "pdf" => ("pdf", "content.pdf"),
        "zip" => ("archive", "content.zip"),
        _ => bail!(
            "{} is not a kind of artifact: publish .html, .md, .png, .jpg, .gif, .webp, .svg, .pdf or .zip",
            path.display()
        ),
    })
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !id.starts_with('-')
}

/// A readable id from the title, made unique by a short random suffix.
fn new_id(title: &str) -> String {
    let mut slug = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let slug = slug.trim_end_matches('-');
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..6];
    if slug.is_empty() {
        format!("artifact-{suffix}")
    } else {
        format!("{slug}-{suffix}")
    }
}

fn one_line(name: &str, value: &str, max: usize) -> Result<String> {
    let value = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.is_empty() {
        bail!("{name} is empty");
    }
    if value.chars().count() > max {
        bail!("{name} is longer than {max} characters");
    }
    Ok(value)
}

fn now_ms() -> Result<u64> {
    Ok(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("artifact file has no folder")?;
    let temp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&temp, bytes)
        .and_then(|()| std::fs::rename(&temp, path))
        .with_context(|| format!("write {}", path.display()))
}

/// The content to keep: its kind, its file name and its bytes.
fn content_of(args: &PublishArgs, cwd: &Path) -> Result<Option<(&'static str, &'static str, Vec<u8>)>> {
    match (&args.path, &args.content) {
        (Some(_), Some(_)) => bail!("give path or content, not both"),
        (None, None) => Ok(None),
        (Some(path), None) => {
            if args.kind.is_some() {
                bail!("kind goes with content; a file's kind is its extension");
            }
            let path = cwd.join(path.trim());
            let (kind, file) = kind_of(&path)?;
            let meta = std::fs::metadata(&path).with_context(|| format!("read {}", path.display()))?;
            if !meta.is_file() {
                bail!("{} is not a file", path.display());
            }
            if meta.len() > MAX_BYTES {
                bail!("{} is larger than {} MB", path.display(), MAX_BYTES / 1024 / 1024);
            }
            let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
            Ok(Some((kind, file, bytes)))
        }
        (None, Some(content)) => {
            let (kind, file) = match args.kind.as_deref() {
                Some("html") => ("html", "content.html"),
                Some("markdown") => ("markdown", "content.md"),
                Some(other) => bail!("kind {other:?} cannot be given as content: use html or markdown, or publish a file by path"),
                None => bail!("content needs a kind: html or markdown"),
            };
            if content.trim().is_empty() {
                bail!("content is empty");
            }
            if content.len() as u64 > MAX_BYTES {
                bail!("content is larger than {} MB", MAX_BYTES / 1024 / 1024);
            }
            Ok(Some((kind, file, content.as_bytes().to_vec())))
        }
    }
}

/// The chat publishing: its harness and model, as its run record says now.
fn source(project: &Path, run: &str) -> Result<(String, String)> {
    let path = crate::native_run_dir(project, run).join("run.json");
    let raw = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    let record: Value = serde_json::from_slice(&raw).with_context(|| format!("parse {}", path.display()))?;
    let backend = record["backend"].as_str().context("the chat's run record names no harness")?;
    Ok((backend.to_string(), record["model"].as_str().unwrap_or_default().to_string()))
}

/// Publish a new artifact, or a new revision of `id`. Returns its meta.
pub(crate) fn publish(project: &Path, run: &str, args: PublishArgs, cwd: &Path) -> Result<Value> {
    let root = artifacts_dir(project);
    let description = match &args.description {
        Some(text) if text.trim().is_empty() => None,
        Some(text) => Some(one_line("description", text, MAX_DESCRIPTION)?),
        None => None,
    };
    let content = content_of(&args, cwd)?;
    let now = now_ms()?;
    let Some(id) = args.id.as_deref() else {
        let title = one_line("title", args.title.as_deref().unwrap_or_default(), MAX_TITLE)?;
        let (kind, file, bytes) = content.context("give the file's path, or content with its kind")?;
        let (backend, model) = source(project, run)?;
        let id = new_id(&title);
        let meta = json!({
            "id": id, "title": title, "description": description, "kind": kind, "file": file,
            "runId": run, "backend": backend, "model": model,
            "createdAt": now, "updatedAt": now, "revision": 1,
        });
        std::fs::create_dir_all(&root).with_context(|| format!("create {}", root.display()))?;
        let temp = root.join(format!(".new-{}", uuid::Uuid::new_v4().simple()));
        let built = std::fs::create_dir(&temp)
            .and_then(|()| std::fs::write(temp.join(file), &bytes))
            .and_then(|()| std::fs::write(temp.join("meta.json"), serde_json::to_vec_pretty(&meta)?))
            .and_then(|()| std::fs::rename(&temp, root.join(&id)));
        if let Err(error) = built {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(error).with_context(|| format!("save the artifact in {}", root.display()));
        }
        return Ok(meta);
    };
    if !valid_id(id) {
        bail!("no artifact {id:?} in this project");
    }
    let dir = root.join(id);
    let meta_path = dir.join("meta.json");
    let raw = match std::fs::read(&meta_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => bail!("no artifact {id:?} in this project"),
        Err(error) => return Err(error).with_context(|| format!("read {}", meta_path.display())),
    };
    let mut meta: Value = serde_json::from_slice(&raw).with_context(|| format!("parse {}", meta_path.display()))?;
    if content.is_none() && args.title.is_none() && description.is_none() {
        bail!("nothing to update: give a new title, description, path or content");
    }
    if let Some(title) = &args.title {
        meta["title"] = json!(one_line("title", title, MAX_TITLE)?);
    }
    if description.is_some() {
        meta["description"] = json!(description);
    }
    let old_file = meta["file"].as_str().map(str::to_string);
    if let Some((kind, file, bytes)) = content {
        write_atomic(&dir.join(file), &bytes)?;
        meta["kind"] = json!(kind);
        meta["file"] = json!(file);
    }
    meta["updatedAt"] = json!(now);
    meta["revision"] = json!(meta["revision"].as_u64().unwrap_or(0) + 1);
    write_atomic(&meta_path, &serde_json::to_vec_pretty(&meta)?)?;
    if let Some(old) = old_file.filter(|old| Some(old.as_str()) != meta["file"].as_str()) {
        let _ = std::fs::remove_file(dir.join(old));
    }
    Ok(meta)
}

/// The project's artifacts, newest change first.
pub(crate) fn list(project: &Path) -> Result<Vec<Value>> {
    let root = artifacts_dir(project);
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("read {}", root.display())),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if !valid_id(&name.to_string_lossy()) {
            continue;
        }
        // A folder without meta.json is not one of Rudder's (agents also
        // leave their own files under .rudder/artifacts).
        let Ok(raw) = std::fs::read(entry.path().join("meta.json")) else {
            continue;
        };
        let meta: Value = serde_json::from_slice(&raw)
            .with_context(|| format!("parse {}", entry.path().join("meta.json").display()))?;
        found.push(json!({
            "id": meta["id"], "title": meta["title"], "kind": meta["kind"],
            "description": meta["description"], "runId": meta["runId"],
            "updatedAt": meta["updatedAt"], "revision": meta["revision"],
        }));
    }
    found.sort_by_key(|meta| std::cmp::Reverse(meta["updatedAt"].as_u64().unwrap_or(0)));
    found.truncate(MAX_LIST);
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rudder-artifacts-{tag}-{}", uuid::Uuid::new_v4()));
        let run = crate::native_run_dir(&dir, "chat-1");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::write(run.join("run.json"), r#"{"backend":"antigravity","model":"gemini-4-neon-medium"}"#).unwrap();
        dir
    }

    fn args(value: Value) -> PublishArgs {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn publishes_a_file_and_updates_it_in_place() {
        let dir = project("file");
        std::fs::write(dir.join("report.html"), "<h1>Q3</h1>").unwrap();
        let first = publish(&dir, "chat-1", args(json!({"title":"  Q3 revenue\nreport ","path":"report.html"})), &dir).unwrap();
        let id = first["id"].as_str().unwrap().to_string();
        assert!(id.starts_with("q3-revenue-report-"), "{id}");
        assert_eq!(first["title"], "Q3 revenue report");
        assert_eq!((first["kind"].as_str(), first["backend"].as_str(), first["model"].as_str()), (Some("html"), Some("antigravity"), Some("gemini-4-neon-medium")));
        let stored = artifacts_dir(&dir).join(&id);
        assert_eq!(std::fs::read_to_string(stored.join("content.html")).unwrap(), "<h1>Q3</h1>");

        // Same id, new kind: the link stays, the old file goes.
        let second = publish(&dir, "chat-1", args(json!({"id":id,"content":"# Q3\nUp 4%","kind":"markdown"})), &dir).unwrap();
        assert_eq!((second["revision"].as_u64(), second["title"].as_str(), second["file"].as_str()), (Some(2), Some("Q3 revenue report"), Some("content.md")));
        assert!(!stored.join("content.html").exists());
        let listed = list(&dir).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0]["id"].as_str(), listed[0]["kind"].as_str()), (Some(id.as_str()), Some("markdown")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_what_it_cannot_keep() {
        let dir = project("refuse");
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        let cases = [
            json!({"title":"t","path":"notes.txt"}),
            json!({"title":"t","content":"<p>x</p>"}),
            json!({"title":"t","content":"x","kind":"pdf"}),
            json!({"title":" ","content":"x","kind":"html"}),
            json!({"title":"t"}),
            json!({"title":"t","path":"missing.html"}),
            json!({"id":"../etc","title":"t"}),
            json!({"id":"nope-123456","title":"t"}),
        ];
        for case in cases {
            assert!(publish(&dir, "chat-1", args(case.clone()), &dir).is_err(), "{case}");
        }
        assert!(serde_json::from_value::<PublishArgs>(json!({"title":"t","extra":1})).is_err());
        assert!(list(&dir).unwrap().is_empty(), "nothing half made");
        // Folders agents leave there themselves are not artifacts.
        std::fs::create_dir_all(artifacts_dir(&dir).join("loose")).unwrap();
        std::fs::write(artifacts_dir(&dir).join("demo.gif"), "x").unwrap();
        assert!(list(&dir).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
