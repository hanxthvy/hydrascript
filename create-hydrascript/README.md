# create-hydrascript

```bash
npm create hydrascript@latest my-app
npm create hydrascript@latest my-app -- --template=blog --pm=pnpm
```

Scaffolds with `hydra init` (one set of templates, no second copy), installs
dependencies with the package manager you name or the lockfile it detects, and
runs `git init` unless `--git=false`.

Templates: `app`, `blank`, `blog`, `docs`, `dashboard`. All `hydra init` flags are
forwarded. `--help` lists them.

Needs Node 18+ and, for the install step, the package manager you chose.
