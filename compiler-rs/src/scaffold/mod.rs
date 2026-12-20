// [xihanzu-NR]
//! Project scaffolding and diagnostics.
//!
//!   hydra init [dir] [--force]   scaffold a new HydraScript project
//!   hydra doctor                 check the local toolchain & project layout
//!   hydra stats [dir]            summarise a HydraScript codebase
//!
//! The compiler binary ships with zero dependencies, so every JSON payload here
//! is hand-rolled the same way `main.rs` hand-rolls its `{code, map}` output.

use std::fs;

/// Directories never descended into when walking a project tree.
const SKIP_DIRS: &[&str] = &["node_modules", "dist", ".git", "target"];

const INIT_USAGE: &str = "\
hydra init — scaffold a new HydraScript project

USAGE:
  hydra init [dir] [options]

ARGS:
  dir        target directory (default: current directory)

OPTIONS:
  --template=app|blank|blog|dashboard
                          app: routing + example pages (default)
                          blank: one page, no router
                          blog: post list, /blog/[slug], loader + static_params
                          dashboard: table, filters, modal form (client only)
  --styling=tailwind|postcss|plain
                          how src/index.css is processed (also: --css=)
  --layout=pages|single   file-based router, or one page (app only)
  --ssg=true|false        pre-render pages at build time
  --types=true|false      emit TypeScript declarations (.d.ts)
  --yes, -y               take the defaults, ask nothing
  --dry-run               print the files that would be written, write nothing
  --force                 overwrite an existing hydraconfig.json
  -h, --help              show this message

  With no flags and a terminal attached, init asks what to generate.
  Piped or in CI it takes the defaults, so scripts keep working unchanged.

CREATES (every template):
  hydraconfig.json        project config (name, outputDir, port 5173, ssg)
  package.json            react + react-dom, toolchain as devDependencies
  tsconfig.json           ES2022, strict, and the @/ -> ./src/ import alias
  .gitignore              node_modules/, dist/, .hydra/, *.hyx.d.ts, .env
  .env.example            PUBLIC_* is inlined in the client; the rest is server-only
  public/                 static files copied as-is
  tailwind.config.js      mirrors the tailwind key in hydraconfig.json
  index.html              SPA mount point (#root)
  README.md               files, routes and commands
  src/main.hyx            entry; mounts the app
  src/index.css           the three Tailwind directives

then, per template:
  app        src/App.hyx, src/pages/_layout.hyx (nav + footer),
             src/components/ Header, Card, Button, src/lib/stats.hys,
             src/pages/ index.hyx, about.hyx (+ about.server.hys), _404.hyx
  blank      src/App.hyx only
  blog       src/App.hyx (Router only), src/pages/_layout.hyx, index.hyx,
             _404.hyx, blog/[slug].hyx, blog/[slug].server.hys
  dashboard  src/App.hyx: table, filters, modal form

  --template=blog implies --layout=pages; blank and dashboard imply
  --layout=single.
";

const DOCTOR_USAGE: &str = "\
hydra doctor — check the local toolchain and project layout

USAGE:
  hydra doctor

CHECKS:
  compiler version, node, bun (optional), npm,
  hydraconfig.json (walked up from cwd), package.json, source file counts,
  the shipped artifacts (bin/hydra, bin/hydra.node, packages/cli/runner.mjs)
  with size, mtime and content hash

EXIT:
  0  every check passed (warnings are allowed)
  1  at least one check failed
";

const STATS_USAGE: &str = "\
hydra stats — summarise a HydraScript codebase

USAGE:
  hydra stats [dir]

ARGS:
  dir        directory to scan (default: ./src, falling back to .)

REPORTS:
  file counts for .hyx / .hys, total and non-blank lines,
  component and def counts, import lines,
  the 10 largest files by line count
";

mod doctor;
mod init;
mod stats;
mod templates;
mod util;

pub use doctor::doctor;
pub use init::init;
pub use stats::stats;

// tools.rs asserts this template stays parseable.
pub(crate) use templates::PACKAGE_JSON_TEMPLATE;

pub use util::write_json_string;
