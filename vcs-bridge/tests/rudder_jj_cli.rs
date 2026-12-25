#![cfg(all(feature = "cli", target_os = "linux"))] // forks use Linux OverlayFS
//! rudder-jj behaves like stock jj on a normal repo, and forks via rudder-overlay.

use std::path::Path;
use std::process::Command;

fn jj(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_rudder-jj"))
        .args(args)
        .current_dir(cwd)
        .env("JJ_USER", "Test")
        .env("JJ_EMAIL", "test@invalid.example")
        .env("JJ_CONFIG", cwd.join("no-config.toml"))
        .env_remove("RUDDER_JJ_CLIENT_CONFIG")
        .env_remove("RUDDER_JJ_HOST_CONTEXT")
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn log_status_commit_on_a_normal_repo_and_overlay_fork_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    for i in 0..20 {
        std::fs::write(repo.join("src").join(format!("f{i}.txt")), format!("{i}\n")).unwrap();
    }
    jj(&repo, &["git", "init", "--colocate"]);
    assert!(jj(&repo, &["status"]).contains("A src/f1.txt"));
    jj(&repo, &["commit", "-m", "base"]);
    assert_eq!(jj(&repo, &["log", "--no-graph", "-r", "@-", "-T", "description"]), "base\n");
    assert!(jj(&repo, &["status"]).contains("The working copy has no changes"));

    // Fork with the main checkout itself as lower layer: no files copied.
    let fork = dir.path().join("fork");
    jj(&repo, &[
        "rudder-fork-add", fork.to_str().unwrap(), "--name", "f1", "-r", "@-",
        "--lower", repo.to_str().unwrap(), "--lowers-root", dir.path().join("lowers").to_str().unwrap(),
    ]);
    let names: Vec<_> = std::fs::read_dir(&fork).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, vec![std::ffi::OsString::from(".jj")]);
    let upper = fork.join(".jj/working_copy/upper");
    std::fs::create_dir_all(upper.join("src")).unwrap();
    std::fs::write(upper.join("src/f3.txt"), "changed\n").unwrap();
    std::fs::write(upper.join("new.txt"), "new\n").unwrap();
    assert_eq!(jj(&fork, &["diff", "--summary"]), "A new.txt\nM src/f3.txt\n");
}

/// Runs `script` in a private user+mount namespace with the fork's overlay
/// mounted at its workspace path and `.jj` bound back, as the fork's enter
/// script does (src/warm-snapshot.ts ENTER_SCRIPT); `$JJ` is rudder-jj.
/// None when rootless OverlayFS is unavailable here.
fn in_live_fork(dir: &Path, fork: &Path, script: &str) -> Option<std::process::Output> {
    let jjmnt = dir.join("jjmnt");
    std::fs::create_dir_all(&jjmnt).unwrap();
    let run = |script: &str| {
        let full = format!(
            r#"mount --bind "$M/.jj" "$J"
L="$(readlink -f "$(cat "$J/working_copy/lower")")"
mount -t overlay overlay -o "lowerdir=$L,upperdir=$J/working_copy/upper,workdir=$J/working_copy/work,userxattr" "$M"
mount --bind "$J" "$M/.jj"
cd "$M"
{script}"#
        );
        Command::new("unshare")
            .args(["-Urm", "sh", "-ec", &full])
            .env("M", fork)
            .env("J", &jjmnt)
            .env("JJ", env!("CARGO_BIN_EXE_rudder-jj"))
            .env("JJ_USER", "Test")
            .env("JJ_EMAIL", "test@invalid.example")
            .env("JJ_CONFIG", dir.join("no-config.toml"))
            .env_remove("RUDDER_JJ_CLIENT_CONFIG")
            .env_remove("RUDDER_JJ_HOST_CONTEXT")
            .output()
            .unwrap()
    };
    if !run("true").status.success() {
        eprintln!("skipping: rootless OverlayFS unavailable here");
        return None;
    }
    Some(run(script))
}

/// A repo whose main checkout is at bookmark `base` (f.txt "one", gone.txt),
/// with bookmark `next` on top of it (f.txt "two", sub/new.txt, no gone.txt),
/// and an overlay fork of `base` whose lower layer is the main checkout.
fn repo_with_fork(dir: &Path) -> std::path::PathBuf {
    let repo = dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("f.txt"), "one\n").unwrap();
    std::fs::write(repo.join("gone.txt"), "bye\n").unwrap();
    jj(&repo, &["git", "init"]);
    jj(&repo, &["commit", "-m", "base"]);
    jj(&repo, &["bookmark", "create", "base", "-r", "@-"]);
    std::fs::write(repo.join("f.txt"), "two\n").unwrap();
    std::fs::remove_file(repo.join("gone.txt")).unwrap();
    std::fs::create_dir(repo.join("sub")).unwrap();
    std::fs::write(repo.join("sub/new.txt"), "new\n").unwrap();
    jj(&repo, &["commit", "-m", "next"]);
    jj(&repo, &["bookmark", "create", "next", "-r", "@-"]);
    jj(&repo, &["new", "base"]);
    let fork = dir.join("fork");
    jj(&repo, &[
        "rudder-fork-add", fork.to_str().unwrap(), "--name", "f1", "-r", "base",
        "--lower", repo.to_str().unwrap(), "--lowers-root", dir.join("lowers").to_str().unwrap(),
    ]);
    fork
}

/// An agent's own `jj new` inside its live fork: the mount must show the new
/// commit's files and stay writable, and the edit made after it must land on
/// top of the new commit.
#[test]
fn check_out_inside_the_live_fork_mount_updates_its_files() {
    let dir = tempfile::tempdir().unwrap();
    let fork = repo_with_fork(dir.path());
    let Some(output) = in_live_fork(
        dir.path(),
        &fork,
        r#""$JJ" new next
test "$(cat f.txt)" = two
test ! -e gone.txt
test "$(cat sub/new.txt)" = new
printf mine > mine.txt
"$JJ" diff --summary
"$JJ" log --no-graph -r @- -T description"#,
    ) else {
        return;
    };
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(String::from_utf8_lossy(&output.stdout), "A mine.txt\nnext\n");
    // Outside the namespace, as Rudder snapshots the fork at the end.
    assert_eq!(jj(&fork, &["diff", "--summary"]), "A mine.txt\n");
    assert_eq!(jj(&fork, &["log", "--no-graph", "-r", "@-", "-T", "description"]), "next\n");
}

/// A rebase inside the live fork that conflicts: the conflicted file leaves
/// the view and stays conflicted until the agent writes it, and `jj undo`
/// still works.
#[test]
fn conflicted_check_out_inside_the_live_fork_mount_stays_conflicted_until_written() {
    let dir = tempfile::tempdir().unwrap();
    let fork = repo_with_fork(dir.path());
    let conflict = r#"-T 'if(conflict, "conflicted", "resolved") ++ "\n"'"#;
    let Some(output) = in_live_fork(
        dir.path(),
        &fork,
        &format!(
            r#"printf agent > f.txt
"$JJ" describe -m agent
"$JJ" rebase -r @ -d next
test ! -e f.txt
"$JJ" log --no-graph -r @ {conflict}
"$JJ" undo
test "$(cat f.txt)" = agent
"$JJ" log --no-graph -r @ {conflict}
"$JJ" describe -m again
"$JJ" rebase -r @ -d next
"$JJ" log --no-graph -r @ {conflict}
printf merged > f.txt
"$JJ" log --no-graph -r @ {conflict}"#
        ),
    ) else {
        return;
    };
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(String::from_utf8_lossy(&output.stdout), "conflicted\nresolved\nconflicted\nresolved\n");
    assert_eq!(jj(&fork, &["file", "show", "-r", "@", "f.txt"]), "merged");
}

/// A bare tree already sits where the warm snapshot's link would go, and a live
/// fork mounts it: new forks (two at once) still get the snapshot, and the old
/// fork keeps its lower, its files and its writes.
#[test]
fn new_forks_get_the_warm_snapshot_beside_a_mounted_bare_tree() {
    let dir = tempfile::tempdir().unwrap();
    let old = repo_with_fork(dir.path());
    // Outside its namespace this writes `next` as a bare tree.
    jj(&old, &["new", "next"]);
    let lower_of = |fork: &Path| std::fs::read_to_string(fork.join(".jj/working_copy/lower")).unwrap();
    let bare = lower_of(&old);
    let warm = dir.path().join("warm");
    std::fs::create_dir_all(warm.join("sub")).unwrap();
    std::fs::create_dir_all(warm.join("node_modules/dep")).unwrap();
    std::fs::create_dir(warm.join(".jj")).unwrap();
    std::fs::write(warm.join("f.txt"), "two\n").unwrap();
    std::fs::write(warm.join("sub/new.txt"), "new\n").unwrap();
    std::fs::write(warm.join("node_modules/dep/index.js"), "ok\n").unwrap();
    let root = dir.path().display();
    let Some(output) = in_live_fork(
        dir.path(),
        &old,
        &format!(
            r#"echo mine > mine.txt
add() {{ (cd {root}/repo && "$JJ" rudder-fork-add {root}/$1 --name $1 -r next --lower {root}/warm --lowers-root {root}/lowers); }}
add a & first=$!
add b
wait $first
test "$(cat sub/new.txt)" = new
echo more >> f.txt
test ! -e node_modules"#
        ),
    ) else {
        return;
    };
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(lower_of(&old), bare);
    assert!(!Path::new(&bare).is_symlink() && Path::new(&bare).is_dir());
    assert_eq!(jj(&old, &["diff", "--summary"]), "M f.txt\nA mine.txt\n");
    for name in ["a", "b"] {
        let fork = dir.path().join(name);
        assert_eq!(std::fs::canonicalize(lower_of(&fork)).unwrap(), warm.canonicalize().unwrap());
        // A later command that rewrites the state keeps the snapshot.
        jj(&fork, &["describe", "-m", "work"]);
        assert!(Path::new(&lower_of(&fork)).join("node_modules/dep/index.js").exists());
    }
}
