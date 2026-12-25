//! `hydra init`: the questions, and what each answer produces.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use super::*;
use super::templates::*;
use super::util::*;

pub fn init(args: &[String]) -> ExitCode {
    if has_help(args) {
        print!("{}", INIT_USAGE);
        return ExitCode::SUCCESS;
    }

    let force = args.iter().any(|a| a == "--force");
    let assume_yes = args.iter().any(|a| a == "--yes" || a == "-y");
    let dry_run = args.iter().any(|a| a == "--dry-run");
    let root = positional(args).map_or_else(|| PathBuf::from("."), PathBuf::from);

    if root.exists() && !root.is_dir() {
        eprintln!("hydra: {} exists and is not a directory", root.display());
        return ExitCode::from(1);
    }

    let config_path = root.join("hydraconfig.json");
    if config_path.exists() && !force {
        eprintln!("refusing to overwrite hydraconfig.json (use --force)");
        return ExitCode::from(1);
    }

    // Flags first, so `--template=blank` also changes what gets ASKED, not just
    // what gets written. An unknown `--key=value` is an error rather than being
    // ignored: silently dropping `--style=twind` would scaffold Tailwind and
    // leave the user thinking their typo took effect.
    let mut opts = InitOptions::default();
    for arg in args {
        if let Some(rest) = arg.strip_prefix("--") {
            if rest == "force" || rest == "yes" || rest == "help" || rest == "dry-run" {
                continue;
            }
            let (key, value) = match rest.split_once('=') {
                Some(kv) => kv,
                None => {
                    eprintln!("hydra: --{} needs a value, e.g. --{}=...", rest, rest);
                    return ExitCode::from(2);
                }
            };
            if let Err(accepted) = opts.apply_flag(key, value) {
                if accepted.is_empty() {
                    eprintln!(
                        "hydra: unknown option --{}\n  try: --template= --styling= --layout= --ssg= --types=",
                        key
                    );
                } else {
                    eprintln!("hydra: --{}={:?} is not valid (accepted: {})", key, value, accepted);
                }
                return ExitCode::from(2);
            }
        }
    }

    // A terminal gets the questions; a pipe, CI, or `--yes` gets the defaults.
    // `isatty` is the distinction that matters: CI runners have stdin open, so
    // checking for EOF would hang forever waiting for an answer nobody types.
    let interactive = !assume_yes && std::io::IsTerminal::is_terminal(&std::io::stdin());
    let opts = match collect_options(opts, interactive) {
        Some(o) => o,
        // EOF mid-prompt (Ctrl-D): stop cleanly instead of scaffolding half a
        // project from answers the user never finished giving.
        None => {
            eprintln!("\nhydra: no answer (end of input); nothing was written.");
            return ExitCode::from(2);
        }
    };

    let name = project_name(&root);

    let mut dirs = vec!["src", "public"];
    if opts.layout == Layout::Pages {
        dirs.extend(["src/components", "src/lib", "src/pages"]);
    }
    if opts.template == Template::Blog {
        dirs.push("src/pages/blog");
    }
    let mut canonical_root: Option<PathBuf> = None;
    if !dry_run {
        if let Err(e) = fs::create_dir_all(&root) {
            eprintln!("hydra: cannot create {}: {}", root.display(), e);
            return ExitCode::from(1);
        }
        canonical_root = root.canonicalize().ok();
        if canonical_root.is_none() {
            eprintln!("hydra: cannot resolve {}", root.display());
            return ExitCode::from(1);
        }
        // Component by component: `create_dir_all` follows a symlinked `src` or
        // `public` and would scaffold into whatever it points at.
        for dir in dirs {
            let mut cur = root.clone();
            for part in Path::new(dir).components() {
                cur.push(part);
                match fs::symlink_metadata(&cur) {
                    Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                        eprintln!(
                            "hydra: refusing to scaffold through {} (not a real directory)",
                            cur.display()
                        );
                        return ExitCode::from(1);
                    }
                    Ok(_) => {}
                    Err(_) => {
                        if let Err(e) = fs::create_dir(&cur) {
                            eprintln!("hydra: cannot create {}: {}", cur.display(), e);
                            return ExitCode::from(1);
                        }
                    }
                }
            }
        }
    }

    // Every entry starts with the watermark for its own language: `#` for the
    // Pythonic sources, `<!-- -->` for HTML, `//` for JS.
    let mut files: Vec<(PathBuf, String)> = vec![
        (
            root.join("hydraconfig.json"),
            render_config(&name, &opts),
        ),
        (
            root.join("package.json"),
            render_package_json(&name, &opts),
        ),
        (root.join("tsconfig.json"), TSCONFIG_TEMPLATE.to_string()),
        (root.join(".gitignore"), GITIGNORE_TEMPLATE.to_string()),
        (root.join(".env.example"), ENV_EXAMPLE_TEMPLATE.to_string()),
        (root.join("public").join(".gitkeep"), String::new()),
        (
            root.join("index.html"),
            render_html(INDEX_HTML_TEMPLATE, &name),
        ),
        (root.join("README.md"), render_readme(&name, &opts)),
        (
            root.join("src").join("main.hyx"),
            render(MAIN_HYX_TEMPLATE, &name),
        ),
        (
            root.join("src").join("index.css"),
            render_index_css(&opts),
        ),
    ];

    if opts.styling == Styling::Tailwind {
        files.push((
            root.join("tailwind.config.js"),
            TAILWIND_CONFIG_TEMPLATE.to_string(),
        ));
    }

    if opts.template == Template::Blog {
        files.push((root.join("src").join("App.hyx"), ROUTER_APP_HYX_TEMPLATE.to_string()));
        files.push((
            root.join("src").join("pages").join("_layout.hyx"),
            render(BLOG_LAYOUT_HYX_TEMPLATE, &name),
        ));
        files.push((
            root.join("src").join("pages").join("index.hyx"),
            render(BLOG_INDEX_HYX_TEMPLATE, &name),
        ));
        files.push((
            root.join("src").join("pages").join("blog").join("[slug].hyx"),
            BLOG_SLUG_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("blog").join("[slug].server.hys"),
            BLOG_SERVER_HYS_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("_404.hyx"),
            NOTFOUND_HYX_TEMPLATE.to_string(),
        ));
    } else if opts.layout == Layout::Single {
        // Single page: one component, no router, no pages folder. The styles in
        // this file are written against the chosen pipeline, so a plain-CSS
        // project does not ship class names nothing defines.
        let app = if opts.template == Template::Dashboard {
            DASHBOARD_HYX_TEMPLATE.to_string()
        } else {
            render_single_page_app(&name, &opts)
        };
        files.push((root.join("src").join("App.hyx"), app));
    } else if opts.layout == Layout::Pages {
        // The App template ships the full example: components, helpers, pages,
        // and a loader, because that is what shows the framework's shape.
        files.push((
            root.join("src").join("App.hyx"),
            APP_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("_layout.hyx"),
            LAYOUT_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("components").join("Header.hyx"),
            HEADER_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("components").join("Card.hyx"),
            CARD_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("components").join("Button.hyx"),
            BUTTON_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("lib").join("stats.hys"),
            STATS_HYS_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("index.hyx"),
            render(HOME_HYX_TEMPLATE, &name),
        ));
        files.push((
            root.join("src").join("pages").join("about.hyx"),
            ABOUT_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("_404.hyx"),
            NOTFOUND_HYX_TEMPLATE.to_string(),
        ));
        files.push((
            root.join("src").join("pages").join("about.server.hys"),
            ABOUT_SERVER_HYS_TEMPLATE.to_string(),
        ));
    } else {
        files.push((
            root.join("src").join("App.hyx"),
            render_single_page_app(&name, &opts),
        ));
    }

    // Refuse BEFORE writing anything.
    //
    // Running `init` in an existing or half-set-up project used to overwrite
    // package.json, README.md and src/main.hyx without asking — `--force` existed
    // but was not required. That is an unrecoverable loss from a plausible
    // mistake, so every collision is named and the run stops. The same policy the
    // config file already had.
    let mut collisions: Vec<PathBuf> = Vec::new();
    for (path, _) in &files {
        if fs::symlink_metadata(path).is_ok() {
            collisions.push(path.clone());
        }
    }
    if !collisions.is_empty() && !force {
        eprintln!(
            "hydra: {} file(s) already exist; refusing to overwrite them (use --force)",
            collisions.len()
        );
        for path in &collisions {
            eprintln!("  exists {}", path.display());
        }
        return ExitCode::from(1);
    }

    if dry_run {
        println!("Dry run — would scaffold {:?} (nothing written):", name);
        for (path, _) in &files {
            println!("  create {}", path.display());
        }
        return ExitCode::SUCCESS;
    }

    let mut written: Vec<PathBuf> = Vec::with_capacity(files.len());
    for (path, content) in files {
        // `fs::write` FOLLOWS a symlink and truncates whatever it points at, so a
        // `package.json -> ../victim.txt` link in the target directory made `init`
        // destroy an unrelated file outside the project. A symlink is never a file
        // this command may write, with or without --force.
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                eprintln!(
                    "hydra: refusing to write through the symlink {} (it points outside the file this command owns)",
                    path.display()
                );
                return ExitCode::from(1);
            }
        }
        // Parent must resolve inside the target root: a symlinked directory
        // component (even one created between the check above and now) cannot
        // redirect this write outside the scaffolded project.
        if let (Some(root_canon), Some(parent)) = (&canonical_root, path.parent()) {
            match parent.canonicalize() {
                Ok(p) if p.starts_with(root_canon) => {}
                _ => {
                    eprintln!(
                        "hydra: refusing to write {} outside {}",
                        path.display(),
                        root.display()
                    );
                    return ExitCode::from(1);
                }
            }
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).truncate(true);
        // `create_new` under no --force closes the window between the collision
        // check above and this write: two runs racing cannot both create the file.
        if force {
            options.create(true);
        } else {
            options.create_new(true);
        }
        match options.open(&path) {
            Ok(mut file) => {
                if let Err(e) = file.write_all(content.as_bytes()) {
                    eprintln!("hydra: cannot write {}: {}", path.display(), e);
                    return ExitCode::from(1);
                }
            }
            Err(e) => {
                eprintln!("hydra: cannot write {}: {}", path.display(), e);
                return ExitCode::from(1);
            }
        }
        written.push(path);
    }

    let pm = detect_package_manager(&root);
    println!("Created {}", name);
    print_tree(&root, &written);
    println!();
    println!("Next:");
    println!("  cd {}", root.display());
    println!("  {} install", pm);
    println!("  {} run dev        # http://localhost:5173", pm);
    println!("  hydra doctor       # toolchain check");
    println!("  hydra build        # production build");

    ExitCode::SUCCESS
}

/// Package manager for the next-steps block: a lockfile next to the target wins,
/// else the parent, else npm. Same order as `tools::detect_manager` (bun first).
fn detect_package_manager(root: &Path) -> &'static str {
    let abs = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let dirs: Vec<&Path> = std::iter::once(abs.as_path())
        .chain(abs.parent())
        .collect();
    for dir in dirs {
        if dir.join("bun.lockb").is_file() || dir.join("bun.lock").is_file() {
            return "bun";
        }
        if dir.join("pnpm-lock.yaml").is_file() {
            return "pnpm";
        }
        if dir.join("yarn.lock").is_file() {
            return "yarn";
        }
    }
    "npm"
}

/// Print the created files as a tree, relative to the target. Directories are
/// derived from the file paths so the tree cannot disagree with what was
/// written.
fn print_tree(root: &Path, written: &[PathBuf]) {
    #[derive(Default)]
    struct Node {
        dirs: std::collections::BTreeMap<String, Node>,
        files: Vec<String>,
    }
    let mut tree = Node::default();
    for path in written {
        let rel = path.strip_prefix(root).unwrap_or(path);
        let parts: Vec<String> = rel
            .components()
            .filter_map(|c| c.as_os_str().to_str().map(|s| s.to_string()))
            .collect();
        let Some((name, parents)) = parts.split_last() else {
            continue;
        };
        let mut node = &mut tree;
        for part in parents {
            node = node.dirs.entry(part.clone()).or_default();
        }
        let files = &mut node.files;
        match files.binary_search(name) {
            Ok(_) => {}
            Err(at) => files.insert(at, name.clone()),
        }
    }

    fn print(node: &Node, prefix: &str) {
        // Directories first, sorted, then files sorted: the order a person
        // scans in, and deterministic.
        let entries: Vec<(Option<&str>, &Node)> = node
            .dirs
            .iter()
            .map(|(name, child)| (Some(name.as_str()), child))
            .collect();
        let total = entries.len() + node.files.len();
        let mut i = 0;
        for (name, child) in entries {
            i += 1;
            let last = i == total;
            println!("{}{}{}/", prefix, if last { "└─ " } else { "├─ " }, name.unwrap());
            print(child, &format!("{}{}", prefix, if last { "   " } else { "│  " }));
        }
        for file in &node.files {
            i += 1;
            let last = i == total;
            println!("{}{}{}", prefix, if last { "└─ " } else { "├─ " }, file);
        }
    }
    print(&tree, "");
}

// ---------------------------------------------------------------------------
// `hydra doctor`
// ---------------------------------------------------------------------------

/// Walk up from `start` looking for `filename`. Returns the absolute-ish path.
pub(super) fn find_up(start: &Path, filename: &str) -> Option<PathBuf> {
    let mut current = start.to_path_buf();
    loop {
        let candidate = current.join(filename);
        if candidate.is_file() {
            return Some(candidate);
        }
        if !current.pop() {
            return None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let root = std::env::temp_dir().join(format!(
                "hydra-init-{}-{}-{}",
                tag,
                std::process::id(),
                nanos
            ));
            fs::create_dir_all(&root).expect("create temp tree");
            TempTree { root }
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_scaffold_through_a_symlinked_subdirectory() {
        let tree = TempTree::new("symlink");
        let outside = tree.root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let target = tree.root.join("app");
        fs::create_dir_all(&target).unwrap();
        // `src` is a symlink: writing src/main.hyx would land in `outside`.
        std::os::unix::fs::symlink(&outside, target.join("src")).unwrap();

        let arg = target.to_string_lossy().to_string();
        assert_eq!(init(&[arg, "--force".to_string()]), ExitCode::from(1));
        assert!(
            !outside.join("main.hyx").exists(),
            "nothing may be written through the symlink"
        );
        assert!(!target.join("package.json").exists(), "refusal comes before any write");
    }

    #[test]
    fn creates_a_real_directory_tree() {
        let tree = TempTree::new("plain");
        let target = tree.root.join("app");
        let arg = target.to_string_lossy().to_string();
        assert_eq!(
            init(&[arg, "--yes".to_string(), "--template=blog".to_string()]),
            ExitCode::SUCCESS
        );
        assert!(target.join("src/pages/blog").is_dir());
        assert!(target.join("package.json").is_file());
    }
}
