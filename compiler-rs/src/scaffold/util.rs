//! Small shared helpers: argument parsing, versions, JSON escaping, walking a tree.

use std::path::{Path, PathBuf};

use super::*;

pub(super) fn has_help(args: &[String]) -> bool {
    args.iter().any(|a| a == "--help" || a == "-h")
}

/// First positional (non-flag) argument, if any.
pub(super) fn positional(args: &[String]) -> Option<&String> {
    args.iter().find(|a| !a.starts_with('-'))
}

/// Run `program args...` and return its trimmed stdout, or `None` if the
/// program is missing, exits non-zero, or prints nothing.
pub(super) fn version_of(program: &str) -> Option<String> {
    let out = std::process::Command::new(program)
        .arg("--version")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Append `s` as a JSON string literal, quotes included.
///
/// One escaper for the whole crate: `cli`, `tools`, `main` and the scaffold all
/// wrote this loop four times, so an escape fix in one place was a bug in three.
pub fn write_json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            other => out.push(other),
        }
    }
    out.push('"');
}

/// Escaped text for a JSON string, quotes NOT included (callers add their own).
pub(super) fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    write_json_string(s, &mut out);
    out.drain(..1);
    out.pop();
    out
}

// ---------------------------------------------------------------------------
// Tree walking
// ---------------------------------------------------------------------------

/// Recursively visit every regular file under `dir`, skipping `SKIP_DIRS`.
/// Missing or unreadable directories are silently ignored, so this never
/// panics on a bad path.
pub(super) fn walk(dir: &Path, visit: &mut dyn FnMut(&Path)) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // `file_type()` does not follow symlinks, which also keeps symlink
        // cycles from turning into infinite recursion.
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            let skip = path
                .file_name()
                .and_then(|n| n.to_str())
                .map_or(false, |n| SKIP_DIRS.contains(&n));
            if !skip {
                walk(&path, visit);
            }
        } else if kind.is_file() {
            visit(&path);
        }
    }
}

/// Every file under `dir`, sorted for deterministic output.
pub(super) fn collect_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk(dir, &mut |p| out.push(p.to_path_buf()));
    out.sort();
    out
}

