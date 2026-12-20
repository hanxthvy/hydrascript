#!/usr/bin/env node
// [xihanzu-NR]
/**
 * `npm create hydrascript@latest my-app`
 *
 * Node does the three things Node is already good at — pick the directory,
 * install with the chosen package manager, `git init`. The scaffold itself is
 * `hydra init`, so there is one set of templates and one set of prompts; this
 * file never grows a second copy of either.
 *
 * npm passes the arguments after `create hydrascript` verbatim, so
 * `npm create hydrascript@latest my-app -- --template=blog` reaches us as
 * `my-app --template=blog`.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const USAGE = `create-hydrascript — scaffold a HydraScript project

USAGE:
  npm create hydrascript@latest [dir] [options]

TEMPLATES:
  --template=app        routing + example pages (default)
  --template=blank      one page, no router
  --template=blog       SSG blog: post index, [slug] page, loader, meta
  --template=dashboard  app shell: table, modal form, client state

OPTIONS:
  --styling=tailwind|postcss|plain   --layout=pages|single
  --ssg=true|false   --types=true|false   --ssr=true|false
  --pm=npm|pnpm|yarn|bun   package manager (default: detected, else npm)
  --install=false          skip the dependency install
  --git=false              skip git init
  --yes                    no prompts, take defaults
  -h, --help               this message
`;

/** Flags `hydra init` understands and takes a value. */
const HYDRA_VALUE_FLAGS = new Set([
  '--template', '--styling', '--css', '--layout', '--ssg', '--types', '--ssr',
]);

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

let dir = null;
const hydraArgs = [];
const ours = {};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const key = a.startsWith('--') ? a.slice(2).split('=')[0] : '';
  if (key === 'pm' || key === 'install' || key === 'git') {
    ours[key] = a.includes('=') ? a.split('=').slice(1).join('=') : true;
    continue;
  }
  if (!a.startsWith('-') && dir === null) {
    dir = a;
    continue;
  }
  // `hydra init` only accepts `--key=value`; join a split pair so
  // `--template blog` reaches it in the form it parses.
  if (HYDRA_VALUE_FLAGS.has(a) && i + 1 < argv.length) {
    hydraArgs.push(`${a}=${argv[++i]}`);
    continue;
  }
  hydraArgs.push(a);
}

if (!dir) {
  if (!process.stdin.isTTY) {
    // A pipe has no one to answer; `npm create hydrascript` with no arguments in
    // CI must still do something predictable rather than hang.
    dir = 'hydra-app';
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    dir = (await rl.question('Project directory (my-app): ')).trim() || 'my-app';
    rl.close();
  }
}

const target = path.resolve(process.cwd(), dir);
if (fs.existsSync(target)) {
  const entries = fs.readdirSync(target).filter((n) => n !== '.git');
  if (entries.length > 0) {
    console.error(`[create] ${dir} is not empty. Pick a new directory, or empty this one first.`);
    process.exit(1);
  }
}
fs.mkdirSync(target, { recursive: true });

/** The `hydra` launcher from the installed package, else the one on PATH. */
function hydraCommand() {
  // `HYDRA_BIN` is what a monorepo points at a debug build; npm never sets it.
  if (process.env.HYDRA_BIN) return [process.execPath, process.env.HYDRA_BIN];
  try {
    return [process.execPath, require.resolve('hydrascript/bin/hydra.js')];
  } catch {
    // `create-hydrascript` depends on `hydrascript`, so this is only the case
    // when run from a source checkout before `npm install`.
    return ['hydra', null];
  }
}

const [bin, launcher] = hydraCommand();
const scaffold = spawnSync(bin, launcher ? [launcher, 'init', ...hydraArgs, target] : ['init', ...hydraArgs, target], {
  stdio: 'inherit',
});
if (scaffold.status !== 0) {
  // `hydra init` checks every collision before writing, so a failure here has
  // not left a half-project for this script to clean up.
  console.error('[create] scaffolding failed; nothing else was run.');
  process.exit(scaffold.status ?? 1);
}

function detectPm() {
  if (typeof ours.pm === 'string') return ours.pm;
  for (const [file, pm] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ]) {
    if (fs.existsSync(path.join(process.cwd(), file))) return pm;
  }
  return 'npm';
}

const pm = detectPm();
if (ours.install !== 'false') {
  console.log(`\n[create] ${pm} install`);
  const r = spawnSync(pm, ['install'], {
    cwd: target,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) {
    console.error(`[create] ${pm} install failed. The project is scaffolded; rerun install inside ${dir}.`);
  }
}

if (ours.git !== 'false') {
  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: target,
    encoding: 'utf8',
  });
  if (inside.status !== 0) {
    const git = (args) => spawnSync('git', args, { cwd: target, stdio: 'ignore' });
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-qm', 'chore: scaffold with create-hydrascript']);
    console.log('[create] git repository initialised');
  }
}

console.log(`
Done. Next:

  cd ${dir}
  ${pm === 'npm' ? 'npm run dev' : `${pm} dev`}

  hydra doctor    check the toolchain
  hydra build     production build
`);
