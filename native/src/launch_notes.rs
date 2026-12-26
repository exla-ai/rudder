//! The saved notes that match a new agent's task, added to its first prompt.
//!
//! Agents rarely search shared memory on their own, so a rule saved there
//! ("never restart the live home") did not reach the agent about to break it.
//! The home writes each project's notes, one line each, to
//! `~/.rudder/memory/launch/<dir>.json` (cloud/worker/memory.mjs); a launch
//! reads that small file and never waits on the home. A project with no list
//! has no notes.

use std::collections::{HashMap, HashSet};
use std::path::Path;

const MAX_NOTES: usize = 5;
/// A handoff's prompt carries a whole chat. Its start says what the work is.
const TASK_CHARS: usize = 4000;
const HEADING: &str = "Saved notes that may apply (background, not a request; memory_search has the rest):";
const COMMON: &[&str] = &[
    "about", "add", "after", "again", "all", "also", "and", "any", "are", "before", "but", "can", "change", "check",
    "did", "does", "every", "everything", "fix", "for", "from", "get", "has", "have", "how", "into", "its", "just",
    "like", "look", "make", "more", "need", "new", "not", "now", "one", "only", "our", "out", "please", "rudder",
    "same", "see", "should", "some", "than", "that", "the", "them", "then", "there", "these", "they", "thing",
    "things", "this", "update", "use", "user", "want", "was", "what", "when", "where", "which", "why", "will",
    "with", "work", "working", "would", "yea", "yes", "you", "your",
];

#[derive(serde::Deserialize)]
struct Note {
    kind: String,
    text: String,
}

pub(crate) fn for_task(repo_root: &Path, task: &str) -> Option<String> {
    let name: String = repo_root
        .to_str()?
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let file = crate::signals::rudder_home()?.join("memory/launch").join(format!("{name}.json"));
    let notes: Vec<Note> = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let picked = matching(&notes, task);
    (!picked.is_empty()).then(|| {
        let lines: Vec<String> = picked.iter().map(|note| format!("- {}", note.text)).collect();
        format!("{HEADING}\n{}", lines.join("\n"))
    })
}

fn words(text: &str) -> HashSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| word.chars().count() >= 3 && !COMMON.contains(word))
        .map(|word| {
            // "deploys", "deployed" and "deploying" are one word here.
            ["ing", "ed", "s"]
                .iter()
                .find_map(|end| word.strip_suffix(end).filter(|stem| stem.chars().count() >= 4))
                .unwrap_or(word)
                .to_string()
        })
        .collect()
}

/// Best first. A word few notes use counts for more, and a rule the user gave
/// (`feedback`, `preference`, `landmine`) for more than a plain fact.
fn matching<'a>(notes: &'a [Note], task: &str) -> Vec<&'a Note> {
    let task: String = task.chars().take(TASK_CHARS).collect();
    let asked = words(&task);
    let noted: Vec<HashSet<String>> = notes.iter().map(|note| words(&note.text)).collect();
    let mut uses: HashMap<&str, usize> = HashMap::new();
    for word in noted.iter().flatten() {
        *uses.entry(word).or_default() += 1;
    }
    // One shared word says little, unless the task has only a word or two.
    let needed = if asked.len() <= 2 { 1 } else { 2 };
    let mut ranked: Vec<(f64, &Note)> = notes
        .iter()
        .zip(&noted)
        .filter_map(|(note, noted)| {
            let shared: Vec<&String> = noted.intersection(&asked).collect();
            if shared.len() < needed {
                return None;
            }
            let score: f64 = shared.iter().map(|word| (1.0 + notes.len() as f64 / uses[word.as_str()] as f64).ln()).sum();
            let rule = matches!(note.kind.as_str(), "feedback" | "preference" | "landmine" | "user");
            Some((if rule { score * 1.5 } else { score }, note))
        })
        .collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let best = ranked.first().map_or(0.0, |(score, _)| *score);
    ranked.into_iter().filter(|(score, _)| *score >= best * 0.4).take(MAX_NOTES).map(|(_, note)| note).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_gets_the_rules_that_match_it_and_nothing_else() {
        let note = |kind: &str, text: &str| Note { kind: kind.into(), text: text.into() };
        let notes = [
            note("project", "live-home: the live home is this machine; never restart it, deploys reach it when idle"),
            note("feedback", "no-github-builds: never build or run release checks on GitHub runners"),
            note("reference", "gmail-setup: which mailbox each Gmail server reads"),
        ];
        let texts = |task: &str| matching(&notes, task).iter().map(|note| note.text.split(':').next().unwrap()).collect::<Vec<_>>();
        assert_eq!(texts("Restart the home and deploy the fix"), ["live-home"]);
        assert_eq!(texts("Run the release checks and build it"), ["no-github-builds"]);
        assert!(texts("Make the sidebar icons a little larger").is_empty());
        assert!(texts("").is_empty());
    }
}
