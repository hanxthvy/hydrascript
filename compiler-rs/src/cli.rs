// [xihanzu-NR]
//! Developer CLI: build, check, init.
//!
//! Subcommands on the same binary as the compiler, so the whole toolchain ships
//! as one 464KB executable with no Python anywhere in the loop.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use crate::{compile, parse_errors};
use crate::check_source;

fn find_hydraconfig() -> Option<PathBuf> {
    find_hydraconfig_from(&std::env::current_dir().ok()?)
}

/// Walk up from `start` looking for a project root.
///
/// Split out of `find_hydraconfig` so the positional-directory form can ask the
/// same question about the directory it was given. `hydra build examples/blog`
/// used to answer "no project here" for a path that is plainly a project, fall
/// through to the single-file compiler, and print
/// `OK: compiled 0 file(s)` with exit 0 — success reported for work that never
/// happened.
fn find_hydraconfig_from(start: &Path) -> Option<PathBuf> {
    let mut current = start.to_path_buf();
    loop {
        let candidate = current.join("hydraconfig.json");
        if candidate.is_file() {
            return Some(candidate);
        }
        if !current.pop() {
            break;
        }
    }
    None
}

/// The first positional argument, skipping flags and the values they take.
///
/// Kept in one place because three commands ask for it, and a command that
/// guesses wrong here is the difference between building the project named on
/// the command line and building whatever directory the shell happened to be in.
fn positional_dir(args: &[String]) -> Option<PathBuf> {
    let mut skip_next = false;
    for a in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "--port" || a == "--host" || a == "--target" || a == "-o" || a == "--out" {
            skip_next = true;
            continue;
        }
        if a.starts_with('-') {
            continue;
        }
        return Some(PathBuf::from(a));
    }
    None
}

/// What a positional directory means for a project-level command.
enum Positional {
    /// No positional argument: decide from the current directory.
    None,
    /// A real project: run the command against it.
    Project(PathBuf),
    /// The argument named something that cannot be a project. Already reported;
    /// the caller must exit non-zero rather than fall through to a different
    /// command — falling through is what turned "not a project" into
    /// "OK: compiled 29 file(s)".
    Invalid,
}

fn project_root(args: &[String]) -> Positional {
    let Some(dir) = positional_dir(args) else {
        return Positional::None;
    };
    let Ok(cwd) = std::env::current_dir() else {
        eprintln!("hydra: cannot read the current directory");
        return Positional::Invalid;
    };
    let abs = cwd.join(dir);
    if find_hydraconfig_from(&abs).is_some() {
        return Positional::Project(abs);
    }
    if abs.is_dir() {
        eprintln!(
            "hydra: {} is not a HydraScript project (no hydraconfig.json)",
            abs.display()
        );
    } else {
        eprintln!("hydra: no such directory: {}", abs.display());
    }
    Positional::Invalid
}

/// Locate `packages/cli/runner.mjs`, which ships alongside the binary.
///
/// This used to be an absolute path into the author's checkout, so a globally
/// installed `hydra` either failed or ran a stranger's copy of the runner.
/// Resolution is now: explicit env var, then relative to the running binary,
/// then the build-time source tree (which is what a `cargo run` needs).
fn find_runner() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::env::var("HYDRA_RUNNER") {
        candidates.push(PathBuf::from(p));
    }
    if let Ok(exe) = std::env::current_exe() {
        // target/{debug,release}/hydra -> ../../../packages/cli/runner.mjs
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        for _ in 0..4 {
            let Some(d) = dir else { break };
            candidates.push(d.join("packages/cli/runner.mjs"));
            candidates.push(d.join("bin/runner.mjs"));
            dir = d.parent().map(|p| p.to_path_buf());
        }
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../packages/cli/runner.mjs"));
    candidates.into_iter().find(|p| p.is_file())
}

fn spawn_runner(cmd: &str, args: &[String]) -> ExitCode {
    let Some(runner_path) = find_runner() else {
        eprintln!("hydra: cannot find packages/cli/runner.mjs");
        eprintln!("hint: set HYDRA_RUNNER=/path/to/packages/cli/runner.mjs");
        return ExitCode::from(1);
    };
    let mut command = std::process::Command::new("node");
    command
        .arg(&runner_path)
        .arg(cmd)
        .args(args)
        .stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit());

    match command.spawn().and_then(|mut c| c.wait()) {
        Ok(status) => {
            if let Some(code) = status.code() {
                ExitCode::from(code as u8)
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(e) => {
            eprintln!("hydra: execution error: {}", e);
            ExitCode::from(1)
        }
    }
}

pub fn dev_cmd(args: &[String]) -> ExitCode {
    let has_help = args.iter().any(|a| a == "--help" || a == "-h");
    if find_hydraconfig().is_some() || has_help {
        spawn_runner("dev", args)
    } else {
        watch(args)
    }
}

pub fn build_cmd(args: &[String]) -> ExitCode {
    let has_help = args.iter().any(|a| a == "--help" || a == "-h");
    // `hydra build path/to/project` is the form every other toolchain accepts,
    // and it has to be honoured BEFORE the cwd lookup: the old order asked the
    // current directory, found nothing, and handed the path to the single-file
    // compiler, which compiled zero files and called it success.
    if has_help {
        return spawn_runner("build", args);
    }
    match project_root(args) {
        Positional::Project(_) => spawn_runner("build", args),
        Positional::Invalid => ExitCode::from(1),
        Positional::None => {
            if find_hydraconfig().is_some() {
                spawn_runner("build", args)
            } else {
                build(args)
            }
        }
    }
}

/// `hydra routes` reads the pages directory, which is project state rather than
/// compiler state, so it belongs to the runner even in a project without a
/// hydraconfig — the folder layout alone is enough to answer.
pub fn routes_cmd(args: &[String]) -> ExitCode {
    spawn_runner("routes", args)
}

pub fn preview_cmd(args: &[String]) -> ExitCode {
    let has_help = args.iter().any(|a| a == "--help" || a == "-h");
    if find_hydraconfig().is_some() || has_help {
        spawn_runner("preview", args)
    } else {
        eprintln!("hydra: preview requires hydraconfig.json");
        ExitCode::from(1)
    }
}

/// `hydra serve` / `hydra start` — serve a built project for a deployment.
///
/// The README documented `hydra serve` and the CLI had no such word, so the
/// binary treated it as a filename and answered
/// "cannot read serve: No such file or directory". A deployment command that
/// does not exist is worse than one that is missing from the docs.
pub fn serve_cmd(args: &[String]) -> ExitCode {
    let has_help = args.iter().any(|a| a == "--help" || a == "-h");
    if find_hydraconfig().is_some() || has_help {
        spawn_runner("serve", args)
    } else {
        eprintln!("hydra: serve requires hydraconfig.json");
        ExitCode::from(1)
    }
}

pub fn run(args: &[String]) -> ExitCode {
    match args.first().map(|s| s.as_str()) {
        // `run` goes to the Node runner, not to this binary.
        //
        // This used to compile the script and pipe the JS to `node -`, which
        // cannot resolve the `hydra` specifier the compiler emits
        // (`import { raise_ } from 'hydra'`). The result was
        // `ERR_MODULE_NOT_FOUND: Cannot find package 'hydra'` for any script
        // that used a runtime helper, while the README documents doing exactly
        // that. The runner bundles the script with the same resolver the build
        // uses, so there is one resolver and not two.
        Some("run") => forward_to_runner(&args[1..]),
        Some("dev") => dev_cmd(&args[1..]),
        Some("build") => build_cmd(&args[1..]),
        Some("routes") => routes_cmd(&args[1..]),
        Some("preview") => preview_cmd(&args[1..]),
        Some("serve") | Some("start") => serve_cmd(&args[1..]),
        Some("watch") => watch(&args[1..]),
        Some("check") => check(&args[1..]),
        Some("types") => types_cmd(&args[1..]),
        Some("init") => crate::scaffold::init(&args[1..]),
        Some("fmt") => crate::fmt::run(&args[1..]),
        Some("stats") => crate::scaffold::stats(&args[1..]),
        Some("doctor") => crate::scaffold::doctor(&args[1..]),
        Some("add") => crate::tools::add(&args[1..]),
        Some("remove") => crate::tools::remove(&args[1..]),
        Some("list") => crate::tools::list(&args[1..]),
        Some("clean") => crate::tools::clean(&args[1..]),
        Some("analyze") => crate::tools::analyze(&args[1..]),
        Some("repl") => repl(),
        Some(other) => {
            eprintln!("hydra: unknown command {:?}", other);
            eprintln!(
                "try: hydra dev | build | preview | routes | run | watch | repl | check | types | init | --help"
            );
            ExitCode::from(2)
        }
        None => repl(),
    }
}

/// Hand a subcommand to `packages/cli/runner.mjs`, which owns the bundler.
///
/// `HYDRA_RUNNER` points at it; without that the binary looks beside itself,
/// which is how the npm package ships (bin/hydra + packages/cli/runner.mjs).
pub fn forward_to_runner(args: &[String]) -> ExitCode {
    let Some(runner) = find_runner() else {
        eprintln!(
            "hydra: cannot find the Node runner (packages/cli/runner.mjs). \
             Set HYDRA_RUNNER to its path."
        );
        return ExitCode::from(1);
    };
    let status = std::process::Command::new("node")
        .arg(&runner)
        .arg("run")
        .args(args)
        .status();
    match status {
        Ok(s) => ExitCode::from(s.code().unwrap_or(1) as u8),
        Err(e) => {
            eprintln!("hydra: could not start node: {e}");
            ExitCode::from(1)
        }
    }
}

pub fn run_script(args: &[String]) -> ExitCode {
    let file_arg = match args.iter().find(|a| !a.starts_with('-')) {
        Some(f) => PathBuf::from(f),
        None => {
            eprintln!("hydra: run requires a script file (e.g. hydra run script.hys)");
            return ExitCode::from(2);
        }
    };
    let Ok(src) = fs::read_to_string(&file_arg) else {
        eprintln!("hydra: cannot read {}", file_arg.display());
        return ExitCode::from(1);
    };

    let filename = file_arg
        .file_name()
        .map_or_else(|| "script.hys".into(), |n| n.to_string_lossy().to_string());
    let (code, _map) = match compile(&src, &filename) {
        Ok(res) => res,
        Err(e) => {
            eprintln!("{}", e.pretty());
            return ExitCode::from(1);
        }
    };

    let file_str = file_arg.to_string_lossy();
    let file_idx = args.iter().position(|a| a == &file_str).unwrap_or(0);
    let script_args = &args[file_idx + 1..];

    // `Path::parent` of a bare filename ("script.hys") is `Some("")`, not
    // `None`, and spawning a child with an empty `current_dir` fails with
    // ENOENT — which surfaced as "neither node nor bun runtime found" even
    // though node was installed. Normalise to "." so `hydra run script.hys`
    // works from the directory holding the file.
    let parent_dir: PathBuf = match file_arg.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let spawn_dir = parent_dir.clone();

    let use_bun = code.contains("bun:")
        || code.contains("Bun.")
        || std::env::var("HYDRA_RUNTIME").as_deref() == Ok("bun")
        || std::env::var("npm_config_user_agent").map_or(false, |s| s.contains("bun"));

    let spawn_bun = || {
        std::process::Command::new("bun")
            .current_dir(spawn_dir.clone())
            .arg("-")
            .args(script_args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::inherit())
            .stderr(std::process::Stdio::inherit())
            .spawn()
    };

    let spawn_node = || {
        std::process::Command::new("node")
            .current_dir(spawn_dir.clone())
            .arg("--input-type=module")
            .arg("-")
            .args(script_args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::inherit())
            .stderr(std::process::Stdio::inherit())
            .spawn()
    };

    let mut child = if use_bun {
        match spawn_bun() {
            Ok(c) => c,
            Err(_) => match spawn_node() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("hydra: neither bun nor node runtime found: {}", e);
                    return ExitCode::from(1);
                }
            },
        }
    } else {
        match spawn_node() {
            Ok(c) => c,
            Err(_) => match spawn_bun() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("hydra: neither node nor bun runtime found: {}", e);
                    return ExitCode::from(1);
                }
            },
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(code.as_bytes());
    }

    match child.wait() {
        Ok(status) => {
            if let Some(c) = status.code() {
                ExitCode::from(c as u8)
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(e) => {
            eprintln!("hydra: execution error: {}", e);
            ExitCode::from(1)
        }
    }
}

/// Recursively collect every file under `dir` whose extension is `ext`.
fn collect(dir: &Path, ext: &str, out: &mut Vec<PathBuf>) {
    collect_inner(dir, ext, out, &mut Vec::new())
}

/// `collect`, but never walks through a symlinked directory.
///
/// `p.is_dir()` FOLLOWS the link, so a `up -> ..` inside a project made `hydra
/// check .` report the same file forty-one times — once per level of `../..`
/// it climbed before the path length finally stopped it. Following links also
/// means a checkout can point a "directory" at `/` and turn a check into a scan
/// of the whole filesystem. `symlink_metadata` does not follow, so a link is
/// skipped and `visited` catches a cycle reached any other way.
fn collect_inner(dir: &Path, ext: &str, out: &mut Vec<PathBuf>, visited: &mut Vec<PathBuf>) {
    let Ok(canon) = fs::canonicalize(dir) else {
        return;
    };
    if visited.contains(&canon) {
        return;
    }
    visited.push(canon);
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        let is_link = e.file_type().map(|t| t.is_symlink()).unwrap_or(false);
        if is_link {
            // A symlink to a FILE is still a file to check — that is a normal
            // monorepo layout. A symlink to a directory is what creates cycles.
            let target_is_file = fs::metadata(&p).map(|m| m.is_file()).unwrap_or(false);
            if target_is_file && p.extension().map_or(false, |x| x == ext) {
                out.push(p);
            }
            continue;
        }
        if p.is_dir() {
            if p.file_name()
                .map_or(false, |n| n == "node_modules" || n == "dist" || n == ".git")
            {
                continue;
            }
            collect_inner(&p, ext, out, visited);
        } else if p.extension().map_or(false, |x| x == ext) {
            out.push(p);
        }
    }
}

fn targets(args: &[String]) -> Vec<PathBuf> {
    // A DIRECTORY argument used to be read as a file: `hydra check examples/blog/src`
    // said "clean: 1 file(s) checked" because `fs::read_to_string` on a directory
    // fails and the loop just skipped it. Expanding directories here is what makes
    // "check the whole source" mean what it says.
    let mut files: Vec<PathBuf> = Vec::new();
    for a in args.iter().filter(|a| !a.starts_with('-')) {
        let p = PathBuf::from(a);
        if p.is_dir() {
            let mut found = Vec::new();
            for ext in &["hyx", "hys", "hsx", "hs", "hx"] {
                collect(&p, ext, &mut found);
            }
            found.sort();
            files.extend(found);
        } else {
            files.push(p);
        }
    }
    if !files.is_empty() {
        return files;
    }
    let mut found = Vec::new();
    for ext in &["hyx", "hys", "hsx", "hs", "hx"] {
        collect(Path::new("src"), ext, &mut found);
    }
    if found.is_empty() {
        for ext in &["hyx", "hys", "hsx", "hs", "hx"] {
            collect(Path::new("."), ext, &mut found);
        }
    }
    found.sort();
    found
}

/// Where a compiled file goes: `watch-out/` (or `dist-watch/` if the caller says
/// so), mirroring the source tree.
///
/// Both `build` and `watch` used to write next to the source — `src/App.hyx`
/// became `src/App.tsx`. In a project that keeps its sources under version
/// control that is destructive: generated files appear beside real ones, `git
/// add` picks them up, and a reader cannot tell which is authored. Nothing
/// imports these outputs (the bundler compiles in-process), so they are a
/// readable view and belong in one throwaway directory.
fn output_paths(path: &Path) -> (PathBuf, PathBuf) {
    let is_js = path
        .extension()
        .map_or(false, |x| x == "hys" || x == "hs" || x == "hx");
    let out_ext = if is_js { "mjs" } else { "tsx" };
    // The mirror has to stay INSIDE `watch-out/`.
    //
    // Two ways it did not: `Path::join` with an ABSOLUTE path REPLACES the base
    // (`watch-out` + `/tmp/x.hyx` = `/tmp/x.hyx`), and a relative path with `..`
    // climbs out. Confirmed with `hydra watch ../target_dir/evil.hyx`, which wrote
    // `../target_dir/evil.tsx` — next to the source, over whatever was there.
    let rel = path.strip_prefix("src").unwrap_or(path);
    let mut safe = PathBuf::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => safe.push(part),
            // `.` adds nothing; root prefixes and `..` are exactly what must not
            // survive into a join.
            Component::CurDir | Component::RootDir | Component::Prefix(_) | Component::ParentDir => {}
        }
    }
    if safe.as_os_str().is_empty() {
        safe = PathBuf::from(
            path.file_name()
                .map(|n| n.to_os_string())
                .unwrap_or_else(|| std::ffi::OsString::from("anonymous")),
        );
    }
    let base = Path::new("watch-out");
    let out_file = base.join(&safe).with_extension(out_ext);
    let map_path = base.join(&safe).with_extension(format!("{}.map", out_ext));
    (out_file, map_path)
}

fn build(args: &[String]) -> ExitCode {
    if args.iter().any(|a| a == "-w" || a == "--watch") {
        let stripped: Vec<String> = args
            .iter()
            .filter(|a| a.as_str() != "-w" && a.as_str() != "--watch")
            .cloned()
            .collect();
        return watch(&stripped);
    }
    let verbose = args.iter().any(|a| a == "-v" || a == "--verbose");
    let files = targets(args);
    if files.is_empty() {
        eprintln!("hydra: no .hyx, .hys, .hsx, .hs, or .hx files found");
        return ExitCode::from(1);
    }

    let t0 = Instant::now();
    let mut errors = 0usize;

    for path in &files {
        let Ok(src) = fs::read_to_string(path) else {
            eprintln!("hydra: cannot read {}", path.display());
            errors += 1;
            continue;
        };
        let name = path
            .file_name()
            .map_or_else(|| "out.hyx".into(), |n| n.to_string_lossy().to_string());
        match compile(&src, &name) {
            Ok((code, map)) => {
                let (out_file, map_path) = output_paths(path);
                if let Some(parent) = out_file.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let map_name = map_path
                    .file_name()
                    .map_or_else(|| "out.map".into(), |n| n.to_string_lossy().to_string());
                let with_ref = format!("{}\n//# sourceMappingURL={}\n", code, map_name);
                if let Err(e) = fs::write(&out_file, with_ref) {
                    eprintln!("hydra: cannot write {}: {}", out_file.display(), e);
                    errors += 1;
                    continue;
                }
                let _ = fs::write(&map_path, map);
                if verbose {
                    println!(
                        "  \x1b[32mcompiled\x1b[0m {} -> {}",
                        path.display(),
                        out_file.display()
                    );
                }
            }
            Err(e) => {
                eprintln!("{}", e.pretty());
                errors += 1;
            }
        }
    }

    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    if errors > 0 {
        eprintln!(
            "\n\x1b[1;31mbuild failed\x1b[0m: {} error(s) in {:.1}ms",
            errors, ms
        );
        return ExitCode::from(1);
    }
    println!(
        "\x1b[32mOK\x1b[0m: compiled {} file(s) in {:.1}ms",
        files.len(),
        ms
    );
    ExitCode::SUCCESS
}

pub fn watch(args: &[String]) -> ExitCode {
    use std::collections::HashMap;
    use std::thread::sleep;
    use std::time::{Duration, SystemTime};

    println!("\x1b[36m🐉 HydraScript\x1b[0m watching for changes (press Ctrl+C to exit)...");

    let mut mtimes: HashMap<PathBuf, SystemTime> = HashMap::new();

    let files = targets(args);
    for path in &files {
        if let Ok(meta) = fs::metadata(path) {
            if let Ok(m) = meta.modified() {
                mtimes.insert(path.clone(), m);
            }
        }
    }
    let _ = build(args);

    loop {
        sleep(Duration::from_millis(200));
        let current_files = targets(args);
        for path in &current_files {
            let Ok(meta) = fs::metadata(path) else {
                continue;
            };
            let Ok(m) = meta.modified() else { continue };
            let is_changed = match mtimes.get(path) {
                Some(&prev) => m > prev,
                None => true,
            };
            if is_changed {
                mtimes.insert(path.clone(), m);
                let t0 = Instant::now();
                if let Ok(src) = fs::read_to_string(path) {
                    let name = path
                        .file_name()
                        .map_or_else(|| "out.hyx".into(), |n| n.to_string_lossy().to_string());
                    match compile(&src, &name) {
                        Ok((code, map)) => {
                            let (out_file, map_path) = output_paths(path);
                            if let Some(parent) = out_file.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            let map_name = map_path.file_name().map_or_else(
                                || "out.map".into(),
                                |n| n.to_string_lossy().to_string(),
                            );
                            // The map sits beside the output inside watch-out/,
                            // so the bare filename is correct here.
                            let with_ref = format!("{}\n//# sourceMappingURL={}\n", code, map_name);
                            let _ = fs::write(&out_file, with_ref);
                            let _ = fs::write(&map_path, map);
                            let ms = t0.elapsed().as_secs_f64() * 1000.0;
                            println!(
                                "  \x1b[32mrecompiled\x1b[0m {} -> {} ({:.1}ms)",
                                path.display(),
                                out_file.display(),
                                ms
                            );
                        }
                        Err(e) => {
                            eprintln!("{}", e.pretty());
                        }
                    }
                }
            }
        }
    }
}

/// Interactive line-by-line evaluator.
///
/// Each line is compiled and run in a fresh `node` process, so it is
/// single-expression eval: state does not carry from one line to the next.
/// Keeping a persistent child would need a module-scope context and rewriting
/// declarations; until then the banner says what actually happens.
pub fn repl() -> ExitCode {
    use std::io::{self, BufRead, Write};

    println!(
        "\x1b[36m🐉 HydraScript {} REPL\x1b[0m",
        env!("CARGO_PKG_VERSION")
    );
    println!("Evaluates one expression or statement per line in a fresh process;");
    println!("state does not carry between lines. Type 'exit' to quit.\n");

    let stdin = io::stdin();
    let mut handle = stdin.lock();

    loop {
        print!(">>> ");
        let _ = io::stdout().flush();
        let mut line = String::new();
        match handle.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if trimmed == "exit" || trimmed == "quit" || trimmed == "exit()" {
                    break;
                }

                // Statement first: if it compiles as-is, run it directly.
                // Otherwise wrap in print() to auto-display expression results.
                let as_stmt = format!("{}\n", trimmed);
                let to_compile = match compile(&as_stmt, "repl.hys") {
                    Ok(_) => {
                        // Check if it's a pure expression (not assignment/import/def/etc)
                        // by also trying print() — if both work, prefer print() for display
                        let as_expr = format!("print({})\n", trimmed);
                        match compile(&as_expr, "repl.hys") {
                            Ok(_) => {
                                // Both compile. Use print() only if stmt was ExprStmt
                                // (no `=` outside strings, no keywords at start)
                                let is_pure_expr = !trimmed.starts_with("import ")
                                    && !trimmed.starts_with("from ")
                                    && !trimmed.starts_with("def ")
                                    && !trimmed.starts_with("async ")
                                    && !trimmed.starts_with("for ")
                                    && !trimmed.starts_with("while ")
                                    && !trimmed.starts_with("if ")
                                    && !trimmed.starts_with("try")
                                    && !trimmed.starts_with("print(")
                                    && !trimmed.contains(" = ")
                                    && !trimmed.starts_with("export ");
                                if is_pure_expr {
                                    as_expr
                                } else {
                                    as_stmt
                                }
                            }
                            Err(_) => as_stmt,
                        }
                    }
                    Err(_) => {
                        // Not a valid statement — try as expression
                        format!("print({})\n", trimmed)
                    }
                };

                match compile(&to_compile, "repl.hys") {
                    Ok((code, _)) => {
                        let node_res = std::process::Command::new("node")
                            .arg("--input-type=module")
                            .arg("-e")
                            .arg(&code)
                            .output();
                        match node_res {
                            Ok(output) => {
                                if !output.stdout.is_empty() {
                                    print!("{}", String::from_utf8_lossy(&output.stdout));
                                }
                                if !output.stderr.is_empty() {
                                    eprint!("{}", String::from_utf8_lossy(&output.stderr));
                                }
                            }
                            Err(e) => {
                                eprintln!("node execution error: {}", e);
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("{}", e.pretty());
                    }
                }
            }
            Err(_) => break,
        }
    }

    ExitCode::SUCCESS
}

/// Check ONE source text, printing what it finds in either shape.
///
/// Shared by the file loop and the stdin path so `hydra check -` cannot drift
/// from `hydra check file` — the same class of bug that made `hydra routes`
/// print something different from what the build used.
fn check_source_text(src: &str, name: &str, as_json: bool, strict: bool) -> ExitCode {
    let mut errors = 0usize;
    let warnings: Vec<crate::Warning> = match compile(src, name) {
        Ok(_) => match check_source(src) {
            Ok(ws) => ws,
            Err(e) => {
                if as_json {
                    println!("{}", diagnostic_json(&e, name, "error"));
                } else {
                    eprintln!("{}\n{}", name, e.pretty());
                }
                errors += 1;
                Vec::new()
            }
        },
        Err(e) => {
            if as_json {
                println!("{}", diagnostic_json(&e, name, "error"));
            } else {
                eprintln!("{}\n{}", name, e.pretty());
            }
            errors += 1;
            Vec::new()
        }
    };
    if as_json {
        for w in &warnings {
            println!("{}", warning_json(w, name));
        }
    } else {
        for w in &warnings {
            eprintln!("{}", w.render(name));
        }
    }
    if errors > 0 {
        if !as_json {
            eprintln!("\n{errors} error(s) found");
        }
        return ExitCode::from(1);
    }
    if strict && !warnings.is_empty() {
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

/// One diagnostic as JSON.
///
/// Hand-built rather than via a JSON crate: the compiler has no serde
/// dependency and adding one for four fields is not worth a build-time and
/// dependency-surface cost. `escape_json` is a real escaper (quotes, backslash,
/// control characters), so a message containing a quote — an error about a
/// string literal, which is most of them — does not produce invalid JSON.
///
/// `line`/`col` are 1-based, as the compiler reports them. The language server
/// converts to LSP's 0-based positions, in one place.
fn diagnostic_json(e: &crate::CompileError, file: &str, severity: &str) -> String {
    format!(
        "{{\"file\":{},\"line\":{},\"col\":{},\"severity\":{},\"message\":{}}}",
        json_string(file),
        e.line,
        e.col,
        json_string(severity),
        json_string(&e.msg)
    )
}

fn warning_json(w: &crate::Warning, file: &str) -> String {
    format!(
        "{{\"file\":{},\"line\":{},\"col\":{},\"severity\":\"warning\",\"message\":{}}}",
        json_string(file),
        w.line,
        w.col,
        json_string(&w.message)
    )
}

fn read_error_json(file: &str, message: &str) -> String {
    format!(
        "{{\"file\":{},\"line\":0,\"col\":0,\"severity\":\"error\",\"message\":{}}}",
        json_string(file),
        json_string(message)
    )
}

/// A JSON string literal, escapes included.
fn json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    crate::scaffold::write_json_string(s, &mut out);
    out
}

fn check(args: &[String]) -> ExitCode {
    // `--json` — one JSON object per finding, on stdout.
    //
    // For the language server, which must publish the COMPILER's diagnostics and
    // not a second opinion: a server that disagrees with the build teaches a
    // developer to trust neither. Machine-readable output belongs on this
    // command rather than in a parser for the coloured human one.
    let as_json = args.iter().any(|a| a == "--json");
    // `hydra check -` reads the source from stdin, which is what an editor has
    // (an unsaved buffer) and a file path cannot express.
    let from_stdin = args.iter().any(|a| a == "-");
    if from_stdin {
        let mut src = String::new();
        if std::io::Read::read_to_string(&mut std::io::stdin(), &mut src).is_err() {
            eprintln!("hydra: could not read stdin");
            return ExitCode::from(1);
        }
        // `--stdin-name <path>`: the editor has the real filename and wants
        // diagnostics that name IT, not `<stdin>`. A diagnostic pointing at a
        // file that does not exist is not clickable.
        let name = args
            .iter()
            .position(|a| a == "--stdin-name")
            .and_then(|i| args.get(i + 1))
            .map(String::as_str)
            .unwrap_or("<stdin>");
        return check_source_text(&src, name, as_json, false);
    }
    let files = targets(args);
    // `--strict` promotes the semantic warnings to a failure. The default stays
    // advisory: a build with a warning still produces the right bundle, and a
    // style finding should not red someone's CI.
    //
    // The build uses this. A name the compiler cannot bind (`any`, `getattr`,
    // `setattr`, `frozenset`) compiles to a call to something that does not
    // exist, and the runtime gate only notices if the render happens to run that
    // line — put it in an event handler and the crash ships. Since that warning
    // is the only warning the gate cannot be trusted to give, it has to be able
    // to stop a build.
    let strict = args.iter().any(|a| a == "--strict")
        || std::env::var("HYDRA_STRICT").is_ok_and(|v| v != "0");
    // `targets` already drops anything starting with `-`, so `--strict` is not
    // in this list.
    let paths: Vec<&PathBuf> = files.iter().collect();
    let mut errors = 0usize;
    let mut warnings = 0usize;
    for path in &paths {
        let src = match fs::read_to_string(path) {
            Ok(src) => src,
            Err(e) => {
                let msg = format!("cannot read {}: {}", path.display(), e);
                if as_json {
                    println!("{}", read_error_json(&path.to_string_lossy(), &msg));
                } else {
                    eprintln!("hydra: {}", msg);
                }
                errors += 1;
                continue;
            }
        };
        let name = path
            .file_name()
            .map_or_else(|| "out.hyx".into(), |n| n.to_string_lossy().to_string());
        if let Err(e) = compile(&src, &name) {
            // Name the FILE. The compiler is handed one file at a time and its
            // spans are relative to that file, so `line 4, col 1` alone is not
            // actionable: a project with 200 pages printed a caret and no way to
            // find which one it belonged to. `check` already knew the path — it
            // was only used for warnings.
            eprintln!("\x1b[1;31m{}\x1b[0m", path.display());
            eprintln!("{}", e.pretty());
            // `compile` stops at the first error. Report the rest of the file's
            // syntax errors now, so one run fixes all of them instead of one per
            // rebuild — the reason `hydra check` exists rather than "run the
            // build and read the first line".
            let rest = parse_errors(&src);
            let mut seen = 1usize; // the error above is the first
            for extra in &rest {
                // The fail-fast error is the first in source order; skip it if
                // the recovering pass found the same one.
                if extra.line == e.line && extra.col == e.col {
                    continue;
                }
                eprintln!("{}", extra.pretty());
                seen += 1;
            }
            if seen > 1 {
                eprintln!(
                    "\n  {} error(s) in this file; the build reports the first, `hydra check` reports them all.",
                    seen
                );
            }
            errors += 1;
            continue;
        }
        // Semantic findings, on the same command: `hydra check` is the one
        // place a reader expects "is this file sane?" to be answered.
        match check_source(&src) {
            Ok(ws) => {
                for w in &ws {
                    eprintln!("{}", w.render(&path.to_string_lossy()));
                }
                warnings += ws.len();
            }
            Err(e) => {
                eprintln!("\x1b[1;31m{}\x1b[0m", path.display());
                eprintln!("{}", e.pretty());
                errors += 1;
            }
        }
    }
    if errors > 0 {
        eprintln!("\n{} error(s) found", errors);
        return ExitCode::from(1);
    }
    if warnings > 0 {
        if strict {
            eprintln!(
                "\n{} warning(s), and --strict is on: these are names no runtime \
                 provides, so the build would ship a crash",
                warnings
            );
            return ExitCode::from(1);
        }
        // Warnings never change the exit code: a build with warnings still
        // produces the right bundle, and CI should not red on a style finding.
        println!(
            "\x1b[32mclean\x1b[0m: {} file(s) checked, \x1b[33m{} warning(s)\x1b[0m",
            paths.len(),
            warnings
        );
    } else {
        println!("\x1b[32mclean\x1b[0m: {} file(s) checked", paths.len());
    }
    ExitCode::SUCCESS
}

/// `hydra types` — write TypeScript declarations next to the sources.
///
/// This is what makes a `.hyx` module visible to `tsc`. Without it TypeScript
/// reports `TS2307: Cannot find module './Widget.hyx' or its corresponding type
/// declarations`, and the only alternatives are an error or a `declare module
/// '*.hyx'` shim that turns every import into `any` and silently removes type
/// checking exactly where a TS user needs it.
///
/// The file is written as `<source>.d.ts` — that is, `Widget.hyx.d.ts`. That
/// exact name is what TypeScript looks for next to `Widget.hyx`; a sibling
/// `Widget.d.ts` would be ignored. Verified against tsc 5.6.3 with
/// `moduleResolution: bundler` and `node`: it resolves `./Widget.hyx` to
/// `Widget.hyx.d.ts` without `allowArbitraryExtensions`, and a wrong prop is
/// still a TS2322 error.
///
/// A module with no exports produces no file, so a hand-written declaration is
/// never overwritten with an empty one.
/// What a page's `.server.hys` loader returns, as `(prop, ts type)` pairs.
///
/// The page's props ARE the loader's result — the language says so, the runtime
/// does it, and the declaration was the one place that said `any`. This reads the
/// loader's `return {...}` literal with a line-oriented scan, the same way
/// `imported_fn_params` reads a `def` header: there is no cross-file parser, and
/// inventing one for a declaration would be a second grammar to keep in sync.
///
/// A value's type is inferred from its literal, and anything that is not a
/// literal is `any`: `return {"posts": await db.all()}` cannot know what the
/// database hands back, and a guess would be a declaration that lies.
fn loader_props_for(page: &std::path::Path) -> crate::dts::LoaderProps {
    let name = page.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let stem = name.rsplit_once('.').map(|(a, _)| a).unwrap_or(&name);
    let server = page.with_file_name(format!("{stem}.server.hys"));
    let Ok(src) = fs::read_to_string(&server) else {
        return Vec::new();
    };

    // Locate `return {` inside `loader`, then walk to its matching brace.
    let Some(loader_at) = src.find("def loader") else { return Vec::new() };
    let after = &src[loader_at..];
    let Some(ret_at) = after.find("return {") else { return Vec::new() };
    let body_start = loader_at + ret_at + "return ".len();
    let bytes = src.as_bytes();
    let mut depth = 0i32;
    let mut end = None;
    for (i, c) in src[body_start..].char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(body_start + i);
                    break;
                }
            }
            _ => {}
        }
    }
    let _ = bytes;
    let Some(end) = end else { return Vec::new() };
    let literal = &src[body_start..=end];

    // Split the top-level `"key": value` pairs.
    let inner = literal.trim_start_matches('{').trim_end_matches('}');
    let mut out: crate::dts::LoaderProps = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut current = String::new();
    let mut parts: Vec<String> = Vec::new();
    for c in inner.chars() {
        if let Some(q) = quote {
            current.push(c);
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => {
                quote = Some(c);
                current.push(c);
            }
            '{' | '[' | '(' => {
                depth += 1;
                current.push(c);
            }
            '}' | ']' | ')' => {
                depth -= 1;
                current.push(c);
            }
            ',' if depth == 0 => {
                parts.push(std::mem::take(&mut current));
            }
            _ => current.push(c),
        }
    }
    if !current.trim().is_empty() {
        parts.push(current);
    }

    for part in parts {
        let (k, v) = match part.split_once(':') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => continue,
        };
        let key = k.trim_matches(|c| c == '"' || c == '\'').trim();
        if key.is_empty() {
            continue;
        }
        out.push((key.to_string(), infer_ts_type(v)));
    }
    out
}

/// A literal's TypeScript type, or `any` when it is not a literal.
fn infer_ts_type(value: &str) -> String {
    let v = value.trim();
    if v.starts_with('"') || v.starts_with('\'') {
        return "string".to_string();
    }
    if v == "True" || v == "False" || v == "true" || v == "false" {
        return "boolean".to_string();
    }
    if v == "None" || v == "null" {
        return "any".to_string();
    }
    if v.parse::<i64>().is_ok() {
        return "number".to_string();
    }
    if v.parse::<f64>().is_ok() {
        return "number".to_string();
    }
    if v.starts_with('[') {
        // A list of string literals is `string[]`; anything else is `any[]`.
        let inner = v.trim_start_matches('[').trim_end_matches(']');
        let item = inner.split(',').next().unwrap_or("").trim();
        if item.starts_with('"') || item.starts_with('\'') {
            return "string[]".to_string();
        }
        return "any[]".to_string();
    }
    if v.starts_with('{') {
        return "Record<string, any>".to_string();
    }
    "any".to_string()
}

pub fn types_cmd(args: &[String]) -> ExitCode {
    let files = targets(args);
    if files.is_empty() {
        eprintln!("hydra types: no source files found");
        return ExitCode::from(1);
    }
    let mut written = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    for path in &files {
        let Ok(src) = fs::read_to_string(path) else {
            continue;
        };
        let name = path
            .file_name()
            .map_or_else(|| "out.hyx".into(), |n| n.to_string_lossy().to_string());
        // The page's loader, if it has one, supplies the props' types.
        let loader = loader_props_for(path);
        let module = (|| {
            let lines: Vec<String> = src.split('\n').map(|s| s.to_string()).collect();
            let toks = crate::lexer::lex(&src).ok()?;
            crate::parser::Parser::new(toks, lines).module().ok()
        })();
        let dts_result = match module {
            Some(m) => crate::dts::emit_with_loader(&m, &name, &loader),
            None => crate::compile_dts(&src, &name),
        };
        match dts_result {
            Ok(dts) if dts.is_empty() => skipped += 1,
            Ok(dts) => {
                let out = PathBuf::from(format!("{}.d.ts", path.to_string_lossy()));
                match fs::write(&out, dts) {
                    Ok(()) => written += 1,
                    Err(e) => {
                        eprintln!("hydra types: cannot write {}: {}", out.display(), e);
                        failed += 1;
                    }
                }
            }
            Err(e) => {
                eprintln!("{}", e.pretty());
                failed += 1;
            }
        }
    }
    if failed > 0 {
        eprintln!("\n{} file(s) failed to produce declarations", failed);
        return ExitCode::from(1);
    }
    println!(
        "\x1b[32mwrote\x1b[0m {} declaration(s), skipped {} (no exports)",
        written, skipped
    );
    ExitCode::SUCCESS
}

#[cfg(test)]
mod path_tests {
    use super::output_paths;
    use std::path::{Path, PathBuf};

    #[test]
    fn output_paths_stays_inside_watch_out() {
        // The mirror is a readable view of source files, so it may only ever be
        // written under `watch-out/`. Both escapes are checked, because they fail
        // differently: an absolute path REPLACES the base in `Path::join`, and a
        // `..` climbs out of it.
        for input in [
            "src/App.hyx",
            "/tmp/abs/evil.hyx",
            "../../outside/evil.hyx",
            "src/../../escape.hyx",
            "./src/pages/index.hyx",
        ] {
            let (out, map) = output_paths(Path::new(input));
            assert!(
                out.starts_with("watch-out") && map.starts_with("watch-out"),
                "{input} escaped to {out:?}"
            );
            assert!(
                !out.to_string_lossy().contains(".."),
                "{input} kept a parent segment: {out:?}"
            );
        }
    }

    #[test]
    fn check_reports_a_missing_file_as_an_error() {
        let missing = std::env::temp_dir().join("hydra-no-such-file-21be0e3c.hyx");
        let _ = std::fs::remove_file(&missing);
        let code = crate::cli::run(&[
            "check".to_string(),
            missing.to_string_lossy().to_string(),
        ]);
        assert_ne!(code, std::process::ExitCode::SUCCESS);
        let code = crate::cli::run(&[
            "check".to_string(),
            "--json".to_string(),
            missing.to_string_lossy().to_string(),
        ]);
        assert_ne!(code, std::process::ExitCode::SUCCESS);
    }

    #[test]
    fn output_paths_keeps_the_source_name() {
        // A relative source keeps its shape; an absolute one keeps its full path
        // but rooted under `watch-out/`, so two files of the same name from
        // different directories cannot overwrite each other.
        let (out, map) = output_paths(Path::new("src/pages/Post.hyx"));
        assert_eq!(out, PathBuf::from("watch-out/pages/Post.tsx"));
        assert_eq!(map, PathBuf::from("watch-out/pages/Post.tsx.map"));

        let (abs, _) = output_paths(Path::new("/tmp/abs/evil.hyx"));
        assert_eq!(abs, PathBuf::from("watch-out/tmp/abs/evil.tsx"));
    }
}
