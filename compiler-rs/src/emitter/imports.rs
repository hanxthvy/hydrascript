//! Import resolution: which specifier a name came from, and its parameter list.

/// Build the `import ... from '...'` line for one `Kind::Import`.
///
/// The one place that shapes an import: the four copies that used to live in
/// the `.hyx` and `.hys` emitters had already drifted. Also the one place that
/// rejects a specifier that would break out of the single-quoted string —
/// `from "a'; globalThis.pwned=1; '" import x` emitted a top-level statement on
/// both targets.
///
/// `is_asset` and `is_default_only` are the two resolution questions the two
/// emitters answer differently; everything else is shape.
pub(crate) fn import_line(
    from: Option<&str>,
    names: &[String],
    is_asset: impl Fn(&str) -> bool,
    is_default_only: impl Fn(&str) -> bool,
) -> String {
    let Some(spec) = from else {
        return format!("import {} from 'hydra';", names.join(", "));
    };
    // `hydra_js` is the `.hys` spelling of the runtime package.
    let mod_name = if spec == "hydra_js" { "hydra" } else { spec };
    let safe = safe_specifier(mod_name);
    if names.is_empty() {
        return format!("import '{safe}';");
    }
    let binding = names.join(", ");
    if names.len() == 1 && names[0].starts_with("* as ") {
        return format!("import {binding} from '{safe}';");
    }
    if names.len() == 1 && (is_asset(mod_name) || is_default_only(mod_name)) {
        return format!("import {binding} from '{safe}';");
    }
    format!("import {{ {binding} }} from '{safe}';")
}

/// The specifier as it can appear inside the single quotes of an `import`, or
/// a visible marker when it cannot.
///
/// A specifier comes from a string literal in the source, so it can contain any
/// character that is legal inside that literal — including a quote that would
/// end the emitted `'...'` early and turn the rest into code. Escape rather
/// than reject: a path with a backslash (`C:\app\lib`) is a legitimate spec on
/// Windows, and escaping keeps that working while making every character inert.
fn safe_specifier(spec: &str) -> String {
    let mut out = String::with_capacity(spec.len());
    for c in spec.chars() {
        match c {
            '\'' => out.push_str("\\'"),
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\0' => out.push_str("\\0"),
            other => out.push(other),
        }
    }
    out
}

/// Map the Python type names in one `interface` field line.
///
/// Whole bare identifiers only: the old `.replace(": str", ": string")` chain
/// turned `a: string` into `a : stringing;`. Handles `name?: type` and
/// `name: type`; anything else passes through unchanged.
pub(crate) fn map_interface_line(line: &str) -> String {
    let Some((name, ty)) = line.split_once(':') else {
        return line.to_string();
    };
    // A union (`str | None`) maps part by part; anything with brackets or
    // generics is left exactly as written.
    let parts: Vec<String> = ty
        .split('|')
        .map(|p| {
            let t = p.trim();
            let mapped = match t {
                "str" => "string",
                "int" | "float" => "number",
                "bool" => "boolean",
                "None" => "null",
                "Any" => "any",
                "list" => "any[]",
                "dict" => "Record<string, any>",
                other => other,
            };
            mapped.to_string()
        })
        .collect();
    format!("{}: {}", name.trim(), parts.join(" | "))
}



pub(super) fn import_shapes_as_default(spec: &str, base_dir: Option<&std::path::Path>) -> bool {
    let dir = match base_dir {
        Some(d) => d,
        None => return false,
    };
    if !(spec.starts_with("./") || spec.starts_with("../")) {
        return false;
    }
    let base = dir.join(spec);
    // Same guard as `imported_fn_params`: stay inside the source tree, and
    // never read a device, FIFO or huge file. Without it `from "../dev/zero"
    // import x` blocked the build forever.
    let Ok(base_real) = std::fs::canonicalize(dir) else {
        return false;
    };
    const EXTS: &[&str] = &["", ".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".hyx", ".hys"];
    for ext in EXTS {
        let candidate = if ext.is_empty() {
            base.clone()
        } else {
            std::path::PathBuf::from(format!("{}{}", base.display(), ext))
        };
        let Ok(real) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if !real.starts_with(&base_real) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&real) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 1024 * 1024 {
            continue;
        }
        let source = match std::fs::read_to_string(&real) {
            Ok(s) => s,
            Err(_) => continue,
        };

        // If the imported candidate is a HydraScript file (.hyx/.hys/.hsx/.hs),
        // components (`component Name():`) and functions (`export def`) are always
        // emitted as named exports (`export function Name()`). They should never be
        // shaped as default imports.
        let is_hydra_source = candidate.extension().is_some_and(|e| {
            e == "hyx" || e == "hys" || e == "hsx" || e == "hs"
        });
        if is_hydra_source {
            // HydraScript files always emit named exports for components and functions.
            continue;
        }

        // Strip single-line comments so a mention of "export default" inside a comment
        // does not fool the heuristic into generating a broken default import.
        let non_comment_lines: Vec<&str> = source
            .lines()
            .map(|l| l.trim_start())
            .filter(|l| !l.starts_with("//") && !l.starts_with("#") && !l.starts_with("/*") && !l.starts_with("*"))
            .collect();
        let cleaned = non_comment_lines.join("\n");

        let has_default = cleaned.contains("export default")
            || cleaned.contains("module.exports")
            || cleaned.contains("exports.default");
        if !has_default {
            continue;
        }
        // `export { X }` / `export const X` / `export function X` / `component X` mean the named
        // import already works, and a default import would then be wrong.
        let named_hints = [
            "export {",
            "export const ",
            "export function ",
            "export class ",
            "export let ",
            "export var ",
            "component ",
        ];
        if named_hints.iter().any(|h| cleaned.contains(h)) {
            continue;
        }
        return true;
    }
    false
}

/// The parameter names of `name` defined in another HydraScript file.
///
/// Reads the source and finds `def name(a, b=1)` / `export def name(...)`.
/// Defaults are not returned: they matter for a MISSING argument, and the
/// compiler only reorders what the caller passed.
/// Is this a bare package name (`react`, `@scope/pkg`) rather than a path?
///
/// The distinction decides whether the signature can be read from disk: a
/// package's entrypoint is resolved by the bundler, not by this compiler.
fn is_package_specifier(spec: &str) -> bool {
    let s = spec.trim();
    if s.starts_with("./") || s.starts_with("../") || s.starts_with('/') {
        return false;
    }
    if s.starts_with("@scope/") || s.starts_with('@') {
        // `@scope/name` or `@scope/name/sub` — a package either way.
        return !s.contains(".h");
    }
    // No leading dot and no EXTENSION: `react`, `date-fns`. A project file
    // always carries `.hys`/`.hyx`/`.hs`/`.hsx` or a slash.
    !s.contains('/') && !s.contains(".h")
}

/// The same signature reader, for the plain-JS target.
///
/// `hx_target` compiles `.hys` files and has its own emitter with its own
/// fields; rather than duplicate a line-oriented parser (and let the two
/// disagree about what a `def` header looks like), this exposes the one that
/// already exists.
pub fn imported_fn_params_for_hx(
    spec: &str,
    name: &str,
    base_dir: Option<&std::path::Path>,
) -> Option<Vec<String>> {
    imported_fn_params(spec, name, base_dir)
}

pub(super) fn imported_fn_params(spec: &str, name: &str, base_dir: Option<&std::path::Path>) -> Option<Vec<String>> {
    let dir = base_dir?;
    // Only a RELATIVE specifier can be read back: an npm package's signature
    // lives in `node_modules` behind whatever its entrypoint does, and reading
    // it here would be guessing. That bound was always correct.
    //
    // What was WRONG was the test for "relative": it required a leading `./` or
    // `../`, and the language's own idiom is `from "lib/stats.hys" import f`
    // (no dot), which the bundler resolves fine. So keyword arguments to a
    // function imported that way were a COMPILE ERROR while the same call with
    // the same file spelled `./lib/stats.hys` worked — two answers for one
    // import, decided by punctuation nobody documents.
    //
    // Anything that is not a bare package name is a project path. A package
    // name is one identifier, optionally scoped, with no slash after it.
    if spec.trim().is_empty() || is_package_specifier(spec) {
        return None;
    }
    let base = dir.join(spec);
    // Bound what a `from "..." import` may READ — and never block on it.
    //
    // Two holes here. A specifier that climbs out of the source tree
    // (`from "../../../../etc/passwd" import x`) was read whenever it happened to
    // parse, and a device or FIFO (`from "/dev/zero" import x`) never returned:
    // the compiler was still allocating after five seconds. Neither exfiltrates
    // content — only "has export default" and parameter names reach the output —
    // but a build that hangs on a hostile file is a build that hangs.
    let Ok(base_real) = std::fs::canonicalize(dir) else {
        return None;
    };
    for ext in ["", ".hys", ".hyx", ".hs", ".hsx"] {
        let candidate = if ext.is_empty() {
            base.clone()
        } else {
            std::path::PathBuf::from(format!("{}{}", base.display(), ext))
        };
        // Canonicalize FIRST: it resolves `..` and symlinks, and it fails for a
        // path that does not exist, which is the common case here.
        let Ok(real) = std::fs::canonicalize(&candidate) else {
            continue;
        };
        if !real.starts_with(&base_real) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&real) else {
            continue;
        };
        // A regular file, and a small one: `/dev/zero` is neither.
        if !meta.is_file() || meta.len() > 1024 * 1024 {
            continue;
        }
        let Ok(source) = std::fs::read_to_string(&real) else {
            continue;
        };
        // Line-oriented scan: a `def` header is one line, and the compiler has
        // no cross-file parser. `def name(` at any indentation, optional
        // `export`, optional `async`.
        for line in source.lines() {
            let trimmed = line.trim_start();
            let trimmed = trimmed.strip_prefix("export ").unwrap_or(trimmed);
            let trimmed = trimmed.strip_prefix("async ").unwrap_or(trimmed);
            let Some(rest) = trimmed.strip_prefix("def ") else {
                continue;
            };
            let Some(open) = rest.find('(') else { continue };
            if rest[..open].trim() != name {
                continue;
            }
            let Some(close) = rest.rfind(')') else { continue };
            let inner = &rest[open + 1..close];
            let mut params = Vec::new();
            for p in inner.split(',') {
                let p = p.trim();
                if p.is_empty() {
                    continue;
                }
                // `a: int = 1` -> `a`; `*args` -> `args`.
                let head = p.split([':', '=']).next().unwrap_or(p).trim();
                let head = head.trim_start_matches('*').trim();
                if !head.is_empty() {
                    params.push(head.to_string());
                }
            }
            return Some(params);
        }
    }
    None
}

/// The parameter names of a METHOD, looked up by its bare name.
///
/// Signatures are recorded as `Class.method`. The receiver's type is not always
/// known here (`x.greet(...)` where `x` came from a call), so the lookup asks a
/// weaker question: is there exactly ONE class in this file declaring `greet`?
/// If there is, that signature is the only candidate and using it is right. If
/// two classes declare it, the answer is genuinely ambiguous and the caller
/// falls back to the plain error rather than guessing which class `x` is.
pub(super) fn method_params(
    table: &std::collections::HashMap<String, Vec<String>>,
    method: &str,
) -> Option<Vec<String>> {
    let suffix = format!(".{}", method);
    let mut found: Option<&Vec<String>> = None;
    for (key, params) in table {
        if !key.ends_with(&suffix) {
            continue;
        }
        if found.is_some() {
            return None; // ambiguous: two classes declare this name
        }
        found = Some(params);
    }
    found.cloned()
}
