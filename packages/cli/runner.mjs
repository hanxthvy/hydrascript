// [xihanzu-NR]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { migrationsFor, describeMigrations } from './migrations.mjs';
import { runRouteTests } from './route-tests.mjs';
import { checkArchitecture, extractI18n, findDeadComponents, checkLinks, routeTypes } from './static-checks.mjs';
import net from 'node:net';
import zlib from 'node:zlib';

const selfRequire = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

import { writeActionBundle, bundleActions, loadActions, readBody, requestFor } from './actions.mjs';
import { httpIntent, sendHttpIntent, sendError, errorBody, detailAllowed, corsHeaders } from './http.mjs';
import { loadProjectEnv, publicEnvValues, clientEnvViolations, describeClientEnvViolation } from './env.mjs';
import {
  API_BUNDLE,
  MIDDLEWARE_FILE,
  scanApiRoutes,
  writeApiBundle,
  bundleApi,
  readApiBundle,
  readBuildRecord,
  missingMethodExports,
  middlewarePath,
  handleApiRequest,
  handlePageMiddleware,
  hooksFor,
  reportError,
  isPageRequest,
  decodePath,
  droppedForStatic,
} from './api-routes.mjs';
import { attachSocketServer, injectHmrClient } from './hmr.mjs';
import { CompileCache, CompilePool, cacheDirFor, shouldPool, sourceFilesUnder } from './compile-cache.mjs';
import { compilerDir, compilerPaths, findCompilerPath } from './compiler-paths.mjs';
import { handleDataRequest, createRenderer, SERVER_BUNDLE, dataTag, injectData } from './ssr.mjs';
import { newHeaderBag, flushHeaderBag } from './headers-out.mjs';
import {
  findTestFiles,
  testRoot,
  readSnapshots,
  writeSnapshots,
  bundleTest,
  parseTestOutput,
  runBundle,
} from './testing.mjs';

import {
  scanRoutes,
  writeRoutesModule,
  writeSsgEntry,
  routesEsbuildPlugin,
  routeTable,
  routesJson,
  matchRoute,
} from './router.mjs';
import { applyMeta, validateRichMeta } from './meta.mjs';
import { readConfigFile, formatConfigErrors, parseByteSize } from './config.mjs';

/**
 * The entrypoint filenames, in priority order. ONE list: the runner resolves
 * against it, the error message names every one of them, and a test in
 * `entrypoint.test.mjs` checks `hydra init` produces a project the runner
 * accepts, so the scaffold cannot drift away from this.
 */
export const ENTRY_CANDIDATES = [
  'src/main.hyx',
  'src/main.hsx',
  'src/index.hyx',
  'src/index.hsx',
];

function resolvePkg(name, cwd) {
  // HERE is the installed package, `../..` the repo root. The author's absolute
  // checkout path used to sit in this list as a third fallback, which meant a
  // dependency could resolve from a directory that has nothing to do with the
  // project being built — and it made every install on another machine depend on
  // a path that does not exist there.
  const bases = [
    HERE,
    path.join(HERE, '../..'),
    cwd,
  ];
  for (const base of bases) {
    try {
      const req = createRequire(path.join(base, 'package.json'));
      return req.resolve(name);
    } catch {}
  }
  try {
    return selfRequire.resolve(name);
  } catch {
    throw new Error(`Cannot resolve package '${name}'`);
  }
}

// One cache per resolved path. `hydra dev` rebuilds on every save, and these
// four packages are ~400-500 ms of the first build; re-importing them on each
// rebuild was pure repetition. Resolving is still done per call so a project
// whose node_modules changed is picked up.
const bundlerDepsCache = new Map();

// `hydra dev` keeps one esbuild context alive and calls rebuild() on each save.
// A fresh `esbuild.build` re-parses the entire module graph every time; a
// context keeps the graph and re-resolves only what changed. Cleared when a
// build throws, so a broken option cannot wedge the dev loop forever.
let devEsbuildContext = null;
// The `define` map that context was created with. A context freezes it, and
// `PUBLIC_*` values live in it, so a `.env` edit means the context is stale and
// must be rebuilt rather than reused.
let devEsbuildDefineKey = null;


/**
 * esbuild is required; everything else is the project's choice.
 *
 * esbuild is the bundler — there is no build without it, so a missing copy is a
 * real error. PostCSS, Tailwind and Autoprefixer are a CSS PIPELINE, and which
 * pipeline a project wants is not the framework's decision:
 *
 *   - no `src/index.css`                     -> plain CSS esbuild already handled
 *   - `postcss.config.*` present             -> that config decides, whatever it
 *                                               names (Tailwind, autoprefixer,
 *                                               sass, nesting, nothing)
 *   - `styling: ["unicorn", ...]` in config  -> those plugins, and only those
 *   - `tailwind` key, or a tailwind.config   -> Tailwind + autoprefixer only
 *   - none of the above, but index.css exists -> plain PostCSS: vendor prefixes
 *                                               via autoprefixer if installed,
 *                                               otherwise passthrough
 *
 * Missing optional packages are `null`, not a crash. A project using plain CSS
 * must not be forced to install Tailwind to get a build.
 */
async function loadBundlerDeps(cwd) {
  const esbuildPath = resolvePkg('esbuild', cwd);

  /**
   * A CSS dependency belongs to the PROJECT, so it is resolved from there only.
   *
   * `resolvePkg` deliberately falls back to the framework's own node_modules —
   * right for esbuild, which the framework ships, and wrong for these three: a
   * project that never installed Tailwind would silently get the framework's
   * copy, which is exactly the "the framework chose your CSS system" problem in
   * a different disguise. Resolving from `cwd` alone means "you asked for it and
   * installed it", or nothing.
   */
  const optional = (name) => {
    try {
      return createRequire(path.join(cwd, 'package.json')).resolve(name);
    } catch {
      return null;
    }
  };
  const postcssPath = optional('postcss');
  const twPath = optional('tailwindcss');
  const apPath = optional('autoprefixer');

  const key = [esbuildPath, postcssPath, twPath, apPath].join('\u0000');
  const cached = bundlerDepsCache.get(key);
  if (cached) return cached;

  // Independent dynamic imports, started together. Awaiting them one at a time
  // serialised module resolution and cost ~300 ms it did not have to.
  const load = async (p) => {
    if (!p) return null;
    const m = await import(p);
    return m.default || m;
  };
  const [esbuild, postcss, twMod, apMod] = await Promise.all([
    load(esbuildPath),
    load(postcssPath),
    load(twPath),
    load(apPath),
  ]);

  const deps = {
    esbuild,
    postcss,
    // `tailwindcss` v3 exports the plugin factory directly, with a BOOLEAN
    // `.postcss` marker on it (true = "this is a PostCSS plugin"). v4 moved the
    // factory to `.postcss`, which is a FUNCTION there. Taking `.postcss`
    // blindly hands back `true` on v3 and the build dies with
    // "deps.tailwindcss is not a function". So: prefer a callable `.postcss`,
    // else the module itself if it is callable.
    tailwindcss: twMod
      ? typeof twMod.postcss === 'function'
        ? twMod.postcss
        : typeof twMod === 'function'
          ? twMod
          : null
      : null,
    autoprefixer: apMod,
    paths: { postcss: postcssPath, tailwind: twPath, autoprefixer: apPath },
  };
  bundlerDepsCache.set(key, deps);
  return deps;
}

function findNativeAddon() {
  for (const c of compilerPaths().addons) {
    if (fs.existsSync(c)) {
      try {
        return selfRequire(c);
      } catch {}
    }
  }
  return null;
}

/**
 * The CLI binary, when it is present beside the package.
 *
 * Mirrors `cliFallbackCompile`'s lookup on purpose: one place decides where the
 * compiler lives, so the build-time semantic check and the compile fallback
 * cannot end up using different binaries.
 */
function findCliBinary() {
  return findCompilerPath('cli');
}

/**
 * What the cache key must include to be honest.
 *
 * The disk cache's docstring promises "a compiler change is a miss by
 * construction", but the key carried the package VERSION — which does not move
 * when the Rust source is rebuilt at the same version. Rebuilding the compiler
 * and running `hydra build` then served the previous compiler's output for every
 * cached file, which is the one failure a compile cache must never have.
 *
 * Hashing the two binaries costs one read of ~2 MB once per process and makes
 * the promise true: a different compiler is a different key.
 */
let compilerIdentity = null;
/** Short content hash, for a filename that has to change when the bytes do. */
function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 8).toUpperCase();
}
function compilerIdentityKey() {
  if (compilerIdentity !== null) return compilerIdentity;
  try {
    const h = createHash('sha256');
    const dir = compilerDir();
    for (const f of ['hydra', 'hydra.node']) {
      const p = path.join(dir, f);
      h.update(fs.existsSync(p) ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : 'missing');
      h.update('\0');
    }
    compilerIdentity = h.digest('hex').slice(0, 16);
  } catch {
    compilerIdentity = 'unknown';
  }
  return compilerIdentity;
}

function cliFallbackCompile(file, source) {
  for (const bin of compilerPaths().clis) {
    if (fs.existsSync(bin)) {
      try {
        const out = execFileSync(bin, ['--json', '--stdin', file], {
          input: source,
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        });
        return JSON.parse(out);
      } catch (e) {
        const msg = (e.stderr || e.message || '').toString().trim();
        return { error: msg || `hydra: compile failed for ${file}` };
      }
    }
  }
  return { error: 'Hydra compiler (native or CLI) not found' };
}

/**
 * Turn `__import__("./X.hyx")` into a literal `import("./X.hyx")`.
 *
 * The compiler has no `import()` expression — a dynamic import is a syntax
 * error in a `.hyx` source — but `__import__` is an ordinary call it passes
 * through verbatim, and it is Python's own spelling for exactly this operation.
 * Bundlers, however, only split on the *syntax*: a call to a helper that
 * eventually calls `import()` is opaque to esbuild, which is why routing this
 * through the runtime's `require` shim produced a single bundle with the page
 * inlined rather than a chunk. Rewriting the call itself is what makes
 * React.lazy and route-based splitting emit real files.
 *
 * Only string-literal specifiers are rewritten, because those are the only ones
 * a bundler can act on — `__import__(some_variable)` cannot be split by any
 * tool and is left alone. The scan is textual, so a specifier written inside a
 * string literal or a comment would be rewritten too; that is a known limit of
 * doing this before the parser rather than in it.
 */
/**
 * Ubah `__import__("x")` menjadi `import("x")`, tanpa menyentuh teks yang bukan
 * kode.
 *
 * Versi sebelumnya memakai satu regex atas seluruh berkas. Regex itu tidak tahu
 * apa itu string, template literal, atau komentar, jadi semuanya bisa berubah:
 *
 *     const contoh = "__import__('./Page.hyx')";   // string, bukan pemanggilan
 *     // __import__("./Page.hyx") di dalam komentar
 *
 * Mengubah string literal tidak membuat build gagal -- hasilnya tetap sah, dan
 * semantiknya diam-diam berbeda. Itu jenis bug yang baru ketahuan di produksi.
 *
 * Pemindai di bawah berjalan sekali dari kiri ke kanan sambil melacak keadaan
 * leksikal. Ia tidak perlu parser penuh; yang dibutuhkan hanya tahu kapan kita
 * berada di dalam string, template, atau komentar -- dan di situlah
 * `__import__` boleh diganti, di luar itu tidak.
 */
function rewriteDynamicImports(code) {
  const out = [];
  let i = 0;
  const n = code.length;
  // Kedalaman `${ ... }` pada template literal. Template bersarang butuh ini:
  // di dalam `${}` kita kembali ke keadaan kode biasa.
  const templateStack = [];

  const push = (str) => out.push(str);

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];

    // Komentar baris
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      push(code.slice(i, stop));
      i = stop;
      continue;
    }

    // Komentar blok
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      push(code.slice(i, stop));
      i = stop;
      continue;
    }

    // String '...' dan "..."
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      push(code.slice(i, j));
      i = j;
      continue;
    }

    // Template literal
    if (ch === '`') {
      // Buka template: salin sampai `${` atau penutup.
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === '`') {
          j += 1;
          break;
        }
        if (code[j] === '$' && code[j + 1] === '{') {
          j += 2;
          templateStack.push(1);
          break;
        }
        j += 1;
      }
      push(code.slice(i, j));
      i = j;
      continue;
    }

    // Penutup `${ ... }`
    if (ch === '}' && templateStack.length && templateStack[templateStack.length - 1] === 1) {
      templateStack.pop();
      push('}');
      i += 1;
      continue;
    }

    // Di luar semua itu: cek `__import__(`.
    if (code.startsWith('__import__', i)) {
      const before = i === 0 ? '' : code[i - 1];
      // Bukan bagian dari nama lain: `foo.__import__` atau `my__import__`.
      const boundary = before === '' || !/[\w$.]/.test(before);
      if (boundary) {
        let j = i + '__import__'.length;
        while (j < n && /\s/.test(code[j])) j += 1;
        if (code[j] === '(') {
          let k = j + 1;
          while (k < n && /\s/.test(code[k])) k += 1;
          const quote = code[k];
          if (quote === "'" || quote === '"') {
            // Cari penutup string argumennya.
            let m = k + 1;
            let specOk = true;
            while (m < n && code[m] !== quote) {
              if (code[m] === '\\' || code[m] === '\n') {
                specOk = false;
                break;
              }
              m += 1;
            }
            if (specOk && code[m] === quote) {
              let t = m + 1;
              while (t < n && /\s/.test(code[t])) t += 1;
              if (code[t] === ')') {
                // Hanya bentuk persis `__import__("x")`. Argumen lain (variabel,
                // ekspresi) dibiarkan supaya perilakunya tidak berubah diam-diam.
                const spec = code.slice(k + 1, m);
                push(`import(${quote}${spec}${quote})`);
                i = t + 1;
                continue;
              }
            }
          }
        }
      }
    }

    push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Resolve the runtime specifiers exactly, before anything else can.
 *
 * A plugin rather than an `alias` entry because esbuild's alias matches a PREFIX
 * per path segment: an alias for `hydra` answers `hydra/server` too, rewriting it
 * to `<hydra.ts>/server`. That produced
 * `Could not resolve "/…/runtime/hydra.ts/server"`, a confusing way to say "you
 * are not allowed to import that from here".
 *
 * `allow` names what THIS pass may resolve. A `hydra/*` that is not listed is
 * left alone on purpose, so the bundler reports it and the caller explains the
 * refusal in the project's own terms.
 */
/**
 * The table used when a project has no pages directory at all.
 *
 * Not a special case at the call sites: `hydra:routes` always resolving means
 * the runtime can import it statically, and a static import is what makes the
 * route table available on the client's FIRST render — the requirement for
 * hydration to agree with pre-rendered HTML.
 */
const EMPTY_ROUTES = {
  root: null,
  routes: [],
  layouts: {},
  notFound: [],
  errors: [],
  errors_diagnostics: [],
  serverFiles: [],
};

function runtimeSpecifierPlugin(allow) {
  return {
    name: 'hydra-runtime-specifiers',
    setup(build) {
      build.onResolve({ filter: /^hydra(\/[a-z]+)?$/ }, (args) => {
        const hit = allow[args.path];
        if (!hit) return null; // deliberately unresolved; the caller explains it
        return { path: hit };
      });
    },
  };
}

function reactDevSingletonPlugin(cwd) {
  return {
    name: 'hydra-dev-react-singleton',
    setup(build) {
      build.onLoad({ filter: /node_modules[\/\\](react|react-dom)[\/\\].*\.js$/ }, async (args) => {
        let contents = await fs.promises.readFile(args.path, 'utf8');
        const isClient = args.path.endsWith('client.js') && args.path.includes('react-dom');
        if (isClient) {
          contents = contents.replace(
            /exports\.createRoot\s*=\s*function\s*\(([^)]*)\)\s*\{/,
            'exports.createRoot = function($1) { var _c = arguments[0]; if (_c && _c.__hydra_root__) return _c.__hydra_root__; ',
          );
          contents = contents.replace(
            /return m\.createRoot\(([^)]*)\);/,
            'var _r = m.createRoot($1); if (arguments[0]) arguments[0].__hydra_root__ = _r; return _r;',
          );
          contents = contents.replace(
            /exports\.hydrateRoot\s*=\s*function\s*\(([^)]*)\)\s*\{/,
            'exports.hydrateRoot = function($1) { var _c = arguments[0]; if (_c && _c.__hydra_root__) { _c.__hydra_root__.render(arguments[1]); return _c.__hydra_root__; } ',
          );
          contents = contents.replace(
            /return m\.hydrateRoot\(([^)]*)\);/,
            'var _r = m.hydrateRoot($1); if (arguments[0]) arguments[0].__hydra_root__ = _r; return _r;',
          );
        }

        const key = '__hydra_singleton_' + shortHash(args.path) + '__';
        const wrapped = `
var g = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this;
if (g && g["${key}"]) {
  module.exports = g["${key}"];
} else {
  ${contents}
  if (g) {
    g["${key}"] = module.exports;
  }
}
`;
        return { contents: wrapped, loader: 'js' };
      });
    },
  };
}

function createHydraEsbuildPlugin(options = {}) {
  const native = findNativeAddon();
  // Two layers, on purpose.
  //
  // This `Map` is keyed by path AND source: esbuild re-runs `onLoad` for a file
  // that changed during a rebuild, and a path-only cache would hand back the
  // previous compile for the new text.
  //
  // It only helps WITHIN one build, which is why `options.cache` (the on-disk
  // `CompileCache`) sits behind it: the next `hydra build` of an untouched
  // project reuses every module instead of recompiling all of them. The disk key
  // includes the compiler version, so a compiler change is a miss by
  // construction rather than a stale hit.
  const cache = new Map();
  const disk = options.cache || null;

  function compile(file, source) {
    const hit = cache.get(file);
    if (hit !== undefined && hit.source === source) return hit.res;

    if (disk) {
      const key = disk.keyFor(file, source);
      const found = disk.get(key);
      if (found) {
        cache.set(file, { source, res: found });
        return found;
      }
      const res = native ? native.compile(source, file) : cliFallbackCompile(file, source);
      // Only successes are stored: caching an error would make a build fail
      // forever on a file the developer has since fixed in the same second.
      if (!res.error) disk.set(key, res);
      cache.set(file, { source, res });
      return res;
    }

    const res = native ? native.compile(source, file) : cliFallbackCompile(file, source);
    cache.set(file, { source, res });
    return res;
  }

  const plugin = {
    name: 'hydra-compiler-plugin',
    setup(build) {
      // The COMPILED output is what gets checked, not the source: a comment or
      // a doc string that mentions `process.env.API_KEY` is not a read of one,
      // and failing on it would make the check something authors route around.
      //
      // The hook lives here rather than in a second `onLoad` because esbuild
      // runs only the FIRST plugin's `onLoad` for a path, so a separate guard
      // plugin would either shadow the compiler or have to compile again.
      //
      // `errors` is returned TOGETHER WITH the contents, never instead of them.
      // An `onLoad` that returns only errors leaves the module with no exports,
      // and esbuild then adds a second, misleading warning ("will always be
      // undefined because the file has no exports") on top of the real one.
      const guard = (file, res, source, loader) => {
        if (!options.onCompiled || res.error) return null;
        const problems = options.onCompiled(file, res.code);
        if (!problems || problems.length === 0) return null;
        const at = sourceLocation(source, problems[0].name);
        return {
          contents: rewriteDynamicImports(res.code),
          loader,
          resolveDir: path.dirname(file),
          errors: problems.map((p) => ({
            text: p.text,
            location: at ? { file, line: at.line, column: at.column, lineText: at.lineText } : { file },
          })),
        };
      };

      build.onLoad({ filter: /\.(hyx|hsx)$/ }, async (args) => {
        const source = await fs.promises.readFile(args.path, 'utf8');
        const res = compile(args.path, source);
        if (res.error) {
          return { errors: [{ text: res.error }] };
        }
        const blocked = guard(args.path, res, source, 'tsx');
        if (blocked) return blocked;
        return { contents: rewriteDynamicImports(res.code), loader: 'tsx', resolveDir: path.dirname(args.path) };
      });

      build.onLoad({ filter: /\.(hys|hs)$/ }, async (args) => {
        const source = await fs.promises.readFile(args.path, 'utf8');
        const res = compile(args.path, source);
        if (res.error) {
          return { errors: [{ text: res.error }] };
        }
        const blocked = guard(args.path, res, source, 'js');
        if (blocked) return blocked;
        return { contents: rewriteDynamicImports(res.code), loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  };
  // A NON-ENUMERABLE extra, so esbuild's plugin validation (which rejects
  // unknown keys) does not see it, while a build-time check can still ask
  // "what does this file emit?" without executing the module.
  Object.defineProperty(plugin, 'compile', { value: compile, enumerable: false });
  return plugin;
}

export function copyDirRecursive(src, dest, opts = {}) {
  if (!fs.existsSync(src)) return;
  const skip = opts.skip || new Set();
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    if (skip.has(srcPath)) continue;
    const destPath = path.join(dest, entry.name);
    // A symlink is NOT copied. `copyFileSync` follows it, so `public/leak ->
    // ../.env` became a clean-named regular file in dist/ and the dotfile
    // guard never saw a dot. Skipping is loud; following is a leak.
    if (entry.isSymbolicLink()) {
      console.warn(`[hydra] public/${entry.name} is a symlink; not copied (a link can point outside public/)`);
      continue;
    }
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, opts);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * The file that DEFINES the app component, as a project-relative path.
 *
 * Not the entrypoint: `src/main.hyx` mounts a component, it does not export one,
 * and a pre-render that renders the bootstrap renders nothing. `src/App.hyx` is
 * where every scaffold and every example puts the root component, and the entry
 * that found `main.hyx` is the fallback for a project that put it elsewhere.
 */
function appComponentPath(cwd, entryPoint) {
  const candidates = [
    'src/App.hyx',
    'src/App.hsx',
    'src/App.tsx',
    'src/App.jsx',
    'src/App.js',
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(cwd, c))) return c;
  }
  return path.relative(cwd, entryPoint).split(path.sep).join('/');
}

/**
 *
 * Read from the source rather than from the built bundle, because the decision
 * is needed BEFORE the bundle exists and because the answer is about intent, not
 * about what a minifier kept. A project that never mentions `Router` is not
 * using file-based routing, whatever is in its `src/pages`.
 *
 * Deliberately a text scan: a real answer would need the module graph, and the
 * cost of being wrong is asymmetric — a false negative pre-renders a single page
 * (the old, correct-for-that-project behaviour), while a false positive is the
 * hydration bug this prevents.
 */
/**
 * Turn a client-build failure into a sentence about the project.
 *
 * The one case worth rewriting is `hydra/server` reaching the client bundle.
 * esbuild reports it as `Could not resolve "node:fs"` inside a file the author
 * never wrote, which names the symptom and not the cause. The cause is always
 * one of two things, and both have a different fix, so both are named.
 */
/**
 * Drop `process` "never bound" warnings that are only environment reads.
 *
 * `process.env.NAME` is now the documented way for a client to read a
 * `PUBLIC_` variable and for a server file to read any variable, but the
 * semantic checker has no concept of environment access — it sees a bare name
 * and reports it as unbound, which is fatal under `--strict`. Left alone, that
 * makes `.env` unusable and teaches authors to set `HYDRA_NO_CHECK=1`, which
 * turns off every OTHER check as well.
 *
 * The filter is per-WARNING and reads the source at the reported position, so a
 * genuine `process.exit()` in a component keeps its warning: there is no
 * `process` object in a browser, and that line is a real crash waiting.
 */
function withoutEnvOnlyProcessWarnings(text, cwd = process.cwd()) {
  if (!text) return '';
  const kept = [];
  for (const line of text.split('\n')) {
    const m = /^(.+?):(\d+):(\d+): warning: `process` is used but never bound/.exec(line);
    if (m) {
      const file = path.isAbsolute(m[1]) ? m[1] : path.resolve(cwd, m[1]);
      let src = null;
      try {
        src = fs.readFileSync(file, 'utf8');
      } catch {
        src = null;
      }
      // Per FILE, not per reported line: the checker anchors a `.hyx` warning
      // at the enclosing `component`, so the reported position is often not
      // where `process` appears. What matters is whether EVERY use in this file
      // is an environment read — one bare `process.exit()` and the warning is
      // real, because there is no `process` object in a browser.
      if (src !== null) {
        const uses = [...src.matchAll(/\bprocess\b/g)];
        const allEnv = uses.length > 0 && uses.every((u) =>
          /^\s*(\.\s*env\b|\[\s*["']env["']\s*\])/.test(src.slice(u.index + 7)),
        );
        if (allEnv) continue;
      }
    }
    kept.push(line);
  }
  const out = kept.join('\n').trim();
  // A summary line that now describes zero findings is not a failure. The
  // first line of the block IS a summary ("2 warning(s), and --strict is on"),
  // so it has to go when the per-file lines above it were all filtered out.
  if (/^\d+ warning\(s\)/.test(out) || /^0 warning/.test(out)) {
    return out.split('\n').slice(1).join('\n').trim();
  }
  return out;
}

/**
 * The line a violation's variable is read on, in the SOURCE file.
 *
 * esbuild reports an error location against what `onLoad` returned, which is
 * compiled output — a `.hyx` that runs through the emitter is not the file the
 * author opens, so "line 12" would point at the wrong line. The source is
 * searched for the name instead. Not found (a computed access, or a name that
 * only exists after rewriting) means no location is reported at all, which is
 * still a build failure and still names the file and the variable.
 */
function sourceLocation(source, name) {
  if (!name) return null;
  const lines = String(source || '').split('\n');
  const hit = (text) =>
    text.includes(`process.env.${name}`) ||
    text.includes(`process.env["${name}"]`) ||
    text.includes(`import.meta.env.${name}`);
  // A line that mentions the name AND an env access first: the comment above a
  // read is not the read, and pointing at it makes the author look one line off.
  for (let i = 0; i < lines.length; i++) {
    if (hit(lines[i])) {
      return { line: i + 1, column: lines[i].indexOf(name), lineText: lines[i] };
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].indexOf(name);
    if (at !== -1) return { line: i + 1, column: at, lineText: lines[i] };
  }
  return null;
}

function explainClientBuildError(err, cwd) {
  const errors = err && Array.isArray(err.errors) ? err.errors : [];
  const text = errors
    .map((e) => `${e.text || ''} ${(e.location && e.location.file) || ''}`)
    .join('\n');

  if (/hydra\/server|node:fs|node:path|node:child_process/.test(text)) {
    const where = errors
      .map((e) => e.location && e.location.file)
      .filter(Boolean)
      .map((f) => path.relative(cwd, f))
      .filter((f) => !f.includes('node_modules'));
    const who = where.length > 0 ? `\n  imported from: ${[...new Set(where)].join(', ')}` : '';
    return (
      `[hydra] server-only code reached the client bundle.${who}\n` +
      `= \`hydra/server\` (and \`node:*\`) cannot run in a browser. Two fixes, depending on intent:\n` +
      `  1. the code IS build-time only — move it into a \`loader\`, which runs during pre-rendering\n` +
      `  2. the code IS browser code — import from \`hydra/client\` instead, and run it inside an effect`
    );
  }
  return err && err.message ? err.message : String(err);
}

function renderUsesRouter(cwd) {
  const srcDir = path.join(cwd, 'src');
  const files = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.hydra') continue;
        walk(path.join(dir, e.name));
      } else if (/\.(hyx|hsx|hys|hs|tsx|ts|jsx|js|mjs)$/.test(e.name)) {
        files.push(path.join(dir, e.name));
      }
    }
  };
  walk(srcDir);
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    // HydraScript writes `from hydra import Router`, and a hand-written TSX
    // file writes the JS form. Both are checked because `src/` can hold either,
    // and the FIRST version of this only knew the JS spelling — so it answered
    // "no router" for every HydraScript project, which is the one case that
    // matters.
    // HydraScript writes the specifier bare (`from hydra import ...`); the
    // quotes are optional so both spellings are accepted. Requiring the quotes
    // was the bug: it made this answer "no router" for every HydraScript
    // project, which is the only case that matters.
    const pyImportsRouter = /^[ \t]*from[ \t]+["']?hydra["']?[ \t]+import[ \t]+[^\n]*\bRouter\b/m.test(
      text,
    );
    const jsImportsRouter =
      /import\s*(?:\{[^}]*\bRouter\b[^}]*\}|[A-Za-z_$][\w$]*\s*,\s*\{[^}]*\bRouter\b[^}]*\})\s*from\s*["']hydra["']/.test(
        text,
      );
    const bareImportsRouter = /^\s*import\s+.*\bRouter\b.*from\s+["']hydra["']/m.test(text);
    if ((pyImportsRouter || jsImportsRouter || bareImportsRouter) && /\bRouter\s*\(/.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Where the page files live.
 *
 * `routes` in hydraconfig may be a directory, or `false` to turn file-based
 * routing off entirely for a project that wires its own. The default is
 * `src/pages`, which is where `hydra init` has always put pages.
 */
/**
 * The pages directory, or null when the project does not route by file.
 *
 * `null` also means "the directory is not there": the default path was returned
 * unconditionally, so every project without a `src/pages` was treated as one
 * that has it, and the build printed "src/pages exists but the app does not
 * render Router()" about a directory that did not exist. A message that is
 * confidently wrong about the project is worse than no message.
 */
function pagesDirectory(cwd, config) {
  const raw = config.routes;
  if (raw === false) return null;
  let dir;
  if (typeof raw === 'string' && raw.trim() !== '') dir = path.resolve(cwd, raw.trim());
  else if (raw && typeof raw === 'object' && typeof raw.dir === 'string') {
    dir = path.resolve(cwd, raw.dir);
  } else {
    dir = path.join(cwd, 'src', 'pages');
  }
  return fs.existsSync(dir) ? dir : null;
}

export function readConfig(cwd) {
  const result = readConfigFile(cwd);
  const configPath = result.path;
  if (result.parseError) {
    // Exit 2 rather than build on defaults: a config file that does not parse is
    // never what the project meant, and silently ignoring it produces a build
    // that is green and wrong. 2 is the conventional "bad input" code.
    console.error(`[hydra] ${path.basename(configPath)} ${result.parseError}`);
    console.error(`        fix it, or delete the file to build on defaults`);
    process.exit(2);
  }
  if (result.schemaError) {
    // A broken schema is hydra's bug, not the project's: say so and continue.
    console.error(`[hydra] internal: schema.json could not be used (${result.schemaError})`);
  }
  if (result.errors.length > 0) {
    for (const line of formatConfigErrors(configPath, result.errors).split('\n')) {
      console.error(`[hydra] ${line}`);
    }
    console.error(
      `[hydra] ${path.basename(configPath)} has ${result.errors.length} problem(s); ` +
        `the schema is at https://raw.githubusercontent.com/hanxthvy/hydrascript/main/schema.json`,
    );
    process.exit(2);
  }
  return result.config;
}

/**
 * Best-effort local IPv4, only ever used to PRINT where a server is reachable.
 * When the bind is 0.0.0.0 the honest answer is "the machine's address", and
 * `localhost` is a lie the developer cannot act on.
 */
function localIPv4() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list || []) {
        if (i.family === 'IPv4' && !i.internal) return i.address;
      }
    }
  } catch {
    /* printing must never be the thing that breaks the server */
  }
  return null;
}

/**
 * Normalise `base` from hydraconfig into a prefix that can be concatenated.
 *
 * `"sub"`, `"/sub"` and `"/sub/"` all mean the same thing to a user, and all
 * three are wrong at the point of use here: every consumer below builds a URL
 * by concatenation, so the leading and trailing slashes have to be there. A
 * CDN base (`https://cdn.example.com/app/`) is legal and is kept verbatim —
 * it is a fine asset prefix but not a path a local server can strip.
 */
function normalizeBase(base) {
  if (typeof base !== 'string' || base.trim() === '') return '/';
  let b = base.trim();
  if (!b.endsWith('/')) b += '/';
  if (!b.startsWith('/') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(b) && !b.startsWith('//')) b = '/' + b;
  return b;
}

function isRemoteBase(base) {
  return /^([a-z][a-z0-9+.-]*:)?\/\//i.test(base);
}

// esbuild has no default loader, so `import logo from './logo.svg'` is a hard
// build error until one is named. `file` is what the import needs to be: a URL
// string, rewritten onto the base path by `publicPath` below.
const ASSET_LOADERS = {
  '.png': 'file',
  '.jpg': 'file',
  '.jpeg': 'file',
  '.gif': 'file',
  '.webp': 'file',
  '.avif': 'file',
  '.ico': 'file',
  '.svg': 'file',
  '.woff': 'file',
  '.woff2': 'file',
  '.ttf': 'file',
  '.otf': 'file',
  '.eot': 'file',
  '.mp3': 'file',
  '.mp4': 'file',
  '.webm': 'file',
  '.ogg': 'file',
  '.wav': 'file',
  '.pdf': 'file',
};

/**
 * `tsconfig.json` → esbuild `alias`, best effort.
 *
 * esbuild's alias map cannot express a wildcard: `"@/*": "./src/*"` matches
 * nothing, and a trailing `*` in the value is rejected outright. What it does
 * implement is prefix matching on path segments — key `"@app"` answers
 * `@app/util` with `<target>/util` — which is exactly what a trailing `/*`
 * pattern means, so the two are converted into each other here. Exact-name
 * patterns map straight across.
 */
function tsconfigAliases(cwd) {
  const tsconfigPath = path.join(cwd, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) return {};

  let raw;
  try {
    raw = fs.readFileSync(tsconfigPath, 'utf8');
  } catch {
    return {};
  }
  // tsconfig is JSONC: block comments, whole-line `//` comments and trailing
  // commas are all legal, and JSON.parse rejects every one of them. Only
  // line-leading `//` is stripped so that a `https://` inside a value survives.
  raw = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1');

  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch {
    return {};
  }

  const compilerOptions = cfg.compilerOptions || {};
  const paths = compilerOptions.paths;
  if (!paths || typeof paths !== 'object') return {};

  // Without a baseUrl, TS (4.x on) resolves targets relative to the tsconfig.
  const baseUrl = compilerOptions.baseUrl
    ? path.resolve(cwd, compilerOptions.baseUrl)
    : cwd;

  const alias = {};
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets) || targets.length === 0 || typeof targets[0] !== 'string') continue;
    // A bare `*` claims every specifier there is, npm packages included.
    // esbuild's alias has no fall-through, so honouring it would make `react`
    // unresolvable — a worse outcome than ignoring the rule.
    if (pattern === '*') continue;

    let key = pattern;
    let target = path.resolve(baseUrl, targets[0]);
    if (key.endsWith('/*')) {
      key = key.slice(0, -2);
      target = target.replace(/[\\/]\*$/, '');
    }
    // A wildcard anywhere but the end has no esbuild equivalent.
    if (!key || key.includes('*')) continue;
    alias[key] = target;
  }
  return alias;
}

/**
 * The environment contract published packages read.
 *
 * These are member defines, not an object: esbuild rejects an object literal
 * as a define value, and `import.meta.env.VITE_*` is not expressible either.
 * The six names below are the documented ones, so a library branching on
 * `import.meta.env.DEV` or `process.env.NODE_ENV` gets a real value instead of
 * a ReferenceError or a silent `undefined`.
 */
function envDefines(mode, base, ssr = false) {
  const isProd = mode === 'production';
  const defines = {
    'process.env.NODE_ENV': JSON.stringify(isProd ? 'production' : 'development'),
    'import.meta.env.MODE': JSON.stringify(mode),
    'import.meta.env.DEV': String(!isProd),
    'import.meta.env.PROD': String(isProd),
    'import.meta.env.SSR': String(ssr),
    'import.meta.env.BASE_URL': JSON.stringify(base),
  };
  // `PUBLIC_*` is the ONLY part of `.env` that becomes a value here.
  //
  // Inlined as literal member defines rather than as one `import.meta.env`
  // object, because esbuild refuses an object literal as a define value — and
  // because a literal is what makes an inlined secret visible in a diff of the
  // output. Everything else stays in `process.env` on the server, and a client
  // file that reads one fails the build (see `clientEnvViolations`).
  for (const [k, v] of Object.entries(publicEnvValues())) {
    defines[`process.env.${k}`] = JSON.stringify(v);
    defines[`import.meta.env.${k}`] = JSON.stringify(v);
  }
  return defines;
}

/** Escape text for interpolation into HTML. */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Which CSS pipeline this project asked for.
 *
 * The order is deliberate: an explicit PostCSS config is the project speaking,
 * and nothing should override it. The `tailwind` key is the next most explicit.
 * The fallback is plain PostCSS — a stylesheet still gets processed, but no
 * framework is assumed.
 *
 * Returning a name rather than a plugin list keeps the decision observable in
 * the build log, which is how a person finds out why their CSS came out wrong.
 */
function cssPipelineFor(cwd, config) {
  const postcssConfig = [
    'postcss.config.js',
    'postcss.config.mjs',
    'postcss.config.cjs',
    'postcss.config.ts',
    '.postcssrc',
    '.postcssrc.json',
    '.postcssrc.js',
    '.postcssrc.yml',
  ].find((f) => fs.existsSync(path.join(cwd, f)));
  if (postcssConfig) return { kind: 'postcss-config', source: postcssConfig };

  const styling = config.styling;
  if (styling && Array.isArray(styling) && styling.length > 0) {
    return { kind: 'styling-list', plugins: styling };
  }
  if (styling && typeof styling === 'object' && Array.isArray(styling.plugins) && styling.plugins.length > 0) {
    return { kind: 'styling-list', plugins: styling.plugins };
  }

  const tailwindConfig = ['tailwind.config.js', 'tailwind.config.ts', 'tailwind.config.cjs', 'tailwind.config.mjs'].find(
    (f) => fs.existsSync(path.join(cwd, f)),
  );
  if (config.tailwind || tailwindConfig) {
    return { kind: 'tailwind', source: tailwindConfig || 'hydraconfig.tailwind' };
  }
  return { kind: 'plain' };
}

/** Load a plugin named in `styling`, by package name or relative path. */
async function loadCssPlugin(cwd, name) {
  const spec = name.startsWith('.') || name.startsWith('/') ? path.resolve(cwd, name) : name;
  const resolved = spec.startsWith('/') ? spec : resolvePkg(spec, cwd);
  const m = await import(pathToFileURL(resolved).href);
  return m.default || m;
}

/**
 * `src/index.css` through the project's own CSS pipeline, returned as text.
 *
 * The result is merged with the CSS esbuild extracted from the module graph
 * rather than written straight out, so the page still loads one stylesheet.
 *
 * Why this is not "the Tailwind step" any more: Tailwind used to be applied
 * unconditionally, which meant every project was forced onto it and paid for
 * `tailwindcss`, `postcss` and `autoprefixer` whether they wanted them or not.
 * A framework choosing a project's CSS system is the kind of decision that looks
 * helpful and is really a tax. Now the project chooses:
 *
 *   postcss.config.*   -> the project's own config runs, plugins and all
 *   styling: [...]     -> exactly the plugins listed
 *   tailwind key       -> Tailwind + autoprefixer
 *   nothing            -> plain PostCSS (autoprefixer only if installed)
 */
async function compileCss(cwd, config, deps) {
  const cssInPath = path.join(cwd, 'src/index.css');
  if (!fs.existsSync(cssInPath)) return null;
  const rawCss = fs.readFileSync(cssInPath, 'utf8');
  const pipeline = cssPipelineFor(cwd, config);

  // No PostCSS installed: the stylesheet still has to ship. Hand it back as-is
  // and say so, because a silently unprocessed file looks identical to one whose
  // plugin did nothing.
  if (!deps.postcss) {
    if (pipeline.kind !== 'plain') {
      console.warn(
        `[hydra] styling: ${pipeline.kind} was requested but postcss is not installed in this project; ` +
          'src/index.css is copied unprocessed. Run: npm i -D postcss',
      );
    }
    return { css: rawCss, pipeline: { kind: 'none' } };
  }

  let plugins = [];
  if (pipeline.kind === 'postcss-config') {
    // `postcss-load-config` is not a dependency of this framework, so the file is
    // imported directly. PostCSS configs export either an object with `plugins`
    // or a function returning one; both are handled.
    const file = path.join(cwd, pipeline.source);
    let loaded;
    try {
      const m = await import(pathToFileURL(file).href);
      loaded = m.default || m;
      if (typeof loaded === 'function') loaded = await loaded({ cwd, env: process.env.NODE_ENV || 'production' });
    } catch (err) {
      throw new Error(
        `styling: could not read ${pipeline.source}: ${err.message}. ` +
          'PostCSS configs written for CommonJS need a .cjs extension when the project is type: module.',
      );
    }
    const named = (loaded && loaded.plugins) || [];
    if (Array.isArray(named)) {
      // An array is either plugin instances already, or names to load.
      for (const p of named) {
        plugins.push(typeof p === 'string' ? await loadCssPlugin(cwd, p) : p);
      }
    } else if (named && typeof named === 'object') {
      for (const [name, opts] of Object.entries(named)) {
        if (opts === false) continue;
        const fn = await loadCssPlugin(cwd, name);
        plugins.push(fn(opts === true ? undefined : opts));
      }
    }
  } else if (pipeline.kind === 'styling-list') {
    for (const name of pipeline.plugins) {
      const fn = await loadCssPlugin(cwd, name);
      plugins.push(fn());
    }
  } else if (pipeline.kind === 'tailwind') {
    if (!deps.tailwindcss) {
      throw new Error(
        'styling: the `tailwind` key or a tailwind.config was found but tailwindcss is not installed. ' +
          'Run: npm i -D tailwindcss, or remove the key to use plain CSS.',
      );
    }
    const userTailwind = config.tailwind || {};
    const twConfig = {
      ...userTailwind,
      content: Array.from(
        new Set([
          path.join(cwd, 'index.html'),
          path.join(cwd, 'src/**/*.{hyx,hys,hsx,hs,tsx,ts,jsx,js,mjs,html,css}'),
          ...(userTailwind.content || []),
        ]),
      ),
      theme: userTailwind.theme || { extend: {} },
      plugins: userTailwind.plugins || [],
    };
    plugins.push(deps.tailwindcss(twConfig));
    if (deps.autoprefixer) plugins.push(deps.autoprefixer());
  } else {
    // Plain: no framework. Autoprefixer only if the project installed it.
    if (deps.autoprefixer) plugins.push(deps.autoprefixer());
  }

  if (plugins.length === 0) return { css: rawCss, pipeline };

  const cssResult = await deps.postcss(plugins).process(rawCss, { from: cssInPath });
  return { css: cssResult.css, pipeline };
}

function setupSSRGlobals() {
  if (typeof global.window === 'undefined') {
    global.window = {
      innerWidth: 1200,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      getComputedStyle: () => ({}),
      location: { href: 'http://localhost/', pathname: '/', search: '', hash: '' },
      history: { pushState() {}, replaceState() {} },
    };
  }
  if (typeof global.document === 'undefined') {
    global.document = {
      documentElement: { scrollHeight: 2000, scrollWidth: 1200, clientHeight: 800, clientWidth: 1200 },
      body: { scrollHeight: 2000, scrollWidth: 1200 },
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      createElement() {
        return {
          getContext() { return null; },
          setAttribute() {},
          getAttribute() { return null; },
          appendChild() {},
          removeChild() {},
          addEventListener() {},
          removeEventListener() {},
          style: {},
          children: [],
        };
      },
      addEventListener() {},
      removeEventListener() {},
    };
  }
  if (typeof global.navigator === 'undefined') {
    global.navigator = {
      userAgent: 'Mozilla/5.0 (Node.js SSG)',
      clipboard: {
        writeText: async () => {},
        readText: async () => '',
      },
    };
  }
  if (typeof global.ResizeObserver === 'undefined') {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof global.IntersectionObserver === 'undefined') {
    global.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

/**
 * Absolute path of an esbuild metafile output key.
 *
 * Keys come back relative to `absWorkingDir`, except when the output directory
 * sits outside it, in which case esbuild hands back a path with `..` in it.
 * `path.resolve` is correct for both.
 */
function outputPath(cwd, key) {
  return path.resolve(cwd, key);
}

/** Public URL for an emitted file, given the deployment base. */
function outputUrl(cwd, outDir, base, key) {
  const rel = path.relative(outDir, outputPath(cwd, key)).split(path.sep).join('/');
  return base + rel;
}

// Phase timing, opt-in: `HYDRA_PROFILE=1 hydra build`. Printed to stderr so it
// never mixes into build output that tools parse. Kept in the shipped runner
// because "where did the build time go" is the first question after any change
// to this file, and a profiler that only exists in a scratch script gets
// rewritten every time.
const PROFILING = process.env.HYDRA_PROFILE === '1';
const phaseTimes = [];
function phase(name, t0) {
  if (!PROFILING) return;
  phaseTimes.push([name, Number(process.hrtime.bigint() - t0) / 1e6]);
}
function phaseStart() {
  return PROFILING ? process.hrtime.bigint() : 0n;
}
function phaseReport(totalMs) {
  if (!PROFILING || phaseTimes.length === 0) return;
  const accounted = phaseTimes.reduce((a, [, ms]) => a + ms, 0);
  console.error('\n[hydra:profile] phase breakdown');
  for (const [name, ms] of phaseTimes) {
    const pct = ((ms / totalMs) * 100).toFixed(1);
    console.error(`  ${name.padEnd(26)} ${ms.toFixed(1).padStart(8)} ms  ${pct.padStart(5)}%`);
  }
  // The remainder is process start, config reading and module loading — real
  // time the user waits for, so it is reported rather than hidden.
  const rest = totalMs - accounted;
  console.error(`  ${'(other)'.padEnd(26)} ${rest.toFixed(1).padStart(8)} ms  ${((rest / totalMs) * 100).toFixed(1).padStart(5)}%`);
  console.error(`  ${'TOTAL'.padEnd(26)} ${totalMs.toFixed(1).padStart(8)} ms\n`);
}

/**
 * Build the SSR bundle for pre-rendering. Returns `{ code }`.
 *
 * Split out of `runBuild` so it can be started before the client bundle and
 * awaited at the pre-render step — the two builds read the same sources and
 * share nothing else, so running them in sequence was leaving ~340 ms of a
 * two-core machine idle.
 *
 * React stays external as bare specifiers. A second copy would mean a second
 * hook dispatcher and an "invalid hook call" at render time.
 */
async function buildSsgBundle(esbuild, cwd, pkgRoot, ssgEntry, runtimeAliases, config, mode, base, routesTable = null) {
  const jsxRuntimePath = resolvePkg('react/jsx-runtime', cwd);
  let jsxDevRuntimePath;
  try {
    jsxDevRuntimePath = resolvePkg('react/jsx-dev-runtime', cwd);
  } catch {}

  const ssgResult = await esbuild.build({
    entryPoints: [ssgEntry],
    bundle: true,
    write: false,
    // CommonJS, not ESM. React itself is CommonJS, and an ESM bundle
    // that keeps it external turns into `require("react")` inside a
    // module Node loaded as ESM — which throws "Dynamic require of
    // react is not supported". As CJS the require is native, and the
    // react instance is shared with the renderer through the same
    // require cache, so hooks see one dispatcher.
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    target: 'node18',
    plugins: [
      runtimeSpecifierPlugin({ hydra: runtimeAliases.hydra, 'hydra/server': runtimeAliases.server }),
      createHydraEsbuildPlugin(),
      routesEsbuildPlugin(routesTable || EMPTY_ROUTES, { base, cwd }),
      {
        name: 'hydra-ssg-external-react',
        setup(build) {
          build.onResolve({ filter: /^react(\/.*)?$/ }, (args) => {
            if (args.path === 'react' || args.path === 'react/jsx-runtime') {
              return { path: args.path, external: true };
            }
            if (args.path === 'react/jsx-dev-runtime' && jsxDevRuntimePath) {
              return { path: args.path, external: true };
            }
            try {
              resolvePkg(args.path, cwd);
              return { path: args.path, external: true };
            } catch {}
          });
        },
      },
    ],
    resolveExtensions: ['.hyx', '.hys', '.hsx', '.hs', '.mjs', '.js', '.jsx', '.ts', '.tsx', '.json'],
    nodePaths: [path.join(cwd, 'node_modules'), path.join(pkgRoot, 'node_modules')],
    alias: {
      // Same runtime specifiers as the browser build: missing them here made the
      // SSG pass fail after a successful client build.
      ...tsconfigAliases(cwd),
      // Same reasoning as the client build: `hydra`, `hydra/server` and
      // `hydra/client` are decided by `runtimeSpecifierPlugin`, because an alias
      // for `hydra` would swallow the other two before the plugin ran.
      // `hydra/client` is deliberately NOT in this pass's allow-list: a loader
      // that touches `window` must fail the build, not produce HTML that differs
      // from what the client renders.
      '@': path.resolve(cwd, 'src'),
    },
    loader: {
      // `write: false` with no output path can never run a `file` loader
      // ("Cannot use the file loader without an output path"), so assets
      // stay inline here. Only the HTML string matters in this pass.
      '.css': 'empty',
      '.png': 'text',
      '.jpg': 'text',
      '.jpeg': 'text',
      '.gif': 'text',
      '.svg': 'text',
      ...(config.compiler?.jsxInJs === false ? {} : { '.js': 'jsx' }),
    },
    // SSR is what this pass *is*, so a library that branches on
    // `import.meta.env.SSR` takes its server path instead of touching
    // `window`.
    define: envDefines(mode, base, true),
  });

  return { code: ssgResult.outputFiles[0].text };
}

export async function runBuild(cwd = process.cwd(), opts = {}) {
  const t0 = Date.now();
  // Dev rebuilds call this repeatedly, and module-level counters would carry
  // the previous build's phases into the next report — percentages over 100%
  // and a breakdown that describes no single build.
  if (PROFILING) phaseTimes.length = 0;

  const config = readConfig(cwd);
  // `mode` drives the environment shims, and nothing else. Explicit caller >
  // hydraconfig > the default for the command (dev / production).
  const mode = opts.mode || config.mode || (opts.dev ? 'development' : 'production');
  // Both directions. Setting only `development` left an in-process `preview` or
  // library build running with `NODE_ENV=development` after a `dev`, which
  // switched off 5xx detail redaction on a production build.
  process.env.NODE_ENV = mode === 'production' ? 'production' : 'development';
  // The compiler reads this to decide whether to emit the dev-time refresh
  // boundary. It is a separate switch from NODE_ENV on purpose: a `preview` of a
  // production build must NOT carry the boundary, and a dev server must.
  if (opts.dev) process.env.HYDRA_DEV = '1';
  else delete process.env.HYDRA_DEV;

  // 0a. `.env`, loaded BEFORE anything is compiled.
  //
  // Before, specifically, because the client bundle inlines `PUBLIC_*` at
  // define time: loading the file after the bundle is built would leave the
  // first build of a fresh checkout with empty values, and the second one
  // correct. `dev` reloads it on every rebuild too, so editing `.env` behaves
  // like editing a source file — the server reads a fresh process.env because
  // `hydra/server`'s `env()` reads it at call time, not at import time.
  const envLoad = loadProjectEnv(cwd);
  if (envLoad.applied.length > 0) {
    console.log(`[hydra] .env: ${envLoad.applied.length} variable(s) loaded`);
  }

  // 0b. Architecture rules, before anything is compiled.
  //
  // A forbidden import is a design decision someone already made and wrote down;
  // discovering it after a build that took a minute is the wrong order. This is
  // also the check that no other JS meta-framework can do, because it needs the
  // import graph the compiler itself would use.
  const arch = checkArchitecture(cwd, config);
  if (arch.violations.length > 0) {
    const lines = arch.violations.map((v) => `  ${v.from}\n    imports ${v.to}\n    which the rule "${v.rule}" forbids`);
    throw new Error(
      `[hydra] architecture rule violated (${arch.violations.length}):\n${lines.join('\n')}\n` +
        '  Move the code, or change "architecture.rules" in hydraconfig.json if the dependency is intended.',
    );
  }

  // 0b. The build target. Two, and the list is closed.
  //
  //   node   — the client bundle plus a runnable server (`hydra serve`): SSR,
  //            loaders, actions and every `src/api` route answer.
  //   static — HTML, JS and CSS only. The server half is NOT in the artifact,
  //            and the routes it would have served are printed as dropped.
  //
  // `static` is the default because that is what every previous release
  // produced; changing the default would silently turn a deployed API into a
  // 404 for everyone who upgrades without reading the changelog.
  const target = opts.target || (opts.dev ? 'node' : config.build?.target) || 'static';
  if (target !== 'node' && target !== 'static') {
    throw new Error(
      `[hydra] --target must be "node" or "static", got "${target}". ` +
        `There are deliberately only two: an adapter per host is a maintenance cost with no reader.`,
    );
  }

  console.log(`[hydra] Building for ${mode} (Hydra native bundler)...`);
  if (target === 'node') console.log('[hydra] target: node — server routes are included');

  const outDir = path.resolve(cwd, config.outputDir || 'dist');
  const assetsDir = path.join(outDir, 'assets');

  // Compilation cache. On by default; `HYDRA_NO_CACHE=1` (or
  // `"build": {"cache": false}`) turns it off, and `dev` never writes one —
  // a dev loop recompiles so few files that the write costs more than the hit.
  const cacheWanted =
    opts.dev !== true && process.env.HYDRA_NO_CACHE !== '1' && config.build?.cache !== false;
  // The cache key must carry EVERYTHING that changes the output. The dev-only
  // refresh boundary is one of those, and it is not part of the compiler binary:
  // the same binary emits both shapes. Without this, a production build's cached
  // `export function Card` was served to `hydra dev`, so Fast Refresh silently did
  // nothing while every test still passed.
  const compileIdentity = compilerIdentityKey();
  const compileCache = cacheWanted
    ? new CompileCache(cacheDirFor(cwd), { version: VERSION }).withExtra(
        compileIdentity + (opts.dev ? ':dev' : ':build'),
      )
    : null;
  if (compileCache) {
    // A new compiler makes every entry unusable, and a long-lived project adds
    // one forever otherwise. Reported only when it actually removed something,
    // so a normal build stays quiet.
    const pruned = compileCache.prune({ identity: compileIdentity });
    if (pruned.removed > 0 && process.env.HYDRA_PROFILE === '1') {
      console.log(`[hydra] compile cache: removed ${pruned.removed} entry(ies) — ${pruned.reason}`);
    }
  }

  const base = normalizeBase(config.base);
  // URL prefix that corresponds to `assetsDir`. `publicPath` needs this rather
  // than `base`; see the esbuild options below.
  const assetsPublicPath = base + 'assets/';

  // Wipe the OUTPUT directory before writing into it.
  //
  // esbuild's `outdir` ACCUMULATES: it never removes output it did not write
  // this run. Content-hashed names make that look harmless, and for the entry
  // it is, because `index.html` is rewritten with the new hash every time. What
  // it broke is everything else that is no longer produced: a page whose route
  // was deleted stayed on disk and kept being served, with whatever data was in
  // it, for the rest of the deployment's life. That is the failure mode that
  // leaks something after somebody thought they had removed it.
  //
  // `--no-clean` (or `build.clean: false`) exists for the one case where the
  // directory is shared with files this build does not own, and it is opt-in
  // because the safe default is that `dist/` is DERIVED, not a workspace.
  fs.mkdirSync(outDir, { recursive: true });
  if (opts.clean !== false && config.build?.clean !== false) {
    for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
      fs.rmSync(path.join(outDir, entry.name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(assetsDir, { recursive: true });

  // 0. File-based routes.
  //
  // Scanned before anything is bundled, and written into `.hydra/` so the table
  // exists on disk where a person can read it. A mistake in the pages directory
  // is fatal here rather than a silently missing route later: two files that
  // disagree about a parameter name describe the same URL, and either one being
  // picked is wrong.
  /** Path to the generated action bundle ENTRY, before bundling. */
  let actionBundleEntry = null;
  const pagesDir = pagesDirectory(cwd, config);
  let routesTable = null;
  // A `src/pages` directory does not by itself mean the app ROUTES by file. A
  // project can keep page components there and pick between them by hand —
  // `hydra init` did exactly that — and pre-rendering such a project per route
  // produces HTML that disagrees with what the client renders at that URL. React
  // says so as a hydration mismatch (#418), which is why the runtime gate
  // catches it and why this check exists: the gate is the safety net, not the
  // plan.
  //
  // The signal is the only honest one available without running the app: does
  // the source render the runtime's `Router`? If it does not, file-based routing
  // is not in use, and the previous single-page behaviour is what is correct.
  if (pagesDir && !renderUsesRouter(cwd)) {
    console.log(
      '[hydra] src/pages exists but the app does not render `Router()`, so routes are not ' +
        'pre-rendered per page (render `Router()` from hydra to turn that on)',
    );
    routesTable = null;
  } else if (pagesDir) {
    routesTable = scanRoutes(pagesDir);
    if (routesTable.errors_diagnostics.length > 0) {
      throw new Error(
        `[hydra] route discovery failed:\n  ` +
          routesTable.errors_diagnostics.join('\n  ') +
          `\n= fix the files above, or set "routes": false in hydraconfig.json`,
      );
    }
    writeRoutesModule(cwd, routesTable, { base });
    // The action table, for the servers that may call it. Written only when a
    // route has a server half, so a project without mutations never pays for it.
    //
    // The entry is bundled here, at build time, because node cannot load a `.hys`
    // and the dev server must not carry a second compiler just to answer a POST.
    actionBundleEntry = writeActionBundle(cwd, routesTable);
    if (routesTable.routes.length > 0) {
      const dynamic = routesTable.routes.filter((r) => r.hasParams);
      console.log(
        `[hydra] ${routesTable.routes.length} route(s) from ${path.relative(cwd, pagesDir) || '.'}` +
          (dynamic.length > 0
            ? `, ${dynamic.length} dynamic (${dynamic.map((r) => r.pattern).join(', ')})`
            : ''),
      );
    }
  }

  let _p = phaseStart();
  const { esbuild, postcss, tailwindcss, autoprefixer } = await loadBundlerDeps(cwd);
  phase('1. load bundler deps', _p);

  // 0c. `src/api` and `src/middleware.hys`, bundled into `.hydra/api.cjs`.
  //
  // Scanned before the client bundle for the same reason the action table is:
  // node cannot load a `.hys`, and the dev server must not carry a second
  // compiler just to answer a POST. Written for BOTH targets even though a
  // static build will not serve them, because `hydra preview` after a static
  // build should still behave like the project, and because a scan that only
  // runs sometimes is a scan that drifts.
  //
  // A subdirectory or a private file in `src/api` is REPORTED, never silently
  // skipped: "my route 404s" with no message is the failure this repository
  // keeps paying for.
  const apiTable = scanApiRoutes(cwd);
  for (const ig of apiTable.ignored) {
    console.log(`[hydra] src/api: ignoring ${ig.file} — ${ig.reason}`);
  }
  // Mirrors the page router: a duplicate or malformed API route used to be
  // collected and never read, so the build exited 0 with one endpoint missing
  // or mis-picked and no diagnostic anywhere.
  if (apiTable.errors.length > 0) {
    throw new Error(
      `[hydra] src/api route discovery failed:\n  ` +
        apiTable.errors.map((e) => `${e.file}: ${e.reason}`).join('\n  ') +
        `\n= fix the files above, or delete them`,
    );
  }
  if (apiTable.routes.length > 0 || fs.existsSync(path.join(cwd, MIDDLEWARE_FILE))) {
    console.log(
      `[hydra] api: ${apiTable.routes.length} route(s)` +
        (apiTable.routes.length > 0 ? ` (${apiTable.routes.map((r) => r.pattern).join(', ')})` : '') +
        (fs.existsSync(path.join(cwd, MIDDLEWARE_FILE)) ? ', middleware: src/middleware.hys' : ''),
    );
  }
  const apiEntry = writeApiBundle(cwd, apiTable);

  const pkgRoot = path.resolve(HERE, '../..');
  // The three runtime specifiers, resolved from one place so the client and the
  // SSG pass cannot disagree about which file each means.
  //
  //   hydra         — universal, safe anywhere
  //   hydra/server  — refused in the client bundle
  //   hydra/client  — refused in the pre-render pass
  //
  // `hydra/shared` is gone on purpose: it existed in the docs as "safe
  // everywhere, but distinctly not the runtime", and it was the same as `hydra`
  // with a second name to keep in sync.
  const runtimeDir = path.join(pkgRoot, 'runtime');
  const pick = (env, ...candidates) => {
    const hit = [process.env[env], ...candidates].find((f) => f && fs.existsSync(f));
    return hit || candidates[candidates.length - 1];
  };
  const hydraAlias = pick(
    'HYDRA_RUNTIME_PATH',
    path.join(runtimeDir, 'hydra.ts'),
    path.join(pkgRoot, 'runtime-js', 'hydra-js.js'),
  );
  // The SERVER half of the same specifier. A `.hys` that imports `len` or
  // `format` from `hydra` is a server module, and resolving it to `hydra.ts`
  // dragged React, ReactDOM and the scheduler into the API bundle: 2 KB became
  // 1.25 MB and answered 13x slower, for a helper with no UI in it.
  // `hydra/core` is React-free by construction, so this is the honest target.
  const coreAlias = pick(
    'HYDRA_CORE_PATH',
    path.join(runtimeDir, 'core.ts'),
    path.join(pkgRoot, 'runtime-js', 'core.js'),
  );
  const serverAlias = pick('HYDRA_SERVER_PATH', path.join(runtimeDir, 'server.ts'));
  const clientAlias = pick('HYDRA_CLIENT_PATH', path.join(runtimeDir, 'client.ts'));

  // Now that esbuild is loaded, the action entry can become a runnable module.
  if (actionBundleEntry) {
    try {
      await bundleActions(esbuild, actionBundleEntry, {
        outfile: path.join(cwd, '.hydra', 'actions.cjs'),
        cwd,
        pkgRoot,
        hydraAlias: coreAlias,
        serverAlias,
        compilerPlugin: createHydraEsbuildPlugin,
      });
    } catch (e) {
      // A broken loader/action must stop the build: a server that answers 500 to
      // every form because one `.hys` did not compile is worse than a build that
      // says which file.
      throw new Error(`[hydra] could not build the action table: ${e.message}`);
    }
  }

  // The API table, bundled the same way and for the same reason.
  //
  // A compile error in `src/api` stops the build here, before the client
  // bundle: an API route that silently did not compile would answer 404 for a
  // URL the author wrote, and the terminal would say the build succeeded.
  let apiBundlePath = null;
  if (apiEntry) {
    try {
      await bundleApi(esbuild, apiEntry, {
        outfile: path.join(cwd, API_BUNDLE),
        cwd,
        pkgRoot,
        hydraAlias: coreAlias,
        serverAlias,
        compilerPlugin: createHydraEsbuildPlugin,
      });
      apiBundlePath = path.join(cwd, API_BUNDLE);
      // A route file whose method functions were never EXPORTED would bundle
      // cleanly and then answer 405 to every request. That is a build that
      // succeeds and a feature that does not exist, so it is caught here while
      // the file name is still the thing on screen.
      //
      // Checked on the COMPILED source rather than by loading the bundle:
      // requiring it would execute whatever a module does at import time, and a
      // build step that connects to a database is not a build step.
      const compileOnly = createHydraEsbuildPlugin();
      const empty = missingMethodExports(apiTable.routes, (file) =>
        compileOnly.compile(file, fs.readFileSync(file, 'utf8')),
      );
      if (empty.length > 0) {
        throw new Error(
          `[hydra] ${empty.join(', ')} exports no HTTP method.\n` +
            `= src/api files must EXPORT one function per method:\n` +
            `    export def get(req):\n` +
            `        return {"ok": True}\n` +
            `  without \`export\` the function is local to the file and no request can reach it`,
        );
      }
      // The same silence for middleware: `def handle(req)` without `export`
      // compiles and then does nothing at all, which looks exactly like a
      // middleware whose conditions never match.
      const mw = middlewarePath(cwd);
      if (mw) {
        const res = compileOnly.compile(mw, fs.readFileSync(mw, 'utf8'));
        if (!res.error && !/\bexport\s+(?:async\s+)?(?:function\s+handle|const\s+handle)\b/.test(String(res.code))) {
          throw new Error(
            `[hydra] ${MIDDLEWARE_FILE} exports no \`handle\`.\n` +
              `= write \`export def handle(req):\` and return None to pass a request through`,
          );
        }
      }
    } catch (e) {
      throw new Error(`[hydra] could not build the API routes: ${e.message}`);
    }
  }

  // 1. Discover entrypoint
  //
  // Four names are accepted, in this order. If more than one exists the first
  // wins, and that used to happen in silence: a project with both `main.hyx`
  // and `index.hyx` built from `main.hyx` while `index.hyx` sat there looking
  // equally like the entrypoint. Say so instead — the wrong entrypoint
  // produces a site that builds fine and shows the wrong app.
  //
  // `ENTRY_CANDIDATES` is exported so the "not found" error, the docs and any
  // other consumer read ONE list. A second copy of these four names is how the
  // scaffold and the runner drift apart.
  const entryCandidates = ENTRY_CANDIDATES.map((f) => path.join(cwd, f));
  const entryPoint = entryCandidates.find((f) => fs.existsSync(f));
  if (!entryPoint) {
    throw new Error(`[hydra] Entrypoint not found. Create one of: ${ENTRY_CANDIDATES.join(', ')}`);
  }
  const otherEntries = entryCandidates
    .filter((f) => fs.existsSync(f) && f !== entryPoint)
    .map((f) => path.relative(cwd, f));
  if (otherEntries.length > 0) {
    // Honest ambiguity, not an error: the build is deterministic, the author's
    // intent may not be.
    console.log(
      `[hydra] warning: using ${path.relative(cwd, entryPoint)} as the entrypoint; ` +
        `also found ${otherEntries.join(', ')}. Delete the unused one to silence this.`,
    );
  }

  // 1b. Semantic check, ACROSS THE SOURCE — before anything is bundled.
  //
  // The runtime gate renders the page and fails on a throw, so it only sees the
  // code a render actually executes. A broken call inside an event handler, or
  // on a branch render does not take, was never executed: the build succeeded
  // and the crash shipped to the browser. Demonstrated with
  // `if take: n = len(d.keys())` — that emitted a JS method call that throws on
  // a plain object, and with `take=0` the build reported success.
  //
  // The checker knows about exactly this class (names no runtime provides), it
  // was simply never invoked during a build. Running it here is what closes the
  // hole, because the source is read even where a render never goes.
  //
  // Only warnings that mean "this will throw" fail the build; `hydra check`
  // without `--strict` stays advisory.
  if (process.env.HYDRA_NO_CHECK !== '1') {
    const srcDir = path.join(cwd, 'src');
    const bin = findCliBinary();
    if (bin && fs.existsSync(srcDir)) {
      const res = spawnSync(bin, ['check', '--strict', srcDir], { encoding: 'utf8' });
      if (res.status === 1) {
        const detail = withoutEnvOnlyProcessWarnings((res.stderr || res.stdout || '').trim(), cwd);
        if (detail !== '') {
          // Say what is wrong in the words that matter: not "warning", but the
          // reason a warning is fatal here.
          throw new Error(
            `[hydra] semantic check failed. These are names no runtime provides, so ` +
              `the bundle would throw in the browser instead of failing here ` +
              `(the runtime gate cannot see code a render never runs):\n${detail}\n` +
              `= fix the names above, or set HYDRA_NO_CHECK=1 to build anyway`,
          );
        }
      }
    }
  }

  // 1c. Warm the compile cache, in parallel, when the project is big enough for
  //     it to pay.
  //
  // esbuild runs every `onLoad` on one JS thread, so on a many-core box the
  // compiler is the serial part of a build. This compiles every source ONCE
  // across a worker pool and stores the results, so esbuild's own pass is a
  // cache hit per module.
  //
  // Guarded by `shouldPool`, which is a MEASUREMENT from
  // `benchmarks/compile.mjs`: at 0.39 ms/file a pool spends more on thread
  // startup than it saves, so this is a no-op on a normal project and the code
  // is still exercised on a large one. It also runs only on a cold cache —
  // nothing to warm otherwise.
  const _poolPhase = phaseStart();
  if (compileCache && process.env.HYDRA_NO_POOL !== '1') {
    const sources = sourceFilesUnder(path.join(cwd, 'src'));
    if (shouldPool(sources.length)) {
      const cold = sources.filter((f) => {
        try {
          return !compileCache.get(compileCache.keyFor(f, fs.readFileSync(f, 'utf8')));
        } catch {
          return false;
        }
      });
      if (cold.length > 0) {
        const addon = findNativeAddon();
        const pool = new CompilePool(addon).start();
        if (!pool.unsupported && !pool.failed) {
          _p = phaseStart();
          try {
            const items = cold.map((f) => ({ filename: f, source: fs.readFileSync(f, 'utf8') }));
            const results = await pool.compileAll(items);
            let stored = 0;
            for (let i = 0; i < items.length; i++) {
              const res = results[i];
              if (res && !res.error) {
                compileCache.set(compileCache.keyFor(items[i].filename, items[i].source), res);
                stored += 1;
              }
            }
            phase(`1c. compile pool (${stored})`, _poolPhase);
          } catch (err) {
            // A pool that fails must not fail the build: it is an optimization,
            // and the serial path below produces the same result.
            console.error(`[hydra] compile pool skipped: ${err.message}`);
          } finally {
            await pool.stop();
          }
        }
      }
    }
  }

  // 2. Discover the runtime
  //
  // `hydra` is the single runtime specifier. The compiler emits
  // `import { capitalize } from 'hydra'` for every helper a source used but did
  // not import, and application code imports its React helpers (`state`,
  // `use_path`, `mount`) from the same name. Both must resolve to the runtime
  // that ships with this package, which carries every helper the compiler can
  // emit.
  //
  // A project file must NOT shadow this specifier. `src/hydra.hys` is never
  // going to have every helper the compiler can emit (`len_of`, `contains`,
  // `list_remove`, ...), and pointing the specifier at it produced
  // "No matching export in src/hydra.hys for import len_of". Import a project
  // runtime by relative path instead.


  // 8. Pre-render (SSG) — started here, awaited at step 8 below.
  //
  // The SSR bundle is built from `src/App.hyx` and shares nothing with the
  // client bundle except the sources it reads, so it can be built while the
  // client bundle is being built. On the portfolio that is ~340 ms of the
  // build, previously spent waiting with nothing else happening.
  //
  // Started as a settled-shape promise: an early rejection with no handler
  // attached yet would surface as an unhandled rejection and take the process
  // down, and SSG failure is deliberately non-fatal (step 8 reports it).
  const ssgEntryCandidates = [
    // The generated pre-render entry comes first when file-based routing is on:
    // the runtime `Router` resolves pages in an effect, and `renderToString`
    // does not run effects, so rendering through it would pre-render an empty
    // shell. The generated entry imports the pages statically instead.
    ...(routesTable
      ? [
          writeSsgEntry(cwd, routesTable, { entry: appComponentPath(cwd, entryPoint), base }),
        ].filter(Boolean)
      : []),
    path.join(cwd, 'src/App.hyx'),
    path.join(cwd, 'src/App.hsx'),
    path.join(cwd, 'src/App.jsx'),
    path.join(cwd, 'src/App.tsx'),
    path.join(cwd, 'src/App.js'),
    entryPoint,
  ];
  // Pre-render exists for crawlers, not for the person looking at the page, and
  // `hydra dev` rebuilds on every save. Skipping it in dev is where the loop
  // gets noticeably shorter; `hydra build` still pre-renders.
  // A.2: the default flipped. Pre-rendering is ON for a project that routes by
  // file, because that is the case where it is right and where the reader would
  // expect it; it stays off for a project that does not (nothing to pre-render
  // per route) and for `dev`.
  //
  // The three ways to turn it off, in the order they win:
  //   `"rendering": { "ssg": false }`  — the project
  //   `rendering = "csr"` in a page    — that route only
  //   HYDRA_NO_SSG=1                   — this build
  //
  // SSG does NOT require file-based routing.
  //
  // This used to be `projectWantsSsg && (routesHaveSsg || Boolean(routesTable))`,
  // and with no `src/pages` there is no route table — so a one-page project got
  // no pre-render at all, while `"ssg": true` sat in its config promising one.
  // The build succeeded, the runtime gate passed, and `dist/index.html` shipped
  // `<div id="root"></div>`: a blank page for every crawler, with no message.
  //
  // A project without a route table still has exactly one page — its entry —
  // and that is the most common shape there is (a landing page, a portfolio).
  // The render path for it already existed further down (`if (!routesTable)`);
  // only the gate above stopped it from ever running.
  const projectWantsSsg = config.rendering?.ssg !== false;
  const routesHaveSsg = routesTable
    ? routesTable.routes.some((r) => r.rendering !== 'csr')
    : true; // no table means the entry itself is the single static page
  const ssgWanted =
    projectWantsSsg && routesHaveSsg && !opts.dev && process.env.HYDRA_NO_SSG !== '1';
  // Runtime gate: on by default for a production build, never during `dev`
  // (a browser per rebuild would make the loop unusable), and skippable.
  const gateWanted = !opts.dev && process.env.HYDRA_NO_GATE !== '1';
  // The SERVER BUNDLE is built whenever routing is on, even in `dev` and even
  // when pre-rendering is off, because `hydra dev` / `preview` / `serve` render
  // dynamic routes per REQUEST from it. Tying it to `ssgWanted` meant a project
  // with `"ssg": false` could not server-render a dynamic route at all — the
  // command that exists to render them had no bundle to render from.
  //
  // The PRE-RENDER pass below still uses `ssgWanted`; the two decisions are
  // separate on purpose. One is an artifact the server needs; the other is a
  // build step that writes static HTML.
  const serverBundleWanted = Boolean(routesTable);
  const ssgEntry =
    ssgWanted || serverBundleWanted
      ? ssgEntryCandidates.find((f) => fs.existsSync(f))
      : undefined;

  let ssgPromise = null;
  if (ssgEntry) {
    ssgPromise = buildSsgBundle(
      esbuild,
      cwd,
      pkgRoot,
      ssgEntry,
      { hydra: hydraAlias, server: serverAlias },
      config,
      mode,
      base,
      routesTable,
    )
      .then((result) => ({ result }))
      .catch((err) => ({ err }));
  }

  // 3. Bundle JavaScript via esbuild
  //
  // Tailwind starts here rather than after the bundle. It reads `src/` and
  // `index.html` on its own and never looks at esbuild's output, so the two
  // are independent — and on a Tailwind project the CSS pass was the single
  // longest phase after the bundle. Running them together hides it.
  //
  // Step 5 below still merges Tailwind's CSS with whatever esbuild collected;
  // only the waiting moved, not the order of the output.
  _p = phaseStart();
  // Named for what it does now: the project's CSS pipeline, whichever one it
  // chose. Started here and awaited in step 3 so it overlaps the client bundle.
  const cssPromise = compileCss(cwd, config, { postcss, tailwindcss, autoprefixer })
    .then((out) => ({ out }))
    .catch((err) => ({ err }));

  const clientBuildOptions = {
    entryPoints: [entryPoint],
    // Metafile keys then come back relative to the project, which is what
    // `.hydra/metafile.json` should contain and what the emitted entry name
    // is read from below.
    absWorkingDir: cwd,
    bundle: true,
    minify: true,
    // Sourcemaps are ~900 ms of a production build on this box — the single
    // most expensive option in this call. OFF by default, like every other
    // bundler's production mode: a map carries every line of the application's
    // source in `sourcesContent`, and `dist/` is what gets uploaded. A project
    // that debugs from the deployed source can turn them on with
    // `"build": { "sourcemap": true }`; shipping the source by default is the
    // kind of "helpful" that has to be undone after an audit.
    sourcemap: config.build?.sourcemap === true,
    jsx: 'automatic',
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    // An `outfile` can only ever hold one chunk, so `import("./Page.hyx")` had
    // nowhere to split to and React.lazy had nothing to fetch. An `outdir` plus
    // `splitting` is what makes a dynamic import a real second file on disk.
    outdir: assetsDir,
    splitting: true,
    // Hashed names everywhere: one chunk changing must not invalidate the rest
    // in a browser cache. `entryNames` is read back out of the metafile when
    // index.html is generated - the name is not knowable in advance.
    entryNames: 'index-[hash]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: 'assets/[name]-[hash]',
    // For `format: 'esm'` esbuild would otherwise emit `.mjs`, which no
    // `<script type="module" src>` in the wild is written against.
    outExtension: { '.js': '.js' },
    // Absolute URLs for emitted assets and chunks, rooted at the deployment
    // base. Relative URLs break the moment a component is rendered from a
    // nested route like `/dashboard/settings`.
    //
    // The root is the URL of `assetsDir`, NOT of `base`: esbuild resolves a
    // chunk's URL against `publicPath`, and this call writes into
    // `<outDir>/assets`. With `publicPath: base` a chunk referenced from the
    // entry came out as `/chunks/x-<hash>.js` — one directory short of where it
    // was written (`assets/chunks/…`) — so the browser got a 404 on the entry's
    // first import and nothing mounted, while the build itself reported success.
    publicPath: assetsPublicPath,
    metafile: true,
    plugins: [
      ...(opts.dev ? [reactDevSingletonPlugin(cwd)] : []),
      runtimeSpecifierPlugin({ hydra: hydraAlias, 'hydra/client': clientAlias }),
      createHydraEsbuildPlugin({
        cache: compileCache,
        // The `PUBLIC_` split, enforced where it can actually be enforced: every
        // compiled module in the client graph. A `.hys` that a component imports
        // is caught too, which a `.hyx`-only rule would have missed — and that
        // is exactly the case a secret leaks through.
        onCompiled: (file, code) => {
          const rel = path.relative(cwd, file).split(path.sep).join('/');
          return clientEnvViolations(code).map((v) => ({
            name: v.name,
            text: describeClientEnvViolation(file, rel, v),
          }));
        },
      }),
      // `hydra:routes` ALWAYS resolves, with an empty table when the project has
      // no pages directory. That is what lets the runtime import it statically:
      // a synchronous table is required for the client's first paint to match
      // the pre-rendered HTML, and a conditional module would mean a lazy path
      // that renders nothing once and then fills in — a hydration mismatch on
      // every page that was correctly pre-rendered.
      // `split: true` for the CLIENT bundle: each page becomes its own chunk so
      // the initial download does not grow with the number of routes. The
      // server bundle keeps static imports, because it renders synchronously.
      routesEsbuildPlugin(routesTable || EMPTY_ROUTES, { base, cwd, split: true }),
    ],
    // The runtime file lives in this package, but it imports 'react' and
    // 'react-dom/client'. esbuild resolves those relative to the IMPORTING
    // file, so it looked inside the toolchain's own node_modules — where React
    // usually is not — and failed with a bare "Could not resolve
    // react-dom/client". nodePaths makes the project's own node_modules
    // available too, which is where the app's React actually lives.
    nodePaths: [
      path.join(cwd, 'node_modules'),
      path.join(pkgRoot, 'node_modules'),
    ],
    resolveExtensions: ['.hyx', '.hys', '.hsx', '.hs', '.mjs', '.js', '.jsx', '.ts', '.tsx', '.json'],
    // tsconfig `paths` first so a project that declares its own `@` mapping
    // wins, then the built-ins: the two runtime specifiers are the compiler's
    // contract and must never be shadowed.
    alias: {
      ...tsconfigAliases(cwd),
      '@': path.resolve(cwd, 'src'),
      // NO alias for `hydra` itself. esbuild applies `alias` BEFORE plugins and
      // matches a prefix per path segment, so an alias for `hydra` answers
      // `hydra/server` too and rewrites it to `<hydra.ts>/server` — it never
      // reaches `runtimeSpecifierPlugin`, which is the thing that must decide.
      // All three specifiers are the plugin's job now, exactly.
    },
    loader: {
      ...ASSET_LOADERS,
      // Published packages ship untranspiled JSX inside `.js` files often
      // enough that it cannot be treated as an error. The `jsx` loader only
      // looks for JSX, so a plain `.js` file still goes through untouched.
      // `compiler.jsxInJs: false` in hydraconfig turns it off.
      ...(config.compiler?.jsxInJs === false ? {} : { '.js': 'jsx' }),
      // There is deliberately no `.css` entry. A `.css: 'empty'` loader used to
      // be here, which silently deleted every stylesheet a library shipped
      // (`import "some-lib/style.css"` produced a build with no styles and no
      // warning). esbuild collects that CSS into a bundle now, and it is merged
      // into assets/index.css below.
    },
    define: envDefines(mode, base),
  };

  let clientResult;
  if (opts.dev) {
    // Incremental in dev: the context is created once and every later save is
    // a rebuild(), which reuses the parsed graph of every unchanged file.
    //
    // Reused only while it still describes THIS build. The context freezes its
    // `define` map at creation, and `PUBLIC_*` values are defines — so a `.env`
    // edit would rebuild every module against the old values and the page would
    // keep showing them, with the build reporting success. That is why the
    // defines are compared and the context dropped when they moved.
    const defineKey = JSON.stringify(clientBuildOptions.define);
    try {
      if (!devEsbuildContext || devEsbuildDefineKey !== defineKey) {
        if (devEsbuildContext) {
          try { await devEsbuildContext.dispose(); } catch {}
        }
        devEsbuildContext = await esbuild.context(clientBuildOptions);
        devEsbuildDefineKey = defineKey;
      }
      clientResult = await devEsbuildContext.rebuild();
    } catch (err) {
      // A context that failed to create (or failed mid-rebuild) is not
      // reusable; drop it so the next save starts clean instead of throwing
      // the same error for the rest of the session.
      if (devEsbuildContext) {
        try { await devEsbuildContext.dispose(); } catch {}
      }
      devEsbuildContext = null;
      devEsbuildDefineKey = null;
      throw new Error(explainClientBuildError(err, cwd));
    }
  } else {
    // A failure here is rewritten in the project's terms before it propagates,
    // because the raw one names the symptom (`Could not resolve "node:fs"`).
    clientResult = await esbuild.build(clientBuildOptions).catch((err) => {
      throw new Error(explainClientBuildError(err, cwd));
    });
  }

  phase('2. esbuild client bundle', _p);

  const metafile = clientResult.metafile;

  // 4. Build metadata for `hydra analyze` and `hydra explain`.
  //
  // Stored under `.hydra/`, NOT inside `dist/`. This file lists every module in
  // the bundle, its byte count and its imports — everything a visitor would
  // need to plan against the build — so it is private build state, and `dist/`
  // is what gets uploaded to a host. Keeping it out of `dist` means a misconfigured
  // static host cannot serve it, and `hydra analyze` no longer depends on a
  // dotfile guard to stay quiet.
  //
  // Written only here, immediately after a build that returned, so a failed
  // client build can never leave behind a metafile describing output that is
  // not on disk. The contents are esbuild's metafile verbatim - {inputs,
  // outputs} and nothing else - because `hydra analyze` parses it as such.
  fs.mkdirSync(path.join(cwd, '.hydra'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.hydra', 'metafile.json'), JSON.stringify(metafile));

  // The one output that is an entry point: its name carries a hash, so
  // index.html can only be pointed at it after the fact.
  //
  // At most one output can BE the entry, but "first key that has an entryPoint"
  // is not the same test. With splitting on, esbuild also marks a dynamic import
  // that resolves to a static path (`import("./Item.hyx")` in a lazy loader) as an
  // entryPoint, and `Object.keys` is in key order — `assets/chunks/…` sorts before
  // `assets/index-…`. index.html then pointed at a random COMPONENT chunk instead
  // of the app, so the page loaded a module that renders nothing: measured, a
  // 235-chunk build whose entry script was `chunks/TextPressure-*.js`.
  //
  // The entry is the output whose path matches the configured `entryNames`
  // pattern; fall back to the shallowest key, which is the one directly under
  // `assets/`. If two of them still exist the build is ambiguous and says so
  // rather than picking silently.
  const chunkCandidates = Object.keys(metafile.outputs).filter(
    (k) => metafile.outputs[k].entryPoint && k.endsWith('.js'),
  );
  const entryOutKey = chunkCandidates.find((k) => k.includes(assetsDir + path.sep))
    ?? chunkCandidates
      .slice()
      .sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b))[0];
  if (!entryOutKey) {
    throw new Error('[hydra] The client build produced no JavaScript entry chunk');
  }
  const entryUrl = outputUrl(cwd, outDir, base, entryOutKey);

  // 4a. `<link rel="modulepreload">` for what the entry must fetch before it
  // can run.
  //
  // The entry imports the shared chunk (React, the runtime, every layout) and
  // then, on a split build, `Router` dynamically imports the route's own
  // chunk. Without a preload the browser only learns about the shared chunk
  // after downloading and parsing the entry: two serial round trips before a
  // single line of the page executes. Both URLs are known here, at build time,
  // and a preload starts them in parallel with the entry.
  //
  // A route chunk is preloaded per PAGE, not globally: preloading every route's
  // chunk on every page would download the whole site for one visit.
  const entryImports = (metafile.outputs[entryOutKey].imports || [])
    .filter((i) => i.kind === 'import-statement')
    .map((i) => outputUrl(cwd, outDir, base, i.path));
  const chunkUrlByFile = new Map();
  for (const [key, out] of Object.entries(metafile.outputs)) {
    if (!key.endsWith('.js') || key === entryOutKey || !out.entryPoint) continue;
    const rel = path.relative(cwd, path.resolve(cwd, out.entryPoint)).split(path.sep).join('/');
    chunkUrlByFile.set(rel, outputUrl(cwd, outDir, base, key));
  }
  const modulepreloads = (urls) => {
    const seen = [...new Set(urls.filter(Boolean))];
    if (seen.length === 0) return '';
    return seen.map((u) => `<link rel="modulepreload" crossorigin href="${u}">`).join('\n    ');
  };
  /** Head tags for one page: the shared chunk plus (when it has one) its route chunk. */
  const preloadTagsFor = (routeFile) => {
    const rel = routeFile
      ? path.relative(cwd, path.join(pagesDir, String(routeFile))).split(path.sep).join('/')
      : null;
    return modulepreloads([...entryImports, rel ? chunkUrlByFile.get(rel) : null]);
  };
  const injectIntoHead = (html, tags) =>
    !tags || html.includes('rel="modulepreload"')
      ? html
      : html.includes('</head>')
        ? html.replace('</head>', () => `  ${tags}\n  </head>`)
        : html;
  const indexRouteFile = routesTable?.routes.find((r) => r.pattern === '/')?.file || null;
  if (chunkCandidates.length > 1) {
    const others = chunkCandidates.filter((k) => k !== entryOutKey);
    console.warn(
      `[hydra] ${chunkCandidates.length} entry chunks in the metafile; index.html uses ${path.basename(entryOutKey)} and leaves ${others.length} to dynamic import (e.g. ${path.basename(others[0])})`,
    );
  }

  // 4b. Bundle budget: `budget: {entry, chunks, total}` in hydraconfig.json.
  //
  // Checked in the BUILD, not in `hydra analyze`: the numbers exist here, the
  // build is what CI already runs, and a budget that only fails when someone
  // remembers to run a second command is a budget that drifts. An exceeded
  // budget fails the build with the number and the limit, because "the bundle
  // got bigger" without a figure is not actionable.
  // 4a-bis. veil() and source maps cancel each other out.
  //
  // `veil()` exists so a literal is not greppable in the bundle. A source map
  // carries the original text back, so shipping both is not "slightly weaker",
  // it is the whole feature undone by a file next to it. This refuses rather
  // than warns: a warning in a build log is a warning nobody reads, and the
  // person who turned on sourcemaps for a crash report has no way to know it
  // un-veiled their values.
  //
  // Checked here, against what was actually emitted, rather than by scanning
  // sources: a `.hys` compiled to the server half may veil values that never
  // reach the client, and those are not at risk.
  if (config.build?.sourcemap === true) {
    const veiled = veilSourcesIn(config, cwd);
    if (veiled.length > 0) {
      throw new Error(
        `[hydra] these files use veil() but the build ships source maps:\n  ${veiled.join(
          '\n  ',
        )}\n` +
          'A source map carries the original text, so the veiled values would be readable in it.\n' +
          'Turn off "build.sourcemap" for this build, or take the value out of veil().',
      );
    }
  }

  const budget = config.budget && typeof config.budget === 'object' ? config.budget : null;
  if (budget) {
    const jsOutputs = Object.entries(metafile.outputs).filter(([k]) => k.endsWith('.js'));
    const kb = (bytes) => Math.round((bytes / 1024) * 10) / 10;
    const entryKb = kb(metafile.outputs[entryOutKey].bytes);
    const totalKb = kb(jsOutputs.reduce((sum, [, out]) => sum + (out.bytes || 0), 0));
    const chunkCount = jsOutputs.length;
    const over = [];
    const check = (label, value, limit, unit) => {
      const n = typeof limit === 'string' ? parseFloat(limit) : limit;
      if (typeof n === 'number' && Number.isFinite(n) && value > n) {
        over.push(`${label} is ${value}${unit}, over the ${n}${unit} budget`);
      }
    };
    check('entry chunk', entryKb, budget.entry, ' KB');
    check('javascript total', totalKb, budget.total, ' KB');
    check('chunk count', chunkCount, budget.chunks, '');
    console.log(`[hydra] budget: entry ${entryKb} KB, js ${totalKb} KB across ${chunkCount} chunk(s)`);
    if (over.length > 0) {
      throw new Error(
        `[hydra] bundle budget exceeded:\n  ${over.join('\n  ')}\n` +
          '  Raise the numbers in hydraconfig.json "budget" if the growth is intended.',
      );
    }
  }

  // 5. One stylesheet out: Tailwind, then every stylesheet the module graph
  // imported, merged into assets/index.css.
  //
  // Tailwind comes first because src/index.css is imported first by the entry
  // (its preflight has to sit under the library rules, exactly as it would if
  // the import order decided the order), and the libraries follow.
  const cssParts = [];
  _p = phaseStart();
  const cssOutcome = await cssPromise;
  // A stylesheet that fails to process kills the build — but only here, after
  // the bundle is on disk, and with the same error it would have had earlier.
  if (cssOutcome.err) throw cssOutcome.err;
  const pipelineCss = cssOutcome.out ? cssOutcome.out.css : null;
  if (cssOutcome.out && cssOutcome.out.pipeline) {
    const p = cssOutcome.out.pipeline;
    const label =
      p.kind === 'tailwind'
        ? `tailwind (${p.source})`
        : p.kind === 'postcss-config'
          ? `postcss (${p.source})`
          : p.kind === 'styling-list'
            ? `plugins (${p.plugins.join(', ')})`
            : p.kind === 'plain'
              ? 'plain postcss'
              : 'copied unprocessed';
    console.log(`[hydra] styling: ${label}`);
  }
  phase('3. css pipeline (overlapped)', _p);
  _p = phaseStart();
  if (pipelineCss !== null) cssParts.push(pipelineCss);

  const cssKeys = Object.keys(metafile.outputs).filter((k) => k.endsWith('.css'));
  const entryCssKey = metafile.outputs[entryOutKey].cssBundle;
  const coveredInputs = new Set(
    Object.keys((entryCssKey && metafile.outputs[entryCssKey]?.inputs) || {}),
  );
  for (const key of cssKeys) {
    const contents = fs.readFileSync(outputPath(cwd, key), 'utf8');
    if (key === entryCssKey) {
      cssParts.push(contents);
      continue;
    }
    // esbuild hoists everything reachable into the entry's CSS bundle, but
    // "reachable" is its judgement, not ours. Anything a chunk carries that the
    // entry bundle does not is appended here rather than dropped on the floor -
    // a missing stylesheet is the failure mode this whole section exists to
    // prevent.
    const uncovered = Object.keys(metafile.outputs[key].inputs || {})
      .filter((input) => !coveredInputs.has(input));
    if (uncovered.length > 0) cssParts.push(contents);
  }

  // The stylesheet's filename carries the same content hash the JS entry does.
  //
  // Without it there were two cache strategies in one build: `index-ABC.js` can
  // be cached forever (its name changes when it changes), while `index.css` can
  // be cached for zero seconds, because its name never does. Every deploy then
  // invalidated the CSS for every visitor, and — the worse half — a CDN holding
  // the old `/assets/index.css` served it beside new HTML, so the layout was
  // the previous release's.
  const cssOutPath = path.join(assetsDir, `index-${shortHash(cssParts.join('\n'))}.css`);
  const wroteCss = cssParts.length > 0;
  if (wroteCss) {
    let css = cssParts.join('\n');
    if (mode === 'production') {
      // The JS is minified; leaving the CSS pretty would be half a production
      // build. esbuild's CSS parser is already loaded, so this costs nothing.
      css = (await esbuild.transform(css, { loader: 'css', minify: true })).code;
    }
    fs.writeFileSync(cssOutPath, css, 'utf8');
  }
  /** `/assets/index-<hash>.css`, resolved against `base`, or null. */
  const cssUrl = wroteCss
    ? assetsPublicPath + path.basename(cssOutPath)
    : null;
  // Every esbuild CSS bundle is now merged into the file above. Leaving them
  // would ship the same rules twice, and nothing references the copies: CSS
  // outputs are never imported by the JS. The sidecar maps go with them, or
  // dist keeps a sourcemap for a file that is not there.
  for (const key of cssKeys) {
    fs.rmSync(outputPath(cwd, key), { force: true });
    fs.rmSync(outputPath(cwd, key) + '.map', { force: true });
  }

  phase('4. css merge', _p);

  // 6. Generate dist/index.html
  const htmlInPath = path.join(cwd, 'index.html');
  const htmlOutPath = path.join(outDir, 'index.html');
  if (fs.existsSync(htmlInPath)) {
    let html = fs.readFileSync(htmlInPath, 'utf8');

    // Replace the source entry with the bundle esbuild actually wrote.
    const scriptTag = `<script type="module" crossorigin src="${entryUrl}"></script>`;
    const entrySrc = path.relative(cwd, entryPoint).split(path.sep).join('/');
    let replaced = false;
    for (const candidate of [entrySrc, './' + entrySrc, base + entrySrc]) {
      const re = new RegExp(
        `<script[^>]*src=["'][^"']*${escapeRegExp(candidate)}["'][^>]*>\\s*</script>`,
        'i',
      );
      if (re.test(html)) {
        html = html.replace(re, () => scriptTag);
        replaced = true;
        break;
      }
    }
    // No tag pointing at the entry (an inline bootstrap, a template that
    // forgot it): inject one rather than ship a page with no bundle.
    if (!replaced) {
      if (html.includes('</body>')) html = html.replace('</body>', `  ${scriptTag}\n  </body>`);
      else html += `\n${scriptTag}\n`;
    }

    if (cssUrl && !/assets\/index-[^"']*\.css/.test(html)) {
      html = html.replace('</head>', `  <link rel="stylesheet" crossorigin href="${cssUrl}">\n  </head>`);
    }
    // The root page's own chunk is preloaded here; a pre-render that overwrites
    // this file re-injects the same tags from the same map.
    html = injectIntoHead(html, preloadTagsFor(indexRouteFile));
    fs.writeFileSync(htmlOutPath, html, 'utf8');
  }

  // 7. Copy public/ directory
  //
  // `public/index.html` would be copied here and then immediately overwritten
  // by the build's own `index.html` (step 6 already ran), and by every
  // pre-rendered route after that. That is not a merge, it is a silent
  // deletion of the author's file, so it is reported instead of performed.
  const publicDir = path.join(cwd, 'public');
  if (fs.existsSync(publicDir)) {
    const shadowed = ['index.html', '404.html'].filter((f) => fs.existsSync(path.join(publicDir, f)));
    for (const f of shadowed) {
      console.warn(
        `[hydra] public/${f} is ignored: the build generates that file. ` +
          `Edit the project's own \`${f}\` instead (or a page's route for 404).`,
      );
    }
    copyDirRecursive(publicDir, outDir, {
      skip: new Set(shadowed.map((f) => path.join(publicDir, f))),
    });
  }

  // 8. SSG Pre-rendering (default true for SEO)
  //
  // The bundle was already built in the background (see the ssgPromise set up
  // before the client bundle); this step only awaits it and renders. A failure
  // in the background build surfaces here, where it has always been reported.
  _p = phaseStart();
  if (ssgPromise) {
    {
      try {
        const reactPath = resolvePkg('react', cwd);

        let _s = phaseStart();
        const ssgOutcome = await ssgPromise;
        if (ssgOutcome.err) throw ssgOutcome.err;
        const ssgCode = ssgOutcome.result.code;

        phase('5a. ssg bundle (esbuild)', _s);
        _s = phaseStart();
        // Run SSR execution in a safe context
        setupSSRGlobals();

        // Written to disk inside the project and loaded with a require rooted
        // at that file, so every `require("react")` in the bundle resolves
        // against the project's own node_modules. Loading from a `data:` URL
        // or as ESM gives the module no require at all and the pre-render dies
        // with "Dynamic require of react is not supported" — after a client
        // build that had already succeeded.
        const ssgOut = path.join(outDir, '.hydra-ssg.cjs');
        fs.writeFileSync(ssgOut, ssgCode, 'utf8');
        let ssgMod;
        try {
          const requireFromOut = createRequire(pathToFileURL(ssgOut).href);
          ssgMod = requireFromOut(ssgOut);
        } finally {
          // Pre-render is a build step, not an artifact: never ship the bundle
          // in `dist/`. It IS kept in `.hydra/`, which is gitignored and is what
          // the dev/preview/serve commands render dynamic routes from. A server
          // needs it per request; a deploy to a CDN must not have it.
          try { fs.rmSync(ssgOut, { force: true }); } catch {}
        }
        // The server's copy, written next to the route table it belongs to.
        try {
          const serverDir = path.join(cwd, '.hydra');
          fs.mkdirSync(serverDir, { recursive: true });
          fs.writeFileSync(path.join(cwd, SERVER_BUNDLE), ssgCode, 'utf8');
        } catch (err) {
          console.error(`[hydra] could not write the server bundle: ${err.message}`);
        }

        phase('5b. ssg load bundle', _s);
        _s = phaseStart();
        const reactDomServerPath = resolvePkg('react-dom/server', cwd);
        const { renderToString } = await import(pathToFileURL(reactDomServerPath).href);
        const reactMod = await import(pathToFileURL(reactPath).href);
        const React = reactMod.default || reactMod;

        phase('5c. ssg import react', _s);
        _s = phaseStart();

        // One page of HTML per static route. A route with a parameter has no
        // single URL to render, so it is skipped and SAID OUT LOUD: a project
        // that ships a `/blog/:slug` and finds an empty shell in the served HTML
        // has to be able to read why, not infer it.
        /**
         * `/blog/:slug` + `{slug: "hello"}` -> `/blog/hello`. Null when a
         * parameter is unfilled, so a half-specified entry is reported rather
         * than silently written to a path with a literal `:slug` in it.
         */
        const fillPattern = (pattern, params) => {
          let ok = true;
          const url = pattern.replace(/:([A-Za-z_$][\w$]*)/g, (_, name) => {
            const v = params[name];
            if (v === undefined || v === null) {
              ok = false;
              return '';
            }
            return String(v);
          });
          // A catch-all consumes the rest of the path; `[...rest]` in a pattern
          // is spelled `*` by the router's own matcher.
          const withRest = params.rest !== undefined && url.includes('*');
          const final = withRest
            ? url.replace('*', [].concat(params.rest).join('/'))
            : url;
          if (final.includes('*')) ok = false;
          return ok ? final.replace(/\/{2,}/g, '/') : null;
        };

        const preRenderable = routesTable
          ? routesTable.routes.filter(
              (r) => !r.hasParams && r.rendering !== 'csr' && r.rendering !== 'ssr',
            )
          : [];
        const csrRoutes = routesTable ? routesTable.routes.filter((r) => r.rendering === 'csr') : [];
        // `rendering = "ssr"` means exactly one thing: do NOT write a file for
        // this route, render it per request instead. The scanner accepted the
        // value and the build ignored it, so a page that asked to be dynamic
        // shipped as static HTML — a promise the schema made and the build
        // broke silently.
        const ssrRoutes = routesTable ? routesTable.routes.filter((r) => r.rendering === 'ssr') : [];
        const staticRoutes = preRenderable;
        const dynamicRoutes = routesTable ? routesTable.routes.filter((r) => r.hasParams) : [];

        // The SOURCE template, not the emitted file.
        //
        // `dist/index.html` is written by the client build with the bundle tag
        // already in it, and using it here meant the first render replaced its
        // `<div id="root">` while every later route got a template whose root was
        // no longer empty — so `inject` matched nothing and those pages shipped
        // an EMPTY root with correct data inlined beside it. Re-reading the
        // project's own `index.html` is what makes every route start from the
        // same blank template.
        const sourceHtml = fs.existsSync(htmlInPath) ? fs.readFileSync(htmlInPath, 'utf8') : null;
        // The bundle tag the client build computed, so the pre-rendered pages
        // point at the same entry as `dist/index.html` does.
        const entryTag = (() => {
          if (!sourceHtml) return '';
          const m = /<script[^>]*src=["']([^"']*assets\/index-[^"']+)["'][^>]*><\/script>/i.exec(
            fs.existsSync(htmlOutPath) ? fs.readFileSync(htmlOutPath, 'utf8') : '',
          );
          return m ? m[0] : '';
        })();
        // The stylesheet tag the client build computed. Without it every
        // pre-rendered page shipped with NO stylesheet at all: the tag was
        // injected into `dist/index.html` by the client step, and SSG then wrote
        // that file again from the SOURCE template, which has no tag because the
        // source cannot know the content hash. The first page had styles, and
        // every route after it did not — which is the kind of bug that survives
        // a build because the markup is correct.
        const cssTag = (() => {
          if (!fs.existsSync(htmlOutPath)) return '';
          const built = fs.readFileSync(htmlOutPath, 'utf8');
          const m = /<link[^>]*href=["']([^"']*assets\/index-[^"']+\.css)["'][^>]*>/i.exec(built);
          return m ? m[0] : '';
        })();
        const withBundle = (html, pageFile = null) => {
          if (!entryTag && !cssTag) return html;
          // The source template points at `src/main.hyx`; swap in the real bundle.
          const src = path.relative(cwd, entryPoint).split(path.sep).join('/');
          const re = new RegExp(
            `<script[^>]*src=["'][^"']*${escapeRegExp(src)}["'][^>]*>\\s*</script>`,
            'i',
          );
          let out = html;
          if (entryTag) {
            out = re.test(out)
              ? out.replace(re, () => entryTag)
              : out.includes('</body>')
                ? out.replace('</body>', `  ${entryTag}\n  </body>`)
                : out + entryTag;
          }
          // The stylesheet goes with it, for the same reason: the source
          // template cannot name a hashed file.
          if (cssTag && !/assets\/index-[^"']*\.css/.test(out)) {
            out = out.includes('</head>')
              ? out.replace('</head>', `  ${cssTag}\n  </head>`)
              : out;
          }
          return injectIntoHead(out, preloadTagsFor(pageFile));
        };
        const inject = (html, rendered) =>
          html.replace(/<div\s+id=["']root["']\s*>\s*<\/div>/i, `<div id="root">${rendered}</div>`);

        /** `/about` -> `dist/about/index.html`; `/` -> `dist/index.html`. */
        const htmlPathForPattern = (pattern) => {
          if (pattern === '/') return htmlOutPath;
          const slug = pattern.replace(/^\/+|\/+$/g, '');
          if (!slug) return htmlOutPath;
          const dir = path.join(outDir, ...slug.split('/'));
          fs.mkdirSync(dir, { recursive: true });
          return path.join(dir, 'index.html');
        };

        /**
         * Expand the static routes with the ones a page opted into.
         *
         * A route with a parameter has no single URL, so it used to be left to
         * the server — correct for a static deploy and useless for the thing SSG
         * is FOR: a crawler asking for `/blog/hello`. `staticParamsFor` asks the
         * page's own `.server.hys` for the instances it knows, and each one is
         * rendered like any other static route.
         *
         * `[]` means "none, render per request" and is honoured; `null` means the
         * page did not opt in and the route stays dynamic with a note. The
         * difference matters: a dashboard must not be prerendered, and a blog
         * must not be silently skipped.
         */
        const expandedRoutes = [];
        const dynamicWithoutParams = [];
        if (routesTable) {
          for (const route of preRenderable) expandedRoutes.push({ ...route, params: {} });
          if (typeof ssgMod.staticParamsFor === 'function') {
            for (const route of dynamicRoutes) {
            if (route.rendering === 'ssr' || route.rendering === 'csr') continue;
            let list;
            try {
              list = await ssgMod.staticParamsFor(route.pattern);
            } catch (err) {
              console.error(
                `[hydra] SSG: static_params() for ${route.pattern} failed: ${err.message || err}`,
              );
              continue;
            }
            if (list === null) {
              dynamicWithoutParams.push(route.pattern);
              continue;
            }
            for (const params of list) {
              if (!params || typeof params !== 'object') continue;
              const url = fillPattern(route.pattern, params);
              if (!url) {
                console.error(
                  `[hydra] SSG: static_params() for ${route.pattern} returned ${JSON.stringify(params)}, ` +
                    'which does not fill every parameter; skipped',
                );
                continue;
              }
              expandedRoutes.push({ ...route, params, url });
            }
          }
        }
      }

        let renderedCount = 0;
        // Routes a loader refused at build time. Collected so the build can say
        // which pages are served per request instead of shipping a static copy
        // of something that was never static.
        const leftByLoader = [];
        // Every URL the build actually wrote a file for. The sitemap is built
        // from this and not from the route table, so it cannot list a page that
        // was skipped.
        const writtenUrls = [];
        // `rendering.ssg: false` used to be documented and ignored: the SSG
        // BUNDLE was gated on it, but the pre-render pass that USES the bundle
        // was not, so a project that asked for no pre-rendering got a static
        // HTML file for every route anyway. The bundle is still built when the
        // server needs it; this is the pass that writes files.
        if (projectWantsSsg && sourceHtml && routesTable && expandedRoutes.length > 0 && typeof ssgMod.renderFor === 'function') {
          for (const route of expandedRoutes) {
            try {
              // Always `{ render, withRequest, data }`. There is no fallback to
              // the raw return value: an earlier version fell back when the
              // element was null, which handed React the wrapper object and
              // produced "Objects are not valid as a React child" instead of the
              // reason.
              //
              // The render itself runs INSIDE `withRequest`, which is what puts
              // the loader's data in this request's async context. Outside it,
              // `Router` sees no seed and renders the route as if it were the
              // browser's first paint — an empty shell with correct data beside
              // it.
              // A `generateStaticParams` entry renders its OWN url with its own
              // params; a plain static route is the pattern with an empty map.
              const renderUrl = route.url || route.pattern;
              const out = await ssgMod.renderFor(route.pattern, route.params || {}, renderUrl);
              // A loader that REDIRECTS or REFUSES at build time is saying this
              // URL belongs to a visitor, not to a file. Writing the HTML anyway
              // shipped a static copy of a guarded page that then bypassed its
              // own loader: `/dashboard` was readable from dist/ by anyone,
              // logged in or not, while the same route refused the request by
              // hand. A page that wants a static shell for the logged-out case
              // renders it itself; a redirect is not a page.
              const buildIntent = httpIntent(out && out.data);
              if (buildIntent) {
                leftByLoader.push(
                  `${route.pattern} (${
                    buildIntent.kind === 'redirect' ? `redirect ${buildIntent.location}` : `status ${buildIntent.status}`
                  })`,
                );
                continue;
              }
              if (!out || typeof out.withRequest !== 'function') {
                console.warn(`[hydra] SSG: ${route.pattern} (src/pages/${route.file}) exports no component; skipped`);
                continue;
              }
              const rendered = out.withRequest(() => {
                const element = out.render();
                return element ? renderToString(element) : null;
              });
              if (rendered === null) {
                console.warn(`[hydra] SSG: ${route.pattern} (src/pages/${route.file}) exports no component; skipped`);
                continue;
              }
              // The loader's result travels with the HTML so the client's first
              // paint has the same data the server rendered from. Without it the
              // client fetches again and the two frames disagree — React says so
              // as a hydration mismatch, which is how this was found.
              //
              // `meta` goes in AFTER that, on the whole document: the page's own
              // `<title>` replaces the shell's, so a crawler and a tab read the
              // route rather than the app. It is read from the scanner's table —
              // the same source the client's route table is generated from — so
              // the static HTML and a later client navigation cannot disagree.
              // A page that exports `metadata(event)` gets a title built from
              // its data. This is what makes a per-slug title possible at all:
              // the static `meta = {...}` dict is one dict for the whole route,
              // so `/blog/hello` and `/blog/world` could only ever share a
              // title. The merge order is deliberate — the dynamic result wins
              // over the static dict, because a function that ran with the
              // request knows more than a literal that did not.
              let routeMeta = route.meta;
              if (typeof ssgMod.metadataFor === 'function') {
                try {
                  const dynamicMeta = await ssgMod.metadataFor(
                    route.pattern,
                    route.params || {},
                    renderUrl,
                  );
                  if (dynamicMeta) {
                    routeMeta = { ...(routeMeta || {}), ...validateRichMeta(dynamicMeta, `metadata() for ${route.pattern}`) };
                  }
                } catch (err) {
                  // A metadata function that throws must not cost the page its
                  // HTML. Named, and the static dict still applies.
                  console.error(`[hydra] SSG: ${route.pattern}: ${err.message || err}`);
                }
              }
              const html = applyMeta(
                injectData(
                  withBundle(inject(sourceHtml, rendered), route.file),
                  dataTag(route.pattern, route.pattern, out && out.data),
                ),
                routeMeta,
              );
              fs.writeFileSync(htmlPathForPattern(renderUrl), html, 'utf8');
              writtenUrls.push(renderUrl);
              renderedCount += 1;
            } catch (err) {
              // One page that throws must not cost the other pages their HTML.
              console.error(`[hydra] SSG: ${route.pattern} failed to pre-render: ${err.message || err}`);
            }
          }
          console.log(
            `[hydra] SSG: pre-rendered ${renderedCount}/${expandedRoutes.length} static route(s) into ${path.relative(cwd, outDir)}/`,
          );
          if (dynamicWithoutParams.length > 0) {
            // Said out loud rather than inferred: a project that ships a
            // `/blog/:slug` and finds a shell in the HTML has to be able to read
            // WHY, and the fix (export static_params) named where they will look.
            console.log(
              `[hydra] SSG: left dynamic (no static_params export): ${dynamicWithoutParams.join(', ')}`,
            );
          }
          if (leftByLoader.length > 0) {
            // Not a warning, and not silence: this is the one case where the
            // build deliberately writes NO file for a route it scanned, and the
            // consequence (served per request; 404 on a static host) has to be
            // readable in the log rather than discovered by a visitor.
            console.log(
              `[hydra] SSG: not pre-rendered, loader refuses at build time: ${leftByLoader.join(', ')}`,
            );
          }
          // A STATIC host has no router: Netlify, Cloudflare Pages, GitHub
          // Pages and nginx all look for `404.html` when nothing matches. The
          // project's `_404` existed but only ever reached the browser through
          // React, so a static deploy answered 404 with the host's own page
          // while the app's design sat unused in the bundle.
          if (typeof ssgMod.renderNotFound === 'function') {
            try {
              const element = ssgMod.renderNotFound('/__404');
              if (element) {
                const rendered = renderToString(element);
                if (typeof ssgMod.__clear_seed === 'function') ssgMod.__clear_seed();
                const html = applyMeta(withBundle(inject(sourceHtml, rendered)), {
                  title: 'Not found',
                });
                fs.writeFileSync(path.join(outDir, '404.html'), html, 'utf8');
                console.log(`[hydra] SSG: wrote 404.html for static hosts`);
              }
            } catch (err) {
              console.error(`[hydra] SSG: could not render the 404 page: ${err.message || err}`);
            }
          }
          if (csrRoutes.length > 0) {
            console.log(
              `[hydra] render: ${csrRoutes.length} route(s) marked csr and left to the client ` +
                `(${csrRoutes.map((r) => r.pattern).join(', ')})`,
            );
          }
          // `site` is the one input a sitemap needs and the one thing the build
          // cannot guess. Present, the two files are written from what was
          // actually produced; absent, neither is — a sitemap of
          // `http://localhost/...` is worse than nothing, because a crawler
          // believes it.
          // Typed routes: `.hydra/types/routes.d.ts`, regenerated with the build
          // because the route table is the build's own output.
          try {
            const typesDir = path.join(outDir, 'types');
            fs.mkdirSync(typesDir, { recursive: true });
            fs.writeFileSync(
              path.join(typesDir, 'routes.d.ts'),
              routeTypes(routesTable ? routesTable.routes : []),
              'utf8',
            );
            console.log(`[hydra] types: ${path.relative(cwd, path.join(typesDir, 'routes.d.ts'))}`);
          } catch (e) {
            console.warn(`[hydra] types: could not write route declarations: ${e.message}`);
          }

          if (config.site) {
            const count = writeSitemapAndRobots(outDir, config.site, writtenUrls);
            if (count > 0) {
              console.log(`[hydra] sitemap: ${count} URL(s) from ${writtenUrls.length} written page(s)`);
            }
          }

          // Source-level checks, once the artifact exists: what the HTML points
          // at, which strings are translatable, and which component nothing can
          // reach. All three are warnings — a build that refuses to finish over
          // an unused file is a build people learn to bypass — except a missing
          // translation key, which is a rendered key in front of a visitor and
          // therefore an error when a catalog is declared.
          try {
            const links = checkLinks(outDir, normalizeBase(config.base || '/'));
            if (links.broken.length > 0) {
              console.warn(`[hydra] links: ${links.broken.length} internal link(s) point at nothing`);
              for (const b of links.broken.slice(0, 5)) console.warn(`  ${b.page}: ${b.href}`);
            } else if (links.checked > 0) {
              console.log(`[hydra] links: ${links.checked} internal reference(s), all resolve`);
            }
          } catch (e) {
            console.warn(`[hydra] links: check could not run: ${e.message}`);
          }

          try {
            const i18n = extractI18n(cwd);
            if (i18n.keys.length > 0) {
              fs.writeFileSync(
                path.join(outDir, '.hydra-i18n.json'),
                JSON.stringify({ keys: i18n.keys, usedIn: i18n.usedIn }, null, 2),
              );
              const catalogPath = config.i18n && typeof config.i18n.catalog === 'string'
                ? path.resolve(cwd, config.i18n.catalog)
                : null;
              if (catalogPath && fs.existsSync(catalogPath)) {
                let catalog = {};
                try {
                  catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
                } catch (e) {
                  throw new Error(`[hydra] i18n: ${config.i18n.catalog} is not valid JSON — ${e.message}`);
                }
                const missing = i18n.keys.filter((k) => !Object.prototype.hasOwnProperty.call(catalog, k));
                if (missing.length > 0) {
                  throw new Error(
                    `[hydra] i18n: ${missing.length} key(s) used in source are missing from ${config.i18n.catalog}:\n  ${missing.slice(0, 10).join('\n  ')}`,
                  );
                }
                console.log(`[hydra] i18n: ${i18n.keys.length} key(s), all present in the catalog`);
              } else {
                console.log(`[hydra] i18n: ${i18n.keys.length} key(s) extracted to dist/.hydra-i18n.json`);
              }
            }
          } catch (e) {
            if (String(e && e.message).includes('i18n:')) throw e;
            console.warn(`[hydra] i18n: extraction could not run: ${e.message}`);
          }

          try {
            const entryList = config.entries && typeof config.entries === 'object'
              ? Object.values(config.entries).map(String)
              : ['src/main.hyx'];
            const dead = findDeadComponents(cwd, routesTable ? routesTable.routes : [], entryList);
            if (dead.length > 0) {
              console.warn(`[hydra] dead code: ${dead.length} component(s) nothing imports: ${dead.slice(0, 5).join(', ')}${dead.length > 5 ? ', …' : ''}`);
            }
          } catch (e) {
            console.warn(`[hydra] dead code: check could not run: ${e.message}`);
          }
          if (ssrRoutes.length > 0) {
            console.log(
              `[hydra] render: ${ssrRoutes.length} route(s) marked ssr, rendered per request ` +
                `(${ssrRoutes.map((r) => r.pattern).join(', ')})`,
            );
          }
          if (dynamicRoutes.length > 0) {
            console.log(
              `[hydra] SSG: ${dynamicRoutes.length} dynamic route(s) left as the client shell ` +
                `(${dynamicRoutes.map((r) => r.pattern).join(', ')}) — a URL with a parameter has no single page to build`,
            );
          }
        } else {
          // No STATIC route to pre-render — but that is not the same as "nothing
          // to do here".
          //
          // This branch used to write `dist/index.html` from the raw source
          // template, which threw away the bundle `<script>` tag the client
          // build had just injected. A project with only dynamic routes
          // (`/blog/[slug]` and no index page) shipped an index.html with no
          // bundle reference at all: the SSR route rendered server-side while
          // every client-side navigation rendered NOTHING, because no JavaScript
          // ever loaded. The runtime gate never saw it either — it looks at the
          // HTML a request returns, and the shell IS blank, which is correct for
          // a route that has no page.
          //
          // So: when there is no static page, `dist/index.html` is left exactly
          // as the client build wrote it. That file is the shell the server
          // injects into and the file the client hydrates from.
          if (!routesTable) {
            const AppComponent =
              ssgMod.App ||
              ssgMod.default ||
              Object.values(ssgMod).find((v) => typeof v === 'function');
            if (!AppComponent) {
              throw new Error('Could not find exported App component in SSR bundle');
            }
            const renderedHtml = renderToString(React.createElement(AppComponent));
            if (sourceHtml) {
              fs.writeFileSync(htmlOutPath, withBundle(inject(sourceHtml, renderedHtml)), 'utf8');
              console.log(
                `[hydra] SSG: Pre-rendered HTML injected into ${path.relative(cwd, htmlOutPath)} (${renderedHtml.length} chars)`,
              );
            }
          } else {
            console.log(
              `[hydra] SSG: no static route to pre-render (${dynamicRoutes.length} dynamic); ` +
                `dist/index.html is the client shell`,
            );
          }
        }

        phase('5d. renderToString', _s);
        // Sub-phases above replace the coarser '5. ssg render' entry: the
        // parent span covers exactly them plus the HTML injection, and
        // reporting both made the table add up to more than the build.
        for (let i = phaseTimes.length - 1; i >= 0; i--) {
          if (phaseTimes[i][0] === '5. ssg render') { phaseTimes.splice(i, 1); break; }
        }
      } catch (err) {
        console.error('[hydra] SSG Pre-rendering error:', err.message || err);
      }
    }
  }

  phase('5. ssg render', _p);

  // The build's own record of what it is. `preview` reads this to decide
  // whether the API routes it can see in the project are actually in the
  // artifact: a preview that mounts handlers a static build dropped would show
  // a working app that 404s the moment it is deployed.
  try {
    fs.writeFileSync(
      path.join(cwd, '.hydra', 'build.json'),
      JSON.stringify(
        {
          target,
          mode,
          api: apiTable.routes.map((r) => r.pattern),
          // The routes that have NO static HTML, so `serve` can name what breaks
          // when the server half is missing instead of answering "SSR off" and
          // handing every crawler an empty shell.
          dynamic: routesTable
            ? routesTable.routes
                .filter((r) => r.hasParams || r.rendering === 'ssr')
                .map((r) => r.pattern)
            : [],
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch (err) {
    console.error(`[hydra] could not write .hydra/build.json: ${err.message}`);
  }

  // The static target drops the whole server half, and says so with the names
  // of the routes rather than a one-line note. An endpoint that builds
  // "successfully" and 404s in production is the failure this text prevents.
  if (target === 'static') {
    const dropped = droppedForStatic(cwd, apiTable);
    if (dropped.length > 0) console.log(dropped.join('\n'));
  } else if (apiTable.routes.length > 0) {
    console.log(
      `[hydra] api: ${apiTable.routes.length} route(s) in this build — \`hydra preview\` serves them`,
    );
  }

  const ms = Date.now() - t0;
  console.log(`[hydra] Built successfully in ${ms}ms -> ${path.relative(cwd, outDir)}/`);
  if (compileCache) {
    const s = compileCache.stats();
    // Said out loud, because "why is this build fast now" and "why is it slow
    // again" both deserve an answer in the log rather than a guess.
    if (s.hits > 0) console.log(`[hydra] compile cache: ${s.hits} reused, ${s.misses} compiled`);
  }
  phaseReport(ms);

  // 6. Runtime gate. The build reporting success while the page throws is the
  //    failure this catches, and it is invisible everywhere else: the compiler
  //    validated what it emitted, this validates what actually runs.
  if (gateWanted) {
    const { runRuntimeGate } = await import('./runtime-gate.mjs');
    const gate = await runRuntimeGate({
      distDir: outDir,
      // `quiet`: the gate starts its own server on port 0, and the startup line
      // ("Server running at http://127.0.0.1:0/") was printed into the BUILD
      // log. To anyone reading a build it says a server exists and that its port
      // is zero, which is nonsense in both halves; the gate's own result line is
      // the only thing that belongs there.
      // `base` matters here: a project with `base: "/sub/"` writes
      // `/sub/assets/...` into its HTML, and a gate serving it at `/` answers
      // 404 for every asset. The first build with a base failed the gate for
      // exactly that reason — which is the gate doing its job, once the server
      // it uses agrees with the server the project will actually run on.
      serve: (dir) => serveDirectory(dir, 0, '127.0.0.1', { quiet: true, base }),
      // `a11y: "off" | "warn" | "error"` — warn is the default: the rule set is a
      // floor, and a red build over a missing `lang` is a gate people disable.
      a11y: config.a11y === 'off' || config.a11y === 'error' ? config.a11y : 'warn',
    });
    if (gate.skipped) {
      console.log(`[hydra] runtime gate skipped: ${gate.skipped}`);
    } else if (gate.ok) {
      const extra = gate.warnings.length
        ? ` (${gate.warnings.length} console warning(s))`
        : '';
      const a11yCount = Array.isArray(gate.a11y) ? gate.a11y.length : 0;
      // How many pages were actually checked. Without this number "gate passed"
      // reads as "every page works", and on a 61-route build it meant 25.
      const scope =
        typeof gate.checked === 'number'
          ? ` [${gate.checked}/${gate.total ?? gate.checked} page(s)]`
          : '';
      console.log(`[hydra] runtime gate passed: no uncaught exceptions${scope}${extra}`);
      for (const w of gate.warnings.slice(0, 5)) {
        console.log(`  warning: ${w}`);
      }
      if (a11yCount > 0) {
        // Grouped by rule: 40 findings of one rule is one thing to fix, and a
        // list of 40 lines reads as noise.
        const byRule = new Map();
        for (const f of gate.a11y) byRule.set(f.rule, (byRule.get(f.rule) || 0) + 1);
        const summary = [...byRule].map(([rule, n]) => `${rule} ${n}`).join(', ');
        console.log(`[hydra] a11y: ${a11yCount} finding(s) — ${summary}`);
        for (const f of gate.a11y.slice(0, 5)) {
          console.log(`  ${f.page}: ${f.rule} — ${f.detail}`);
        }
      }
    } else {
      const a11yFailures = Array.isArray(gate.a11y) ? gate.a11y.length : 0;
      if (gate.exceptions.length === 0 && a11yFailures > 0) {
        console.error(`[hydra] runtime gate FAILED: ${a11yFailures} accessibility finding(s)`);
        for (const f of gate.a11y.slice(0, 10)) {
          console.error(`  ${f.page}: ${f.rule} — ${f.detail}`);
        }
        console.error('  = help: fix them, set "a11y": "warn" to make them advisory, or "off"');
        process.exitCode = 1;
        throw new Error('[hydra] runtime gate failed');
      }
      console.error(
        `[hydra] runtime gate FAILED: the page threw ${gate.exceptions.length} exception(s)`,
      );
      for (const e of gate.exceptions) console.error(`  ${e}`);
      for (const w of gate.warnings.slice(0, 5)) console.error(`  warning: ${w}`);
      console.error(
        '  = help: the bundle builds but does not run. To ship anyway: HYDRA_NO_GATE=1 hydra build',
      );
      process.exitCode = 1;
      throw new Error('[hydra] runtime gate failed');
    }
  }

  return { entryUrl, cssUrl };
}

/**
 * An address as a person writes it.
 *
 * A dual-stack `::` bind reports IPv4 peers as `::ffff:127.0.0.1`, so an
 * operator's `trustProxy: "127.0.0.1"` never matched and every visitor behind a
 * local proxy collapsed into one rate-limit bucket. IPv6 literals keep their
 * brackets off; zone ids are kept.
 */
function normalizeAddress(addr) {
  const s = String(addr || '').trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  return mapped ? mapped[1] : s;
}

/**
 * Response headers every answer carries.
 *
 * A framework that ships a server and sends none of these is telling the
 * operator to remember them at the proxy, which works until the proxy is
 * somebody else's. They are conservative and content-agnostic: nothing here can
 * break an app, and each one closes a hole that a browser will happily exploit
 * on a page that renders user content.
 *
 * CSP is deliberately NOT set here. A real policy depends on what the project
 * loads, and a wrong one silently breaks fonts, images or analytics — the exact
 * class of "the framework broke my site" that is worse than an absent header.
 * It belongs in `server.headers` when a project wants it, which is supported.
 */
/** Union of Vary tokens, so a per-origin CORS `Vary: Origin` survives a site that also varies on more. */
function varyMerge(...values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value) continue;
    const parts = Array.isArray(value) ? value : String(value).split(',');
    for (const raw of parts) {
      const token = String(raw).trim();
      const key = token.toLowerCase();
      if (!token || seen.has(key)) continue;
      seen.add(key);
      out.push(token);
    }
  }
  return out.join(', ');
}

function baseHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    // `strict-origin-when-cross-origin` still sends the origin over http://, and
    // HSTS is what stops the first request from taking that trip at all. Only for
    // a server that is actually answering TLS: sending it on plain HTTP is
    // ignored by browsers at best, and on a localhost dev server it would pin
    // `localhost` to https in the operator's own browser, which is a support
    // ticket nobody can debug from the server side.
    ...(process.env.HYDRA_HTTPS === '1' ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  };
}

/**
 * Cache policy for a built file.
 *
 * The distinction that matters: an asset whose name contains a content hash can
 * be cached for a year, because a change produces a new name. HTML cannot — it
 * is the thing that points at the new name, so a cached HTML document pins a
 * visitor to the previous release. `no-cache` is not "do not store"; it is
 * "revalidate before use", which is what an HTML document needs and what the
 * built-in server previously did not say at all.
 */
function cacheHeaders(ext, hasHash) {
  if (hasHash && /^\.(js|css|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg)$/.test(ext)) {
    return { 'Cache-Control': 'public, max-age=31536000, immutable' };
  }
  if (ext === '.html') return { 'Cache-Control': 'no-cache' };
  return { 'Cache-Control': 'public, max-age=3600' };
}

/**
 * Client source files that call `veil()`, when the build also ships maps.
 *
 * Scanned in the SOURCES rather than in the emitted chunks, and that is not a
 * shortcut: a production bundle is minified, so both `__veil` and the helper's
 * own name come out mangled, while a string literal does not. Looking for the
 * marker in the output found nothing and the rule quietly never fired.
 *
 * `.server.hys` files are skipped: their values never reach the browser, so a
 * map of them is not a leak.
 */
export function veilSourcesIn(config, cwd) {
  const roots = [path.join(cwd, 'src')];
  const hits = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      if (!e.name.endsWith('.hyx') && !e.name.endsWith('.hys')) continue;
      if (/\.server\.hys$/.test(e.name)) continue; // server-only: not in the bundle
      let text = '';
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      // `veil(` with a quoted argument is what the compiler acts on.
      if (/\bveil\(\s*["']/.test(text)) hits.push(path.relative(cwd, full));
    }
  };
  for (const r of roots) walk(r);
  return hits;
}

/**
 * `sitemap.xml` and `robots.txt`, for a project that declares `site`.
 *
 * Only the routes the build actually WROTE go in, which is what makes the list
 * true: a guarded page whose loader refused, a `csr` route, and a dynamic route
 * with no `static_params` are all absent, because none of them is a file a
 * crawler can fetch. A sitemap is an assertion about URLs that exist, and the
 * build is the only place that knows which ones it made.
 *
 * `robots.txt` is written only when the project has not written one: a project
 * that blocked a path on purpose must not have that file replaced.
 */
export function writeSitemapAndRobots(outDir, site, urls) {
  const base = String(site).replace(/\/+$/, '');
  const escapeXml = (s) =>
    String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
  const seen = new Set();
  const entries = [];
  for (const u of urls) {
    const pathOnly = String(u).split('#')[0].split('?')[0];
    if (seen.has(pathOnly)) continue;
    seen.add(pathOnly);
    entries.push(`  <url><loc>${escapeXml(base + pathOnly)}</loc></url>`);
  }
  if (entries.length === 0) return 0;
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    entries.join('\n') +
    '\n</urlset>\n';
  fs.writeFileSync(path.join(outDir, 'sitemap.xml'), xml, 'utf8');
  const robotsPath = path.join(outDir, 'robots.txt');
  if (!fs.existsSync(robotsPath)) {
    fs.writeFileSync(robotsPath, `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`, 'utf8');
  }
  return entries.length;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Match a `server.proxy` key against a request path the way Vite does: a key
 * matches if it is the whole path or a path-segment prefix of it. `"/api"`
 * therefore covers `/api/users` but not `/apifoo`.
 */
function matchProxy(proxy, reqPath) {
  for (const key of Object.keys(proxy)) {
    if (typeof proxy[key] !== 'string') continue;
    const k = key.endsWith('/') ? key.slice(0, -1) : key;
    if (k === '' || reqPath === k || reqPath.startsWith(k + '/')) return proxy[key];
  }
  return null;
}

/**
 * Forward one request to `target` and stream the answer back.
 *
 * node:http only, and piped in both directions: an upload is never buffered in
 * memory and a slow backend does not need a timeout invented here. The mounted
 * prefix is preserved (`/api/users` reaches the backend as `/api/users`), which
 * is what the app asked for.
 */
function proxyRequest(req, res, target, rawPath, rawUrl, headerBag = null) {
  let url;
  try {
    url = new URL(target);
  } catch {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(errorBody('proxy_target_invalid', 'invalid proxy target', null, 500)));
    return;
  }

  const mod = url.protocol === 'https:' ? https : http;
  const headers = { ...req.headers };

  // Hop-by-hop headers belong to ONE connection, not to the message: forwarding
  // `Connection`, `Transfer-Encoding` or `Keep-Alive` describes the client's
  // socket to the backend and corrupts framing. `x-forwarded-*` from the client is
  // worse than useless — it is the caller's own claim about its address, and the
  // backend will believe it. Both directions are stripped, and the forwarding
  // headers are then derived from the socket the request actually arrived on.
  const HOP_BY_HOP = [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'x-forwarded-for',
    'x-forwarded-proto',
    'x-forwarded-host',
    'x-real-ip',
    'forwarded',
  ];
  for (const name of HOP_BY_HOP) delete headers[name];
  // `Connection: x-foo` also lists headers that are hop-by-hop for this hop.
  const connectionList = String(req.headers.connection || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const name of connectionList) delete headers[name];

  // A different origin: keeping the original Host would make name-based vhosts
  // and TLS SNI answer for the wrong site.
  headers.host = url.host;
  headers['x-forwarded-for'] = req.socket?.remoteAddress || '';
  headers['x-forwarded-proto'] = req.socket?.encrypted ? 'https' : 'http';
  headers['x-forwarded-host'] = req.headers.host || '';

  const mount = url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/$/, '') : '';

  const proxyReq = mod.request(
    {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: mount + rawUrl,
      headers,
    },
    (proxyRes) => {
      const outHeaders = { ...proxyRes.headers };
      for (const name of HOP_BY_HOP) delete outHeaders[name];
      // Hook/middleware headers ride the backend's real status, so a 5xx from
      // the backend still drops their cookies.
      flushHeaderBag(res, headerBag, proxyRes.statusCode || 502);
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.on('error', () => res.destroy());
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', (err) => {
    // The backend being down is a 502, not a crashed dev server.
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // Log the real cause server-side; the client gets the redactable envelope.
    console.error(`[hydra] proxy error for ${rawPath}: ${err && err.message ? err.message : err}`);
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(errorBody('proxy_error', 'bad gateway', null, 502)));
  });
  req.on('error', () => proxyReq.destroy());
  // A client that goes away must not leave the upstream request (and its
  // connection) running: without this, every abandoned upload held a backend
  // worker until the backend's own timeout.
  res.on('close', () => {
    if (!res.writableFinished) proxyReq.destroy();
  });
  req.pipe(proxyReq);
}

/**
 * Serve a mutation: find the route's `action`, run it, and answer with what it
 * returned.
 *
 * `redirect` becomes a real 303 with a `Location`, so a browser follows it and a
 * refresh does not repost. Data becomes JSON, which is what a client-side
 * `use_action` reads.
 */
/**
 * Where the generated action bundle is, if this project has one.
 *
 * Read from disk rather than carried in memory, because `hydra preview` is a
 * separate process from the build that produced it.
 */
function readActionBundle(cwd) {
  const f = path.join(cwd, '.hydra', 'actions.cjs');
  return fs.existsSync(f) ? f : null;
}

/**
 * `hydra serve` / `hydra start` — serve a built project.
 *
 * This used to be documented in the README and simply did not exist: `hydra
 * serve` answered "cannot read serve: No such file or directory", because the
 * native CLI treated the word as a file to compile. `preview` came first and is
 * still here; `serve` is the name a deployment unit reaches for, and the two
 * differ only in what they imply (preview may rebuild, serve must not).
 *
 * What it needs, and says so when it is missing:
 *
 *   dist/        the client build and every pre-rendered page
 *   .hydra/      server.cjs, api.cjs, actions.cjs — the server half
 *   node_modules with react/react-dom, because the server bundle requires them
 *
 * A missing server bundle is fatal HERE rather than a silent "SSR off": a
 * deployment that answers every dynamic URL with an empty shell looks like a
 * working site until a crawler reads it, and that is the one failure a startup
 * check can prevent for free.
 */
export async function runServe(cwd = process.cwd(), opts = {}) {
  // `serve` is the documented production command, so it is production by
  // default. It used to leave `NODE_ENV` unset, which switched OFF the whole 5xx
  // redaction policy on the one command people deploy: `/api/boom` answered with
  // `TOKEN_XYZ_9931 host=internal-db.local` while the identical build under
  // `NODE_ENV=production` masked it. `HYDRA_DEV=1` is the documented override.
  if (!process.env.NODE_ENV) {
    if (process.env.HYDRA_DEV === '1') process.env.NODE_ENV = 'development';
    else process.env.NODE_ENV = 'production';
  }
  loadProjectEnv(cwd);
  const config = readConfig(cwd);
  const outDir = path.resolve(cwd, config.outputDir || 'dist');
  const port = opts.port || config.server?.port || 5173;
  const host = opts.host || config.server?.host || '127.0.0.1';
  const indexPath = path.join(outDir, 'index.html');

  if (!fs.existsSync(outDir) || !fs.existsSync(indexPath)) {
    throw new Error(
      `[hydra] serve: no build at ${path.relative(cwd, outDir)}/. Run \`hydra build --target node\` first.`,
    );
  }

  const buildTarget = readBuildRecord(cwd).target || 'static';
  const hasServerHalf =
    fs.existsSync(path.join(cwd, SERVER_BUNDLE)) || fs.existsSync(path.join(cwd, API_BUNDLE));

  if (buildTarget !== 'node') {
    throw new Error(
      '[hydra] serve: this build is `--target static`, so it has no server half. ' +
        'Rebuild with `hydra build --target node`, or deploy `dist/` to a static host.',
    );
  }

  const renderer = await createRenderer({
    cwd,
    bundlePath: path.join(cwd, SERVER_BUNDLE),
    shellPath: indexPath,
  });
  if (!renderer.available) {
    // A dynamic route with no renderer is an empty shell and a 200 to every
    // crawler. Refusing to start is the honest answer.
    const routes = (() => {
      try {
        const table = JSON.parse(fs.readFileSync(path.join(cwd, '.hydra', 'build.json'), 'utf8'));
        return Array.isArray(table.dynamic) ? table.dynamic : [];
      } catch {
        return [];
      }
    })();
    throw new Error(
      `[hydra] serve: the server half could not be loaded (${renderer.reason}). ` +
        (routes.length > 0
          ? `These dynamic routes would answer with an empty shell: ${routes.join(', ')}.`
          : 'Run `hydra build --target node` in the project that owns this dist/.'),
    );
  }
  if (!hasServerHalf) {
    throw new Error('[hydra] serve: no .hydra/ server bundle beside the build.');
  }

  console.log(`[hydra] Serving ${path.relative(cwd, outDir) || 'dist'}/ (target ${buildTarget})`);
  const served = await serveDirectory(outDir, port, host, {
    ...serverOptions(cwd, config, opts),
    actions: readActionBundle(cwd),
    ssr: renderer,
    api: readApiBundle(cwd),
    portFallback: false,
  });

  //
  // A shutdown that answers `200 ok` until the instant it exits loses requests:
  // whatever the load balancer sent in the last second is cut mid-flight. So the
  // sequence is drain → close → wait for what was already accepted → exit. The
  // grace period is a ceiling for a request that never finishes, not the normal
  // path.
  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[hydra] ${signal}, draining (${served.inFlight} in flight)`);
    served.drain().then(
      () => process.exit(0),
      () => process.exit(0),
    );
    setTimeout(() => {
      console.error(`[hydra] drain did not finish in 10s, ${served.inFlight} still in flight`);
      process.exit(0);
    }, 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return served;
}

/**
 * Tolak permintaan lintas-origin yang mengubah state.
 *
 * Dipakai oleh action DAN api route. Sebelumnya hanya action yang memeriksa,
 * jadi endpoint API yang menerima POST jalan tanpa lapisan ini sama sekali --
 * kebijakan yang berbeda untuk dua pintu yang sama-sama bisa mengubah data
 * adalah kebijakan yang tidak ada.
 *
 * Tiga keputusan yang perlu dijelaskan:
 *
 *  - `Origin: null` DITOLAK, bukan dilewati. Dulu dilewati karena dianggap
 *    sama dengan "tidak ada Origin". Tidak: `null` dikirim secara eksplisit
 *    oleh sandbox iframe dan oleh halaman data: — dua tempat yang justru
 *    dipakai untuk serangan. Tidak adanya header tetap diizinkan, karena itu
 *    curl, tes, dan panggilan server-ke-server.
 *  - Perbandingan memakai host, bukan origin penuh, supaya http/https di balik
 *    proxy tidak saling menolak.
 *  - Hanya berlaku untuk metode yang mengubah state. GET tidak.
 *
 * Ini BUKAN pengganti autentikasi. Ia menutup satu kelas serangan (CSRF lewat
 * form/fetch lintas situs) dan tidak menyentuh yang lain.
 */
export function crossOriginRefused(req, opts = {}) {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;

  // `Sec-Fetch-Site` is the browser's own statement about who started this, and a
  // rebinding attacker cannot make it lie: after DNS rebinding the page is still
  // cross-site by the browser's accounting, while `Origin` and `Host` agree.
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return true;

  const origin = req.headers.origin;
  if (origin === undefined) return false; // non-browser client (curl, a test, a service)
  if (origin === 'null') return true; // sandboxed iframe / data: URL

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return true; // unparseable Origin is not trustworthy
  }

  // A declared allowlist, when there is one. This is the part a Host header cannot
  // forge: `Origin: http://evil.example` with `Host: evil.example` used to pass,
  // which is exactly what DNS rebinding produces.
  const allowed = Array.isArray(opts.allowedOrigins) ? opts.allowedOrigins.filter(Boolean) : [];
  if (allowed.length > 0) {
    return !allowed.some((entry) => {
      try {
        const a = new URL(String(entry).includes('://') ? String(entry) : `//${entry}`, 'http://localhost');
        // Scheme is compared only when both sides name one, and the only
        // allowed mismatch is http-entry -> https-origin: a TLS-terminating
        // proxy makes the origin https while the allowlist entry says http.
        // The reverse (an https entry accepting an http origin) is a
        // downgrade, not a proxy, and it used to be accepted.
        const schemeOk =
          !String(entry).includes('://') ||
          a.protocol === parsed.protocol ||
          (a.protocol === 'http:' && parsed.protocol === 'https:');
        return schemeOk && a.host === parsed.host;
      } catch {
        return false;
      }
    });
  }

  // No allowlist: only a loopback origin is trusted. Comparing Origin host to the
  // client-supplied Host header is defeated by DNS rebinding (both agree), so
  // the Host header is not consulted at all; a public deployment names its
  // origins in `server.allowedOrigins` (warned at startup when unset).
  const loopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname === '::1';
  return !loopback;
}

async function handleAction(req, res, reqPath, rawUrl, bundlePath, opts = {}) {
  // Cross-site POSTs are refused before anything runs.
  //
  // Today an action has no cookie to steal, so this closes nothing yet — and
  // that is exactly why it goes in NOW: the moment a project adds session
  // cookies, an action that accepts a POST from any origin is a CSRF hole, and
  // the framework would be the thing that made it possible. A browser always
  // sends `Origin` on a cross-origin POST; a same-origin form posts one too on
  // modern browsers. A request with NO Origin header is a non-browser client
  // (curl, a test, a server-to-server call) and is allowed, because a form post
  // from a browser is the only case this defends against.
  if (crossOriginRefused(req, opts)) {
    sendError(
      res,
      403,
      'cross_origin_action',
      'cross-origin action refused',
      {
        origin: req.headers.origin,
        hint: 'actions accept same-origin requests; a browser sent this from another site',
      },
      baseHeaders(),
    );
    return;
  }

  let mod;
  try {
    mod = await loadActions(bundlePath);
  } catch (e) {
    sendError(res, 500, 'actions_unavailable', `could not load actions: ${e.message}`);
    return;
  }
  // The RAW path: the action bundle matches with ONE segment decode, the same
  // decode `reqPath` (the hook's `event.path`) is built from, so the checked and
  // executed routes are the same string.
  const rawPath = rawUrl.split('?')[0];
  const hit = mod && mod.actionFor ? mod.actionFor(rawPath) : null;
  if (!hit) {
    sendError(res, 405, 'no_action', `no action for ${req.method} ${reqPath}`, {
      hint: 'a route accepts a mutation only if a .server.hys beside it exports `action`',
    });
    return;
  }

  let rawBody = '';
  try {
    rawBody = await readBody(req, opts.bodyLimit);
  } catch (e) {
    // The same answered refusal the API layer gives. `req.destroy()` used to run
    // before this line, so the client saw an empty reply and no status at all.
    sendError(
      res,
      413,
      'body_too_large',
      e.message,
      { limit: e.limit ?? null, hint: 'raise server.bodyLimit in hydraconfig.json, or send less' },
      { Connection: 'close' },
    );
    return;
  }

  try {
    // The action's response headers, collected during the call and written
    // once the answer is known — a 5xx drops the cookies (see headers-out.mjs).
    const hdrs = newHeaderBag();
    // Headers an earlier layer (`on_request`, page middleware) collected: they
    // leave with this answer's status, so a 5xx drops their cookies.
    if (Array.isArray(opts.headerBag)) hdrs.push(...opts.headerBag);
    const out = await hit.fn({
      params: hit.params,
      url: reqPath,
      headers: req.headers,
      _headers: hdrs,
      request: requestFor(req, rawUrl, rawBody),
    });
    // The same two helpers every other path reads, so an action and an API
    // route cannot disagree about what `redirect()` means.
    const intent = httpIntent(out);
    if (intent) {
      flushHeaderBag(res, hdrs, intent.status);
      sendHttpIntent(res, intent);
      return;
    }
    const status = out && typeof out === 'object' && out.status ? out.status : 200;
    // Serialize first, then commit the status line. Writing the header and then
    // running `JSON.stringify` is how a returned ORM row killed the process: the
    // throw landed in the `catch`, whose `sendError` then threw
    // `ERR_HTTP_HEADERS_SENT` out of the request handler.
    let body;
    try {
      body = JSON.stringify(out === undefined ? null : out);
    } catch (e) {
      sendError(
        res,
        500,
        'action_unserializable',
        `the action's return value is not JSON-serializable: ${e && e.message ? e.message : e}`,
        null,
      );
      return;
    }
    flushHeaderBag(res, hdrs, status);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  } catch (e) {
    // An action that throws is a bug in the action, and the browser deserves to
    // know rather than receiving a 200 with an empty body.
    reportError(opts.api, {
      id: res.getHeader ? res.getHeader('X-Request-Id') || null : null,
      path: reqPath,
      method: req.method || 'POST',
      headers: req.headers || {},
    }, e);
    sendError(res, 500, 'action_threw', e && e.message ? e.message : String(e));
  }
}

export async function serveDirectory(dir, port = 5173, host = '127.0.0.1', opts = {}) {
  const base = normalizeBase(opts.base || '/');
  const proxy = opts.proxy && typeof opts.proxy === 'object' ? opts.proxy : {};
  const indexPath = path.join(dir, 'index.html');
  const rootDir = path.resolve(dir);

  /**
   * Rendered-HTML cache for the node target.
   *
   * Only pages that called `revalidate(event, seconds)` land here, and only when
   * the request carried no `Cookie` header. That second condition is not a
   * nicety: the same URL renders differently for two visitors the moment a
   * session exists, and a cache keyed on the URL alone would hand one visitor's
   * page to the next. "The loader remembered to check" is not something a cache
   * can be built on, so the cookie check is the framework's, not the author's.
   *
   * Bounded, because an unbounded Map keyed by URL is a memory leak with a
   * friendly name.
   */
  const pageCache = new Map();
  const PAGE_CACHE_MAX_ENTRIES = 200;
  // The key a rendered page is cached under: the RAW path and RAW query the
  // renderer receives. Built from the decoded path instead, `/a%3Fb` and `/a?b`
  // collided on one entry and one URL's body was served for the other. NUL is
  // the separator because it cannot occur in either part.
  const pageCacheKey = (rawPathValue, rawSearch) => rawPathValue + '\0' + rawSearch;
  // `Vary` on EVERY rendered page, cached or not. The body depends on the
  // request's cookies and authorization header, and a shared cache storing the
  // anonymous copy would hand it to a logged-in visitor.
  const RENDERED_VARY = 'Cookie, Authorization';
  // `hydra preview` serves a frozen artifact: a busy port means the build is
  // still correct but there is nothing to serve it on. Silently staying up
  // holding no port is what let a process manager restart the whole thing
  // forever, so the caller decides — preview exits, dev walks to the next port.
  const allowPortFallback = opts.portFallback === true;
  const portTries = allowPortFallback ? 10 : 1;
  const startedAt = Date.now();
  let actualPort = port;

  // Per-IP rate limiting:
  // Enabled via `server.rateLimit: true` or `server.rateLimit: { windowMs, max }`.
  const rateLimitCfg = (() => {
    const raw = opts.rateLimit;
    if (!raw) return null;
    if (raw === true) return { windowMs: 60000, max: 120 };
    if (typeof raw === 'object') {
      const windowMs = Number.isInteger(raw.windowMs) && raw.windowMs >= 1000 ? raw.windowMs : 60000;
      const max = Number.isInteger(raw.max) && raw.max >= 1 ? raw.max : 120;
      return { windowMs, max };
    }
    return null;
  })();

  // IP klien, dan kepercayaan yang eksplisit.
  //
  // `X-Forwarded-For` dikirim oleh KLIEN, bukan oleh jaringan: siapa pun bisa
  // menulis `X-Forwarded-For: 1.2.3.4` dan, kalau header itu dipercaya tanpa
  // syarat, rate limit-nya diukur terhadap IP karangan itu. Mengganti nilai
  // per request berarti batasnya tidak pernah tercapai, dan setiap nilai baru
  // menambah satu entri di Map -- jadi pemalsuan juga menaikkan memori.
  //
  // Aturannya sekarang: header hanya dibaca kalau koneksinya datang dari
  // proxy yang memang dinyatakan tepercaya (`server.trustProxy`). Selain itu,
  // alamat socket yang dipakai. Ini satu-satunya perbedaan antara "di belakang
  // nginx" dan "terbuka langsung".
  // Satu angka, dihitung sekali.
  //
  // `bodyLimit` dulu diteruskan apa adanya ke `size > limitBytes`. Kalau nilainya
  // string ("10mb"), perbandingan itu SELALU false — jadi menulis batas dalam
  // bentuk yang lebih ramah justru MENGHAPUS batasnya. Konversi di sini, sekali,
  // supaya setiap pembaca body melihat angka.
  const bodyLimitBytes = (() => {
    const parsed = parseByteSize(opts.bodyLimit);
    if (parsed !== null) return parsed;
    if (opts.bodyLimit !== undefined && opts.bodyLimit !== null) {
      // Sengaja berisik: nilai yang tidak bisa dibaca berarti batasnya tidak
      // berlaku, dan diam-diam menghapus batas adalah bug yang tidak terlihat
      // sampai ada yang mengirim 2 GB.
      throw new TypeError(
        `[hydra] server.bodyLimit: cannot read ${JSON.stringify(opts.bodyLimit)} as a byte size ` +
          `(use bytes like 1048576, or a string like "10mb")`,
      );
    }
    return 1024 * 1024;
  })();

  // Root yang benar-benar ada di disk. `rootDir` hanya hasil `path.resolve`, jadi
  // ia masih bisa berisi symlink; perbandingan containment di bawah harus memakai
  // jalur nyata di kedua sisi atau sebuah link di dalam dist/ tetap lolos.
  const realRoot = (() => {
    try {
      return fs.realpathSync(rootDir);
    } catch {
      return rootDir;
    }
  })();

  // `trustProxy` menerima daftar alamat DAN CIDR, dan membandingkan alamat yang
  // sudah dinormalkan: peer IPv4 di socket dual-stack datang sebagai
  // `::ffff:127.0.0.1`, sehingga `trustProxy: "127.0.0.1"` tidak pernah cocok dan
  // semua pengunjung di belakang proxy lokal jatuh ke satu ember rate-limit.
  const trustProxy = (() => {
    const raw = opts.trustProxy;
    if (raw === true) {
      if (!opts.quiet) {
        console.error(
          '[hydra] server.trustProxy: true trusts EVERY peer, so any client can set its own ' +
            'X-Forwarded-For (and therefore its own rate-limit bucket). List the proxy addresses instead.',
        );
      }
      return () => true;
    }
    const list = (
      typeof raw === 'string'
        ? raw.split(',')
        : Array.isArray(raw)
          ? raw
          : []
    )
      .map((x) => String(x).trim())
      .filter(Boolean);
    if (list.length === 0) return () => false;

    const exact = new Set();
    const block = new net.BlockList();
    for (const entry of list) {
      const slash = entry.indexOf('/');
      if (slash === -1) {
        exact.add(normalizeAddress(entry));
        continue;
      }
      const addr = entry.slice(0, slash);
      const bits = Number(entry.slice(slash + 1));
      const family = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
      try {
        block.addSubnet(addr, bits, family);
      } catch {
        // Alamat yang tidak bisa dibaca tidak boleh membuat startup gagal; ia
        // hanya tidak akan pernah cocok, dan itu terlihat di log sekali.
        console.error(`[hydra] server.trustProxy: ignoring unreadable entry ${entry}`);
      }
    }
    return (addr) => {
      const bare = normalizeAddress(addr);
      if (exact.has(bare)) return true;
      try {
        return block.check(bare, net.isIPv6(bare) ? 'ipv6' : 'ipv4');
      } catch {
        return false;
      }
    };
  })();

  const clientIpOf = (req) => {
    const socketAddr = normalizeAddress(req.socket?.remoteAddress || '127.0.0.1');
    // Loopback TIDAK otomatis tepercaya. Awalnya sempat begitu, dengan alasan
    // "dev berjalan di mesin yang sama" -- tapi itu justru membuat siapa pun
    // yang bisa menjangkau port lokal (proses lain, tunnel, bot di mesin yang
    // sama) memperoleh kepercayaan penuh dan bisa memalsukan IP. Kepercayaan
    // harus dinyatakan, bukan disimpulkan dari alamat.
    const dariProxy = trustProxy(socketAddr);
    if (!dariProxy) return socketAddr;
    const h = req.headers['x-forwarded-for'];
    if (!h) return socketAddr;
    // Walk the chain from the right: skip every hop that is itself a declared
    // trusted proxy, and take the first untrusted address (the client). The
    // rightmost entry alone is the previous hop's address, so behind two or
    // more trusted proxies every client would share one rate-limit bucket.
    // `trustProxy: true` cannot distinguish hops, so it keeps the rightmost
    // entry as the client.
    const skipListed = opts.trustProxy === true ? () => false : trustProxy;
    const chain = String(h).split(',').map((x) => x.trim()).filter(Boolean);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const ip = normalizeAddress(chain[i]);
      if (!skipListed(ip)) return ip;
    }
    return socketAddr;
  };

  const RATE_LIMIT_MAX_ENTRIES = 10000;

  const rateLimitState = rateLimitCfg ? new Map() : null;

  const server = http.createServer((req, res) => {
    // Counted so `drain()` can be honest about what is still running. 'close'
    // fires after the response is finished OR destroyed, so a client that hangs
    // up does not leave the counter stuck.
    inFlight += 1;
    res.on('close', () => {
      inFlight -= 1;
    });
    handleRequest(req, res).catch((err) => failRequest(req, res, err));
  });

  // Batas waktu dan koneksi.
  //
  // Dulu tidak ada satu pun: POST yang mengirim satu byte lalu berhenti menahan
  // permintaan sampai default Node 300 detik, dan jumlah koneksi tidak dibatasi
  // sama sekali. Nilai di bawah bisa ditimpa dari `server.*`.
  server.headersTimeout = Number.isInteger(opts.headersTimeout) ? opts.headersTimeout : 15000;
  server.requestTimeout = Number.isInteger(opts.requestTimeout) ? opts.requestTimeout : 30000;
  server.timeout = Number.isInteger(opts.idleTimeout) ? opts.idleTimeout : 30000;
  server.maxConnections = Number.isInteger(opts.maxConnections) ? opts.maxConnections : 1024;

  /**
   * The one failure boundary for the request path.
   *
   * The handler is `async`, so any throw after its first `await` used to become an
   * unhandled rejection — and Node exits 1 on those. Four ordinary inputs reached
   * it: a `redirect()` whose target contained CRLF (writeHead throws
   * `ERR_INVALID_CHAR`), an action returning a circular object or a BigInt
   * (`JSON.stringify` throws after the header went out), a data endpoint with the
   * same shape, and a `readFileSync`/stream error on static serving. None of them
   * is a crash; all of them killed the process and every request in flight with it.
   *
   * The answer differs by whether the header is already on the wire: after that
   * there is no status line to correct, so the response is destroyed (the client
   * sees a truncated body, which is honest) instead of pretending to a 500 it
   * cannot send.
   */
  function failRequest(req, res, err) {
    const message = err && err.message ? err.message : String(err);
    // `on_error(event, err)` — the only place a project can hear about a request
    // that died outside its own handler. Fire-and-forget on purpose: a reporter
    // that hangs must not hold the response, and a reporter that throws must not
    // become the second failure.
    if (opts.api) {
      const hooks = hooksFor(opts.api);
      if (hooks && typeof hooks.on_error === 'function') {
        try {
          const out = hooks.on_error(
            {
              id: res.getHeader ? res.getHeader('X-Request-Id') || null : null,
              path: String(req.url || '/').split('?')[0],
              method: req.method || 'GET',
              url: req.url || '/',
              headers: req.headers || {},
              headers_sent: res.headersSent === true,
            },
            err,
          );
          if (out && typeof out.then === 'function') out.then(null, () => {});
        } catch {
          /* a broken reporter is not a request failure */
        }
      }
    }
    try {
      console.error(`[hydra] request failed: ${req.method || 'GET'} ${req.url || '/'}: ${message}`);
    } catch {
      /* logging must never be the second failure */
    }
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        /* already gone */
      }
      return;
    }
    let body;
    try {
      body = JSON.stringify(errorBody('internal_error', message, null, 500));
    } catch {
      body = '{"error":"internal error","code":"internal_error"}';
    }
    try {
      res.writeHead(500, {
        ...baseHeaders(),
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch {
      try {
        res.destroy();
      } catch {
        /* nothing left to do */
      }
    }
  }

  const handleRequest = async (req, res) => {
    // A client that disconnects mid-response is an ordinary event, not a process
    // event: without a listener, the 'error' emitted on the socket response is
    // thrown and takes the server down with it.
    res.on('error', () => {});
    req.on('error', () => {});

    // Set once, here, rather than at each of the eight `writeHead` sites below.
    // Only the file-serving path used to carry these, so every error, API,
    // action and data answer shipped without them — and those are the answers
    // most likely to echo something a caller supplied. `writeHead` merges with
    // what is already set, so a path that wants a different value still can.
    for (const [name, value] of Object.entries(baseHeaders())) res.setHeader(name, value);

    // The project's own headers go on EVERY answer, not only on static files.
    //
    // This is the documented way to set a CSP, and it used to be applied inside
    // the file-serving branch alone: with `server.headers` set, `GET /` carried
    // the policy and `GET /blog/hello` (SSR), `/api/*`, an action POST,
    // `/__hydra/data` and every 404 carried none — the responses that actually
    // render user data or answer an API. `{nonce}` is substituted per request so a
    // policy can be written against the inline hydration JSON.
    const nonce = randomBytes(16).toString('base64');
    const configuredHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : {};
    for (const [name, value] of Object.entries(configuredHeaders)) {
      if (typeof value !== 'string') continue;
      res.setHeader(name, value.replaceAll('{nonce}', nonce));
    }

    // One id per request, echoed to the client and written in the access log, so
    // "the page failed at 14:02" can be matched to exactly one line. It is also
    // what a hook gets as `event.id` — the alternative is every project inventing
    // its own correlation header, and none of them agreeing.
    const reqId = randomBytes(8).toString('hex');
    res.setHeader('X-Request-Id', reqId);

    // The access log, opt-in via `server.accessLog`. One JSON line per request on
    // `finish`, which is the only event that knows the status the response
    // actually got — logging at handler exit misses errors written by the failure
    // boundary and statuses set later by a stream.
    if (opts.accessLog) {
      const startedAt = process.hrtime.bigint();
      res.on('finish', () => {
        try {
          const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
          console.log(
            JSON.stringify({
              t: new Date().toISOString(),
              id: reqId,
              method: req.method || 'GET',
              path: String(req.url || '/').split('?')[0],
              status: res.statusCode,
              ms: Math.round(ms * 10) / 10,
            }),
          );
        } catch {
          /* logging must never be the second failure */
        }
      });
    }

    // CORS, for the browser's benefit only: a request with no Origin is not a
    // browser request and gets nothing (see corsHeaders).
    let cors = null;
    if (opts.cors) {
      cors = corsHeaders(opts.cors, req.headers.origin);
      for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
    }

    if (rateLimitCfg && rateLimitState) {
      const clientIp = clientIpOf(req);
      const now = Date.now();
      let record = rateLimitState.get(clientIp);
      if (!record || now >= record.resetAt) {
        // Map dibatasi. Tanpa batas, pemalsuan IP (atau scan dari banyak alamat
        // sungguhan) menumbuhkan entri tanpa henti sampai prosesnya kehabisan
        // memori -- dan rate limiter sendiri jadi jalan untuk DoS.
        //
        // Saat penuh: entri kedaluwarsa dibuang lebih dulu, lalu entri TERTUA.
        // Dulu permintaan dari IP baru ditandai `uncapped` dan dilayani tanpa
        // batas sama sekali -- jadi mengisi tabel adalah cara mematikan limiter,
        // dan `trustProxy: true` membuatnya sepele: satu header per request.
        if (rateLimitState.size >= RATE_LIMIT_MAX_ENTRIES) {
          for (const [ip, rec] of rateLimitState) {
            if (now >= rec.resetAt) rateLimitState.delete(ip);
          }
          while (rateLimitState.size >= RATE_LIMIT_MAX_ENTRIES) {
            const oldest = rateLimitState.keys().next().value;
            if (oldest === undefined) break;
            rateLimitState.delete(oldest);
          }
        }
        record = { count: 0, resetAt: now + rateLimitCfg.windowMs };
        rateLimitState.set(clientIp, record);
      }
      record.count += 1;
      if (record.count > rateLimitCfg.max) {
        const retryAfter = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
        res.writeHead(429, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Retry-After': String(retryAfter),
        });
        res.end('Too Many Requests');
        return;
      }
    }

    // The preflight is answered below the rate limiter, before routing: a browser
    // sends OPTIONS to a path that may have no handler at all, and an `Allow`
    // computed from the API table would refuse a route the page is about to call.
    // Below the limiter so OPTIONS consumes the same budget as every other method.
    if (cors && req.method === 'OPTIONS' && Object.keys(cors).length > 0) {
      res.writeHead(204, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const rawUrl = req.url || '/';
    const queryAt = rawUrl.indexOf('?');
    const rawPath = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);

    // The routing boundary's ONE decode: `decodePath` decodes each segment
    // once and keeps a malformed escape literal, so every layer below sees the
    // SAME string and matching never decodes it again.
    let reqPath;
    try {
      // Validated once, then decoded segment-wise — the same decode the matcher
      // does, from the same raw string.
      decodeURIComponent(rawPath);
      reqPath = decodePath(rawPath);
    } catch {
      // A malformed percent-escape is a bad request, not a crash.
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    // `src/hooks.hys` — `on_request(event)` runs for EVERY request, before the
    // middleware and before routing. It exists for the things every app writes
    // the same way once and then copies forever: a request log with its own
    // fields, a correlation id passed to a logger, an authorisation gate.
    //
    // The contract is deliberately narrow: return `redirect()` or `fail()` to
    // answer, return nothing to continue. Anything else is ignored with a line
    // in the log rather than quietly becoming the response, because a hook that
    // returns "the thing I logged" is the most likely accident here.
    // The hook headers must not commit a status: a cookie set here rode out on a
    // 200 even when routing then failed with a 500. They merge into `pageHeaders`
    // and are flushed with the answer that is actually written, whose status the
    // 5xx rule reads.
    let pageHeaders = [];
    if (opts.api) {
      let loadError = null;
      const hooks = hooksFor(opts.api, (e) => {
        loadError = e;
      });
      if (loadError) {
        // The bundle exists but would not load, so the gate it holds is gone.
        // Continuing would run API/proxy/actions/SSR without `on_request`.
        sendError(res, 500, 'api_bundle_missing', 'the API bundle could not be loaded; run `hydra build` again');
        return;
      }
      if (hooks && typeof hooks.on_request === 'function') {
        const hookBag = newHeaderBag();
        const event = {
          id: reqId,
          path: reqPath,
          method: req.method || 'GET',
          url: rawUrl,
          headers: req.headers,
          _headers: hookBag,
        };
        let verdict;
        try {
          verdict = await hooks.on_request(event);
        } catch (e) {
          // A hook that throws is a broken gate, not a missing one. Failing the
          // request is the only answer that does not silently skip the check.
          console.error(`[hydra] on_request threw for ${req.method} ${reqPath}: ${e && e.message ? e.message : e}`);
          sendError(res, 500, 'hook_threw', 'on_request threw');
          return;
        }
        if (verdict !== undefined && verdict !== null && verdict !== false) {
          const intent = httpIntent(verdict);
          flushHeaderBag(res, hookBag, intent ? intent.status : 200);
          if (intent) {
            sendHttpIntent(res, intent);
            return;
          }
          console.error(
            `[hydra] on_request returned a value that is not redirect()/fail(); ignored. ` +
              `Return None to continue, or a redirect/fail to answer.`,
          );
        }
        pageHeaders = hookBag;
      }
    }

    // `src/middleware.hys` for pages, when `server.middlewarePages` is on.
    //
    // Before the API layer, the proxy and every static lookup, because its whole
    // job is to answer a request that would otherwise reach a page — a redirect
    // to /login has to happen before the page it guards is rendered, and before
    // a proxy gets a chance to answer for it.
    //
    // The headers a passing middleware set ride along on `pageHeaders` and are
    // flushed with whatever page answer is finally written, so a session
    // refresh from middleware is not lost, and a page that then fails with a 5xx
    // still drops the cookies.
    if (opts.pageMiddleware && isPageRequest(req.method, reqPath)) {
      // `reqPath` (already decoded at this boundary), not `rawUrl`: the middleware
      // gets the same once-decoded path the route matcher and SSR will use, so a
      // guard and the page it guards agree.
      const mw = await handlePageMiddleware(req, res, reqPath, opts.api, { decoded: true });
      if (mw.answered) return;
      pageHeaders = pageHeaders.concat(mw.headers || []);
    }

    // The API layer first: `src/api` is part of the project, and the SPA
    // fallback below would otherwise answer `/api/hello` with index.html and a
    // 200 — a JSON endpoint that answers HTML is worse than one that is
    // missing, because the client's `.json()` fails with a parse error that
    // says nothing about the real problem.
    //
    // It is checked BEFORE the proxy because the proxy exists for a backend
    // this build does not own, and a project that wrote `src/api/hello.hys`
    // has said it owns `/api/hello`. Overlap between the two is reported at
    // startup by the caller rather than resolved silently here.
    //
    // Scope, stated plainly: middleware runs for requests that reach the API
    // layer, which is `/api` and below. It does not run for a static file, and
    // that is not an omission — a static host has no middleware, so pretending
    // otherwise would make dev and production disagree about `/about`.
    if (opts.api && (reqPath === '/api' || reqPath.startsWith('/api/'))) {
      // The return value is load-bearing: `false` means middleware passed and
      // no handler matched, and the 404 below still has to be written. Calling
      // this and returning unconditionally left the request hanging with no
      // response at all — a timeout, which reads as "the server is down".
      const answered = await handleApiRequest(req, res, rawUrl, opts.api, {
        headerBag: pageHeaders,
        bodyLimit: bodyLimitBytes,
        // Kebijakan origin yang SAMA dengan actions. Tanpa ini, API route
        // adalah pintu kedua yang bisa mengubah state tanpa lapisan apa pun,
        // dan penyerang cukup memilih pintu yang lebih longgar.
        refuseCrossOrigin: crossOriginRefused(req, opts),
        origin: req.headers.origin,
      });
      if (answered) return;
    }

    // Proxy first. `/api/...` is a route the app expects a backend to answer,
    // and the SPA fallback below would otherwise hand it index.html with a 200.
    const target = matchProxy(proxy, reqPath);
    if (target) {
      proxyRequest(req, res, target, reqPath, rawUrl, pageHeaders);
      return;
    }

    // A form POST to a route with an `action`. Answered before the static
    // handler, because the alternative is serving index.html to a POST, which
    // "succeeds" and does nothing.
    if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') && opts.actions) {
      // Awaited: `handleAction` is async, so a rejection after its own try
      // blocks was an unhandled rejection Node 22 turns into a process exit —
      // `handleRequest(...).catch(failRequest)` never saw it.
      await handleAction(req, res, reqPath, rawUrl, opts.actions, {
        bodyLimit: bodyLimitBytes,
        allowedOrigins: opts.allowedOrigins,
        headerBag: pageHeaders,
      });
      return;
    }

    // Everything else that is not a read gets 405, not a page.
    //
    // `TRACE`, `PUT`, `DELETE`, `OPTIONS` and friends all answered `200` with
    // `index.html`: no echo, so nothing was exploitable, but a scanner, an uptime
    // monitor and a pentest report all read 200 as "the endpoint exists and
    // accepted the method". Plain `GET`/`HEAD` is the whole surface of a static
    // file server, and saying so costs one branch.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        ...baseHeaders(),
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
        'Cache-Control': 'no-store',
      });
      res.end('Method Not Allowed');
      return;
    }

    // Every process on a box has one of these, and "something is on 5173"
    // otherwise has no answer. Cheap enough to answer on every request, and
    // something a supervisor can health-check without guessing from the port.
    //
    // OFF by default, and it never carries absolute paths. The server binds
    // 0.0.0.0 unless configured otherwise, so this answered ANY host on the
    // network with the absolute path of the project directory and its config
    // file — a map of the developer's disk, on an unauthenticated port. A
    // health check only needs to know the process is up; the project layout is
    // for the person sitting at the machine, who can read it off the terminal.
    if (reqPath === '/__hydra/version' || reqPath === '/__hydra/healthz') {
      const base = {
        name: 'hydra',
        // 503 while draining, so a load balancer stops sending NEW requests to a
        // process that is about to exit. Answering 200 until the very last
        // millisecond is how a rolling deploy guarantees a few dropped requests.
        status: draining ? 'draining' : 'ok',
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
      };
      const detail =
        opts.metadata === true
          ? { ...base, version: opts.version || null, sha: opts.sha || null, port: actualPort, host }
          : base;
      res.writeHead(draining ? 503 : 200, {
        ...baseHeaders(),
        'Content-Type': 'application/json; charset=utf-8',
        // A health check is read by a monitor, and a cached "ok" answers for a
        // server that is down.
        'Cache-Control': 'no-store',
        // A draining process still accepts the connections already queued.
        ...(draining ? { Connection: 'close' } : {}),
      });
      res.end(JSON.stringify(detail));
      return;
    }

    // The data endpoint a client-side navigation uses. Answered before static
    // resolution because it is a virtual path, not a file, and the SPA fallback
    // would otherwise hand it index.html with a 200 — a JSON endpoint that
    // answers HTML is worse than one that is missing.
    if (reqPath === '/__hydra/data' && opts.ssr) {
      // The loader this endpoint runs is the same loader the page runs, so the
      // page middleware has to answer for the target first — otherwise
      // `/__hydra/data?url=/dashboard` is an unguarded door to the loader.
      if (opts.pageMiddleware) {
        let dataTarget = null;
        try {
          dataTarget = new URL(rawUrl, 'http://localhost').searchParams.get('url');
        } catch {
          dataTarget = null;
        }
        if (dataTarget) {
          const targetPath = dataTarget.split('#')[0].split('?')[0];
          if (isPageRequest('GET', targetPath)) {
            const mw = await handlePageMiddleware(req, res, targetPath, opts.api, { decoded: true });
            if (mw.answered) return;
            pageHeaders = pageHeaders.concat(mw.headers || []);
          }
        }
      }
      // The bag rides on the request object, which is the same object the
      // generated `__event` copies onto the loader's event — so a loader that
      // refreshes a session cookie during a client-side navigation writes it
      // onto THIS response.
      const reqData = requestFor(req, rawUrl, '');
      reqData._headers = newHeaderBag();
      handleDataRequest(req, res, opts.ssr, rawUrl, {
        headerBag: pageHeaders,
        // The same request object the render path builds. Without it a loader
        // reading `cookie`/`authorization` saw the real value on first paint and
        // an EMPTY headers object on client navigation, so a header-based guard
        // either denied wrongly or served the public branch.
        request: reqData,
      }).catch((err) => {
        const message = err && err.message ? err.message : String(err);
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(500, {
          ...baseHeaders(),
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(errorBody('data_failed', message, null, 500)));
      });
      return;
    }

    // A route the API layer does not have is a 404, not index.html. The layer
    // above only answers when a handler matched, so `/api/nope` would otherwise
    // fall through to the SPA shell and return HTML with a 200 to a client that
    // asked for JSON.
    if (opts.api && (reqPath === '/api' || reqPath.startsWith('/api/'))) {
      sendError(res, 404, 'api_route_not_found', `no API route for ${req.method} ${reqPath}`, {
        hint:
          'src/api/**/*.hys exports one function per HTTP method (get, post, put, patch, delete); ' +
          'a folder is a URL segment and [id] is a parameter',
      });
      return;
    }

    // The base is part of the public URL, not of the directory layout: with
    // `base: "/sub/"` a request for `/sub/assets/x.js` is `assets/x.js` here.
    let urlPath = reqPath;
    if (!isRemoteBase(base) && base !== '/' && urlPath.startsWith(base)) {
      urlPath = urlPath.slice(base.length - 1);
    }

    // `path.resolve` on the joined path, plus a containment check, so `..` in a
    // URL cannot walk out of the directory being served.
    let filePath = path.resolve(rootDir, '.' + (urlPath.startsWith('/') ? urlPath : '/' + urlPath));
    if (filePath !== rootDir && !filePath.startsWith(rootDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    // Any dotfile is private. A build artifact that describes the build (a map
    // of every module and its size) is free reconnaissance, and a dotfile is
    // never something a visitor asked for. The metafile itself now lives in
    // `.hydra/`, outside `dist/`, so this guard covers the rest.
    //
    // Diperiksa per SEGMEN, bukan hanya nama berkas terakhir. `path.basename`
    // untuk `/.private/config.json` menghasilkan `config.json` -- tidak diawali
    // titik -- sehingga direktori tersembunyi di tengah path lolos. Yang benar:
    // satu segmen pun yang diawali titik berarti berkas itu bukan untuk publik.
    //
    // Pemeriksaan dilakukan pada path RELATIF terhadap root yang disajikan,
    // bukan pada URL mentah, supaya `..` yang sudah dinormalisasi tidak
    // menyamarkan segmen tersembunyi.
    // Symlink containment.
    //
    // `path.resolve` normalises `..` but follows nothing, and the read does. So
    // `dist/escape -> /etc/passwd` passed every guard above — the URL is clean, the
    // link name is dot-free — and answered 200 with `/etc/passwd`. The check has to
    // be on the RESOLVED path, compared against the resolved root, and it is
    // reachable whenever the artifact contains a link: a copied `public/`, a
    // monorepo, an upload directory, a compromised dependency's postinstall.
    const realPathOf = (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return null; // ENOENT, ENOTDIR, a broken link: all of them are "no file"
      }
    };
    const withinRoot = (p) => p === realRoot || p.startsWith(realRoot + path.sep);
    let servedPath = realPathOf(filePath);
    if (servedPath !== null) {
      try {
        if (fs.statSync(servedPath).isDirectory()) servedPath = realPathOf(path.join(servedPath, 'index.html'));
      } catch {
        servedPath = null;
      }
    }
    if (servedPath !== null && !withinRoot(servedPath)) {
      // Deliberately the same 403 the traversal guard gives: which of the two
      // rules a caller tripped is not information a caller needs.
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    let exists = servedPath !== null;
    if (servedPath !== null) filePath = servedPath;

    // The dotfile guard runs on the RESOLVED path, after the containment check.
    // Before, `dist/link -> .env` passed: the URL segment was
    // clean and the target only became visible after `realpath`.
    //
    // Diperiksa per SEGMEN, bukan hanya nama berkas terakhir. `path.basename`
    // untuk `/.private/config.json` menghasilkan `config.json` -- tidak
    // diawali titik -- sehingga direktori tersembunyi di tengah path lolos.
    const relSegments = path.relative(realRoot, filePath).split(path.sep).filter(Boolean);
    // `.well-known` is the one dot-directory that is PUBLIC by protocol: ACME
    // HTTP-01, `apple-app-site-association`, security.txt. Blocking it made the
    // built-in server unable to complete a Let's Encrypt challenge.
    const isWellKnown = relSegments[0] === '.well-known';
    if (!isWellKnown && relSegments.some((seg) => seg.startsWith('.'))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    if (!exists) {
      const isNavigation = req.method === 'GET' || req.method === 'HEAD';
      // A request that asked for a FILE (`/assets/app.js`, `/logo.png`) is not
      // a navigation, and answering it with index.html and a 200 is how a stale
      // deploy turns into a blank page: the browser refuses to execute HTML as
      // a module with a MIME error that names nothing useful, and an <img>
      // silently renders broken with no 404 anywhere in the logs.
      const wantsHtml = /text\/html|\*\/\*/.test(String(req.headers.accept || ''));
      const hasExtension = path.extname(reqPath) !== '';
      // Decided BEFORE the SSR block, because a missing asset must not be
      // rendered as a page even when the client sent `Accept: text/html`.
      // `*.html` stays eligible: a host may serve one by name.
      if (hasExtension && path.extname(reqPath).toLowerCase() !== '.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Not Found: ${reqPath}`);
        return;
      }

      // A route the static build could not write: `/blog/[slug]` has no single
      // URL, so there is no file for `/blog/hello`. Rendering it here is what
      // makes a reload and a crawler see the page instead of the shell.
      //
      // Before the SPA fallback, because the shell is the WORSE answer: it is
      // correct-looking HTML that only becomes content after JavaScript runs,
      // and a crawler does not run JavaScript.
      if (isNavigation && opts.ssr && opts.ssr.available) {
        try {
          // Before the renderer: a fresh entry means the loader does not run at
          // all, which is the entire point of caching. `If-None-Match` is
          // answered here too, so a returning visitor transfers headers only.
          const cacheKey = pageCacheKey(rawPath, queryAt === -1 ? '' : rawUrl.slice(queryAt + 1));
          const cachedPage = pageCache.get(cacheKey);
          if (cachedPage && cachedPage.expires > Date.now() && !req.headers.cookie && !req.headers.authorization) {
            if (req.headers['if-none-match'] === cachedPage.etag) {
              res.writeHead(304, {
                ETag: cachedPage.etag,
                'Cache-Control': cachedPage.cacheControl,
                Vary: varyMerge(res.getHeader('Vary'), RENDERED_VARY),
                ...baseHeaders(),
              });
              res.end();
              return;
            }
            flushHeaderBag(res, pageHeaders, 200);
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              ...baseHeaders(),
              ETag: cachedPage.etag,
              'Cache-Control': cachedPage.cacheControl,
              Vary: varyMerge(res.getHeader('Vary'), RENDERED_VARY),
            });
            res.end(cachedPage.body);
            return;
          }
          // The FULL url, query included: a loader that reads `?tab=info` and
          // the client that reads the same must be given the same string, or
          // the server renders one value and hydration uses another.
          // One header bag per attempt: a loader that sets a cookie appends to
          // it, and only the attempt that ANSWERS gets flushed. The three
          // attempts below (buffered probe, stream, buffered fallback) each get
          // their own, because a discarded render must not send its cookies.
          const hdrsA = newHeaderBag();
          const reqA = requestFor(req, rawUrl, '');
          reqA._headers = hdrsA;
          reqA.cache = { seconds: 0, tags: [] };
          const out = await opts.ssr.renderPage(rawUrl, { request: reqA });
          if (out && out.intent) {
            // A loader redirected or refused. That is an HTTP answer, not a
            // page: sending the page instead produced a 200 with a blank body.
            flushHeaderBag(res, hdrsA, out.intent.status);
            sendHttpIntent(res, out.intent);
            return;
          }
          // Streaming first: the shell goes out as soon as it is ready and the
          // rest follows, so a slow loader does not hold a blank document. It
          // falls back to the buffered page when the renderer cannot stream
          // (no renderToPipeableStream, or a shell with no root element), and
          // `renderPage` is then the answer — never both, because two flushes
          // would append one document to another.
          // A page that asked to be cached cannot be streamed: streaming sends
          // the document as it is produced, and a cache entry needs the whole
          // body (and its ETag) before the first byte goes out. So the probe
          // above decides — it is the same loader, on the same URL, with the
          // same request, and `revalidate()` is a decision the loader makes, not
          // a value it computes per render.
          const wantCache = reqA.cache.seconds > 0 && !req.headers.cookie && !req.headers.authorization;
          const hdrsB = newHeaderBag();
          const reqB = requestFor(req, rawUrl, '');
          reqB._headers = hdrsB;
          // A shell that throws rejects here BEFORE any byte or status was
          // written. Fall through to the buffered path so the failure is the
          // same real 500 page the buffered render produces, not a truncated 200.
          let streamed = null;
          if (!wantCache && opts.ssr.renderPageStream) {
            try {
              streamed = await opts.ssr.renderPageStream(rawUrl, { request: reqB });
            } catch (streamErr) {
              console.error(
                `[hydra] SSR stream shell failed for ${reqPath}: ${streamErr && streamErr.message ? streamErr.message : streamErr}`,
              );
              streamed = null;
            }
          }
          if (streamed && streamed.intent) {
            flushHeaderBag(res, hdrsB, streamed.intent.status);
            sendHttpIntent(res, streamed.intent);
            return;
          }
          if (streamed && streamed.stream) {
            flushHeaderBag(res, pageHeaders.concat(hdrsB), 200);
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              ...baseHeaders(),
              'Cache-Control': 'no-store',
              Vary: varyMerge(res.getHeader('Vary'), RENDERED_VARY),
              // Chunked, explicitly: a Content-Length would promise a size this
              // response does not know until the last boundary resolves.
              'Transfer-Encoding': 'chunked',
            });
            streamed.stream.pipe(res);
            streamed.stream.on('error', (err) => {
              console.error(`[hydra] SSR stream failed for ${reqPath}: ${err.message || err}`);
              res.destroy(err);
            });
            // `pipe` does NOT destroy the source when the destination goes away,
            // so a client that hung up left the render running to completion.
            // Destroying the stream is what tells the renderer to abort.
            res.on('close', () => {
              if (!streamed.stream.destroyed) streamed.stream.destroy();
            });
            return;
          }
          const hdrsC = newHeaderBag();
          const reqC = requestFor(req, rawUrl, '');
          reqC._headers = hdrsC;
          // What `revalidate(event, n)` writes into, read back after the render.
          reqC.cache = { seconds: 0, tags: [] };
          const out2 = streamed ? null : await opts.ssr.renderPage(rawUrl, { request: reqC });
          if (out2 && out2.intent) {
            flushHeaderBag(res, hdrsC, out2.intent.status);
            sendHttpIntent(res, out2.intent);
            return;
          }
          if (out2) {
            const body = opts.injectHtml ? opts.injectHtml(out2.document, nonce) : out2.document;
            // Rendered per request, so by default it must never be cached: the
            // same URL can answer differently for two visitors. A page that said
            // `revalidate(event, seconds)` in its loader ASKS for a cache, and it
            // is honoured only when the request carried no cookie — see
            // `pageCache` above for why that check is the framework's.
            const box = reqC.cache || { seconds: 0 };
            const cacheable = box.seconds > 0 && !req.headers.cookie && !req.headers.authorization;
            const etag = `W/"${createHash('sha1').update(body).digest('hex').slice(0, 20)}"`;
            const cacheControl = cacheable
              ? `public, max-age=0, s-maxage=${box.seconds}, stale-while-revalidate=${box.seconds}`
              : 'no-store';
            if (cacheable) {
              if (pageCache.size >= PAGE_CACHE_MAX_ENTRIES) {
                // Oldest first: `Map` keeps insertion order, and the entry added
                // longest ago is the one least likely to still be warm.
                const oldest = pageCache.keys().next().value;
                if (oldest !== undefined) pageCache.delete(oldest);
              }
              pageCache.set(cacheKey, {
                body,
                etag,
                cacheControl,
                expires: Date.now() + box.seconds * 1000,
              });
            }
            flushHeaderBag(res, pageHeaders.concat(hdrsC), 200);
            res.setHeader('ETag', etag);
            // `If-None-Match` on a page rendered just now: the ETag is over the
            // body we are about to send, so a match is a real "unchanged".
            if (req.headers['if-none-match'] === etag) {
              res.writeHead(304, {
                ...baseHeaders(),
                ETag: etag,
                'Cache-Control': cacheControl,
                Vary: varyMerge(res.getHeader('Vary'), RENDERED_VARY),
              });
              res.end();
              return;
            }
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              ...baseHeaders(),
              ETag: etag,
              'Cache-Control': cacheControl,
              Vary: varyMerge(res.getHeader('Vary'), RENDERED_VARY),
            });
            res.end(body);
            return;
          }
          // Matched nothing. The project's own `_404` is the right body, and
          // 404 is the right status — for the HTML the browser hydrates, so
          // the client sees the same thing the server rendered.
          const notFound = await opts.ssr.renderNotFound(rawUrl);
          if (notFound) {
            const body = opts.injectHtml ? opts.injectHtml(notFound.document, nonce) : notFound.document;
            flushHeaderBag(res, pageHeaders, 404);
            res.writeHead(404, {
              'Content-Type': 'text/html; charset=utf-8',
              ...baseHeaders(),
              'Cache-Control': 'no-store',
            });
            res.end(body);
            return;
          }
        } catch (err) {
          // A page that throws while rendering server-side still reaches the
          // browser, where React can show the route's error boundary — but the
          // shell it gets must SAY that, because a bare shell is a blank page
          // with no explanation anywhere the developer is looking. "Why is my
          // page empty" is the question this answers.
          //
          // What goes IN the notice follows the framework's one redaction policy
          // (`errorBody`). It used to build `err.message + err.loaderStack` and
          // interpolate it directly, so `NODE_ENV=production` still shipped
          // "connect ECONNREFUSED 10.0.0.5:5432 db=prod_users password=hunter2"
          // to the visitor. `escapeHtml` is not a control here: the leak is the
          // content, not the markup.
          const message = err && err.message ? err.message : String(err);
          const fullDetail = err && err.loaderStack ? `${message}\n\n${err.loaderStack}` : message;
          const ref = Math.random().toString(36).slice(2, 10);
          // A page that throws server-side is the failure a project most wants
          // reported, and it never reaches `failRequest`: the SSR path answers it
          // with an error page, deliberately.
          reportError(opts.api, {
            id: res.getHeader ? res.getHeader('X-Request-Id') || null : null,
            path: reqPath,
            method: req.method || 'GET',
            url: rawUrl,
            headers: req.headers || {},
            loaderStack: err && err.loaderStack ? err.loaderStack : null,
          }, err);
          console.error(`[hydra] SSR failed for ${reqPath} [${ref}]: ${message}`);
          const shownDetail = detailAllowed()
            ? fullDetail
            : `internal error (ref ${ref}) — set HYDRA_EXPOSE_ERRORS=1 to see the message on a non-public server`;
          try {
            const notice =
              `<div id="__hydra_ssr_error" style="font:14px/1.5 ui-monospace,monospace;` +
              `padding:16px;margin:16px;border:1px solid #cf2d56;border-radius:8px;` +
              `background:#fff5f7;color:#3a1a22;white-space:pre-wrap">` +
              `hydra: the server could not render ${escapeHtml(reqPath)}\n\n${escapeHtml(shownDetail)}` +
              `</div>`;
            // Where the notice goes is a correctness question, not styling.
            //
            // An empty `<div id="root"></div>` is a dev shell: it has no content of
            // its own, so the notice belongs inside it and the app's chrome
            // survives. A PRE-RENDERED shell already holds ANOTHER page's markup —
            // injecting into it is how `/blog/boom` answered with the home page's
            // body, status 500 and (before this fix) no notice at all. Reusing it
            // would ship one page's content as another's error, so a standalone
            // error document is the honest answer.
            let withNotice;
            const shell = fs.readFileSync(indexPath, 'utf8');
            const shown = opts.injectHtml ? opts.injectHtml(shell, nonce) : shell;
            if (shown.includes('<div id="root"></div>')) {
              // Function replacer: a replacement string would read `$&` in the
              // notice as "the match".
              withNotice = shown.replace('<div id="root"></div>', () => `<div id="root">${notice}</div>`);
            } else {
              withNotice =
                '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
                '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
                '<meta name="robots" content="noindex">\n' +
                '<title>500 — internal error</title>\n</head>\n<body>\n' +
                notice +
                '\n</body>\n</html>\n';
            }
            res.writeHead(500, {
              'Content-Type': 'text/html; charset=utf-8',
              ...baseHeaders(),
              'Cache-Control': 'no-store',
            });
            res.end(withNotice);
            return;
          } catch (shellErr) {
            console.error(`[hydra] SSR error page could not be assembled: ${shellErr && shellErr.message ? shellErr.message : shellErr}`);
            res.writeHead(500, {
              'Content-Type': 'text/plain; charset=utf-8',
              ...baseHeaders(),
              'Cache-Control': 'no-store',
            });
            res.end(`hydra: SSR failed for ${reqPath}\n\n${shownDetail}`);
            return;
          }
        }
      }

      // SPA fallback: react-router, TanStack Router and friends own every path
      // that is not a file, and a reload on /dashboard/settings has to reach
      // the app rather than a 404 page. Guarded by `wantsHtml` so an XHR that
      // happens to have no extension is never handed a page.
      if (!isNavigation || !wantsHtml || !fs.existsSync(indexPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      filePath = indexPath;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    // Headers a passing page middleware set, written before the file-server
    // branch commits its status line. Empty for a static asset (middleware
    // never runs for one), so this is a no-op on the asset path.
    flushHeaderBag(res, pageHeaders, 200);

    // Conditional GET for static files.
    //
    // Without a validator, a returning visitor re-downloads every asset it must
    // revalidate (`Cache-Control: no-cache` on HTML) and, worse, a browser that
    // does have a cached copy has no way to say "I already have this", so a page
    // reload re-transfers the shell every time. `Last-Modified` alone is too
    // coarse: it is second-resolution, and a build that runs twice in one second
    // produces two different documents with the same timestamp. The tag is
    // size+mtime in hex, which changes whenever the file does and requires no
    // hashing pass over a large dist/.
    let stat = null;
    if (!(opts.injectHtml && ext === '.html')) {
      try {
        stat = fs.statSync(filePath);
      } catch {
        stat = null;
      }
    }
    // A dev-injected HTML page is rendered per request and must not be cached;
    // everything else in a served directory is a file on disk and can be.
    const etag = stat ? `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"` : null;
    if (etag) {
      const inm = String(req.headers['if-none-match'] || '');
      const ims = String(req.headers['if-modified-since'] || '');
      const match = inm
        ? inm.split(',').some((t) => t.trim() === etag || t.trim() === '*')
        : ims
          ? Date.parse(ims) >= Math.floor(stat.mtimeMs / 1000) * 1000
          : false;
      if (match) {
        // A 304 carries no body, but it MUST repeat the validators and the
        // caching policy — a proxy that lost them on the 304 would start
        // revalidating from scratch.
        res.writeHead(304, {
          ...baseHeaders(),
          ...cacheHeaders(ext, /-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(path.basename(filePath))),
          ETag: etag,
          'Last-Modified': new Date(Math.floor(stat.mtimeMs / 1000) * 1000).toUTCString(),
        });
        res.end();
        return;
      }
    }

    // Headers for a built FILE. HTML is the one thing that must revalidate: it
    // names the hashed assets, so a cached document pins a visitor to the
    // previous release. A hashed asset is immutable by construction.
    const hasHash = /-[A-Za-z0-9_-]{8,}\.(js|css)$/.test(path.basename(filePath));
    // The project's own headers are already on the response (set once at the top
    // of the handler, with `{nonce}` substituted). Spreading them again here
    // re-introduced the literal `{nonce}` — and only on static files, which is how
    // the two paths disagreed about the same policy.
    const fileHeaders = {
      ...baseHeaders(),
      ...cacheHeaders(ext, hasHash),
      ...(etag ? { ETag: etag, 'Last-Modified': new Date(Math.floor(stat.mtimeMs / 1000) * 1000).toUTCString() } : {}),
      // An SVG is a DOCUMENT. Served same-origin with `image/svg+xml`, a crafted
      // one runs its script as a top-level page, on your origin, with your
      // cookies — the classic upload-to-XSS pivot. `sandbox` makes the document
      // opaque: no script, no same-origin access, no forms. It costs nothing for
      // the `<img src>` case, which is how an icon is actually used.
      ...(ext === '.svg' ? { 'Content-Security-Policy': 'sandbox' } : {}),
    };

    // An HTML file gets the dev-only transform, if the caller asked for one.
    // `hydra dev` uses it for the live-reload client; `preview` does not, because
    // a preview should be what production serves.
    if (opts.injectHtml && ext === '.html') {
      const html = opts.injectHtml(fs.readFileSync(filePath, 'utf8'), nonce);
      res.writeHead(200, { 'Content-Type': contentType, ...fileHeaders });
      res.end(html);
      return;
    }

    // Byte ranges, for the one thing on a static site that is actually streamed:
    // video, audio, and a PDF viewer. Without `Accept-Ranges` + a real 206, a
    // browser cannot seek: Safari refuses to play an mp4 served as a plain 200 at
    // all, and Chrome re-downloads from zero on every scrub. The parse is
    // deliberately narrow — one range, no multipart/byteranges — because the
    // multi-range form is only produced by a client asking for it explicitly, and
    // answering it wrong is worse than answering `200` with the whole file.
    const rangeHeader = String(req.headers.range || '');
    if (rangeHeader && stat && stat.size > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        const [, rawStart, rawEnd] = m;
        let start;
        let end;
        if (rawStart === '') {
          // `bytes=-500` is the LAST 500 bytes, not the first 500.
          const suffix = Number(rawEnd);
          start = Number.isFinite(suffix) && suffix > 0 ? Math.max(0, stat.size - suffix) : 0;
          end = stat.size - 1;
        } else {
          start = Number(rawStart);
          end = rawEnd === '' ? stat.size - 1 : Math.min(Number(rawEnd), stat.size - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
          // 416 must carry `Content-Range: bytes */size`; a bare 416 tells the
          // player nothing and some clients retry the same range forever.
          res.writeHead(416, {
            ...fileHeaders,
            'Content-Range': `bytes */${stat.size}`,
            'Accept-Ranges': 'bytes',
          });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': contentType,
          ...fileHeaders,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
        });
        const partial = fs.createReadStream(filePath, { start, end });
        partial.on('error', (err) => {
          console.error(`[hydra] static read failed for ${reqPath}: ${err.message || err}`);
          res.destroy();
        });
        partial.pipe(res);
        return;
      }
    }

    // Text assets are compressed when the client asked for it. Measured on a
    // real build: 508.900 bytes of JSON became 3.200 gzipped, and a page's JS
    // pays the same tax on a slow link. `no-transform` is not set, so a proxy is
    // free to do it better.
    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    const compressible = /^text\/|javascript|json|svg/.test(contentType) && !ext.match(/^\.(png|jpe?g|gif|webp|avif|woff2?|mp4|webm)$/);
    if (acceptsGzip && compressible) {
      // Async, and cached by (path, mtime, size).
      //
      // The `zlib.gzipSync` + `readFileSync` pair ran on the event loop, so two
      // hundred concurrent requests for one file serialised N full reads and N
      // full compressions while every other request waited — the framework's own
      // `Vary: Accept-Encoding` turned into a self-inflicted stall. Below ~1 KB the
      // header costs more than the saving; above it, gzip wins.
      const gz = await gzippedFile(filePath);
      if (gz) {
        res.writeHead(200, {
          'Content-Type': contentType,
          ...fileHeaders,
          'Content-Encoding': 'gzip',
          Vary: varyMerge(res.getHeader('Vary'), fileHeaders.Vary, 'Accept-Encoding'),
          'Content-Length': gz.length,
        });
        res.end(gz);
        return;
      }
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      ...fileHeaders,
      Vary: varyMerge(res.getHeader('Vary'), fileHeaders.Vary, 'Accept-Encoding'),
      'Accept-Ranges': 'bytes',
    });
    // An unhandled 'error' on a Readable is THROWN, so a file that vanished
    // between the stat above and this read (a deploy mid-flight), or `EMFILE`
    // under load, killed the process. Destroying the response is the correct
    // answer: the status line is already out.
    const fileStream = fs.createReadStream(filePath);
    fileStream.on('error', (err) => {
      console.error(`[hydra] static read failed for ${reqPath}: ${err.message || err}`);
      res.destroy();
    });
    fileStream.pipe(res);
  };

  /**
   * A gzipped copy of a built file, or null when it is not worth compressing.
   *
   * Cached by identity (path + mtime + size), which is what makes it safe: a file
   * rewritten by a rebuild has a new mtime and the entry is discarded rather than
   * serving a stale body under a fresh name. The cache is bounded and prunes the
   * oldest entries, because a long-running `serve` over a large dist/ would
   * otherwise hold every compressed asset in RAM forever.
   */
  const gzipCache = new Map();
  const GZIP_CACHE_MAX = 256;
  async function gzippedFile(filePath) {
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      return null;
    }
    if (stat.size <= 1024) return null;
    const key = `${filePath}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    const hit = gzipCache.get(key);
    if (hit) return hit;
    const raw = await fs.promises.readFile(filePath);
    const gz = await new Promise((resolve, reject) => {
      zlib.gzip(raw, { level: 6 }, (err, buf) => (err ? reject(err) : resolve(buf)));
    });
    if (gzipCache.size >= GZIP_CACHE_MAX) {
      const oldest = gzipCache.keys().next().value;
      if (oldest !== undefined) gzipCache.delete(oldest);
    }
    gzipCache.set(key, gz);
    return gz;
  }

  // Drain state, read by `/__hydra/healthz`.
  //
  // On SIGTERM the old code called `server.close()` and force-exited five
  // seconds later REGARDLESS — an in-flight SSR render was cut mid-stream, and
  // every load balancer in front of the box kept sending traffic because the
  // health endpoint answered `200 ok` right through the shutdown. A deploy on a
  // busy box therefore dropped whatever was rendering at that second. `draining`
  // flips the health answer to 503 first, which takes the process out of
  // rotation, and the grace period is spent on requests already accepted.
  let draining = false;
  let inFlight = 0;

  // Without a handler this raises an unhandled 'error' event, which kills the
  // whole process — taking the file watcher with it, so `hydra dev` died with
  // a stack trace and no rebuilds the moment the port was busy. An empty port
  // is a normal thing to hit (another dev server, a stray preview).
  //
  // The listener now settles a promise instead of only printing, so a caller
  // can tell "serving on 5174" from "gave up". Callers that need a server to
  // exist (a supervisor) reject; `dev` walks the next nine ports and only
  // complains when they are all gone.
  return new Promise((resolve, reject) => {
    let tries = 0;

    if (rateLimitState) {
      const pruneTimer = setInterval(() => {
        const now = Date.now();
        for (const [ip, record] of rateLimitState) {
          if (now >= record.resetAt) rateLimitState.delete(ip);
        }
      }, Math.max(5000, rateLimitCfg.windowMs)).unref();
      server.on('close', () => clearInterval(pruneTimer));
    }

    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && tries + 1 < portTries) {
        tries += 1;
        actualPort = port + tries;
        console.error(
          `[hydra] Port ${actualPort - 1} is already in use, trying ${actualPort}.`,
        );
        server.listen(actualPort, host);
        return;
      }
      if (err.code === 'EADDRINUSE') {
        console.error(
          `[hydra] Port ${port} is already in use. Stop the other process, or set ` +
          `"server": { "port": <other> } in hydraconfig.json.`,
        );
      } else {
        console.error(`[hydra] Server error: ${err.message}`);
      }
      // A server that is not listening is not a served site: exit non-zero so a
      // process manager sees a real failure instead of restarting a corpse.
      reject(new Error(err.code === 'EADDRINUSE' ? 'EADDRINUSE' : err.message));
    };

    server.on('error', onError);
    if (!Array.isArray(opts.allowedOrigins) || opts.allowedOrigins.filter(Boolean).length === 0) {
      if (!opts.quiet) {
        console.error(
          '[hydra] server.allowedOrigins is not set: state-changing requests (API routes, actions) ' +
            'from a non-loopback Origin are refused. Set server.allowedOrigins to your frontend origins.',
        );
      }
    }
    server.on('listening', () => {
      server.removeListener('error', onError);
      server.on('error', (err) => {
        console.error(`[hydra] Server error: ${err.message}`);
      });
      // The bound port, not the requested one. `port: 0` asks the OS for a free
      // port and the caller was still told `0` — so anything that built a URL
      // from the returned value (a test, a supervisor, a printed address) aimed
      // at nothing. On an explicit port the two are the same number.
      const bound = server.address();
      if (bound && typeof bound === 'object') actualPort = bound.port;

      // Say WHICH interface. Printing `localhost` for a 0.0.0.0 bind is how a
      // server stayed reachable from the network with nobody aware of it.
      const reach =
        host === '0.0.0.0' || host === '::'
          ? `http://${localIPv4() ?? 'localhost'}:${actualPort}/  (reachable from your network)`
          : `http://${host}:${actualPort}/`;
      if (!opts.quiet) console.log(`[hydra] Server running at ${reach}`);
      resolve({
        server,
        port: actualPort,
        /**
         * Stop advertising readiness, then close.
         *
         * `server.close()` alone is not a drain: it refuses NEW connections
         * immediately, so a load balancer polling health every second never sees
         * the 503 — it sees a refused connection and, depending on its config,
         * either fails the deploy or keeps retrying. So the socket stays open for
         * `graceMs` (one health interval) while every answer says 503, which is
         * the signal a balancer actually understands, and only then closes.
         * Requests already accepted keep running; the promise settles once they
         * are finished, so the caller's force-exit timer is a ceiling and not the
         * normal path.
         */
        drain(graceMs = 1000) {
          draining = true;
          return new Promise((resolveDrain) => {
            const close = () => {
              server.close(() => resolveDrain());
              // Idle keep-alive sockets are what make `close` hang; closing them
              // lets the promise settle as soon as real requests finish.
              if (typeof server.closeIdleConnections === 'function') {
                server.closeIdleConnections();
              }
            };
            const due = Date.now() + graceMs;
            const check = () => {
              if (inFlight === 0 && Date.now() >= due) {
                close();
                return;
              }
              const wait = Math.max(50, due - Date.now());
              setTimeout(check, Math.min(wait, 100));
            };
            check();
          });
        },
        get inFlight() {
          return inFlight;
        },
      });
    });

    server.listen(actualPort, host);
  });
}

/**
 * The server options every command passes.
 *
 * `serve`, `preview` and `dev` each built their own object, and the two
 * copies drifted: `preview` and `dev` never passed `server.allowedOrigins`
 * (so an allowlisted cross-origin POST got 403 only there) or `server.headers`
 * (so a CSP with `{nonce}` was not applied). One builder, so a new option
 * cannot be added to one command and forgotten in the other two.
 */
export function serverOptions(cwd, config, opts = {}) {
  return {
    base: normalizeBase(config.base),
    proxy: config.server?.proxy,
    bodyLimit: config.server?.bodyLimit,
    allowedOrigins: config.server?.allowedOrigins,
    rateLimit: config.server?.rateLimit,
    trustProxy: config.server?.trustProxy,
    // Off by default: middleware used to see `/api` only, and turning it on
    // for pages silently would change what an existing project answers.
    pageMiddleware: config.server?.middlewarePages === true,
    accessLog: config.server?.accessLog === true,
    cors: config.server?.cors,
    headers: config.server?.headers,
    version: opts.version,
    sha: opts.sha,
    configPath: path.join(cwd, 'hydraconfig.json'),
  };
}

export async function runPreview(cwd = process.cwd(), opts = {}) {
  // `preview` is what production serves, so it is production by default — the
  // same rule `runServe` follows. Inheriting `NODE_ENV=development` from the
  // shell shipped internal 5xx messages on the "production" preview.
  if (!process.env.NODE_ENV) {
    if (process.env.HYDRA_DEV === '1') process.env.NODE_ENV = 'development';
    else process.env.NODE_ENV = 'production';
  }
  // `.env` again, because `preview` is a separate process from the build that
  // produced the artifact and `env()` reads `process.env` at call time.
  loadProjectEnv(cwd);
  const config = readConfig(cwd);
  const outDir = path.resolve(cwd, config.outputDir || 'dist');
  const port = opts.port || config.server?.port || 5173;
  const host = opts.host || config.server?.host || '127.0.0.1';
  const indexPath = path.join(outDir, 'index.html');

  if (!fs.existsSync(outDir) || !fs.existsSync(indexPath)) {
    console.log('[hydra] Output directory or index.html not found. Running build first...');
    // Rebuild with the target this project used last time, so `preview` after
    // deleting `dist/` does not silently downgrade a node project to static and
    // then report its own API routes as missing.
    await runBuild(cwd, { target: opts.target || readBuildRecord(cwd).target });
  }

  // The server bundle renders the routes the static build could not write.
  // `preview` is meant to be what production serves, so it renders them here
  // for the same reason the real server would.
  const renderer = await createRenderer({
    cwd,
    bundlePath: path.join(cwd, SERVER_BUNDLE),
    shellPath: indexPath,
  });
  if (!renderer.available && config.rendering?.ssr !== false) {
    // Not fatal: a project with no dynamic routes has nothing to render, and
    // saying so on every preview would be noise. Say it once, plainly.
    console.log(`[hydra] SSR off: ${renderer.reason}`);
  }

  console.log('[hydra] Previewing production build:');
  // The API routes are mounted only when the artifact was built for the node
  // target. Mounting them from a static build would show a working app here and
  // a 404 after deploy — the exact gap `--target static` prints a warning
  // about, and it would be dishonest to paper over it in preview.
  const buildTarget = readBuildRecord(cwd).target || 'static';
  const apiForPreview = buildTarget === 'node' ? readApiBundle(cwd) : null;
  if (buildTarget !== 'node' && (scanApiRoutes(cwd).routes.length > 0 || fs.existsSync(path.join(cwd, MIDDLEWARE_FILE)))) {
    console.log(
      '[hydra] preview: this build is `--target static`, so src/api is not served. ' +
        'Rebuild with `hydra build --target node` to preview the API.',
    );
  }
  await serveDirectory(outDir, port, host, {
    ...serverOptions(cwd, config, opts),
    actions: readActionBundle(cwd),
    ssr: renderer.available ? renderer : null,
    api: apiForPreview,
  });
}

export async function runDev(cwd = process.cwd(), opts = {}) {
  // Two flags, and they mean different things.
  //
  // `NODE_ENV` is what LIBRARIES branch on at bundle time — React turns its dev
  // warnings and `act()` guards on with it — and `hydra dev` promises those.
  // `HYDRA_DEV` is what THIS toolchain branches on: it decides whether the
  // generated API/action bundles are re-required per request. They used to be
  // one variable's worth of behaviour spread over two places, so production
  // re-parsed its server bundle on every request (93 req/s instead of 1.258).
  process.env.NODE_ENV = 'development';
  process.env.HYDRA_DEV = '1';

  // Build first then serve with auto rebuild
  await runBuild(cwd, { dev: true });
  const config = readConfig(cwd);
  const outDir = path.resolve(cwd, config.outputDir || 'dist');
  const port = opts.port || config.server?.port || 5173;
  // Loopback by default. `hydra dev` is a local development command and it was
  // binding every interface, so on any machine without a host firewall — a
  // laptop on cafe wifi — the project directory was served to the whole network,
  // with the metadata endpoint answering the absolute path to anyone who asked.
  // Reachability is a deliberate choice: `--host 0.0.0.0`, or `server.host` in
  // hydraconfig.json, and the startup line says which one is in effect.
  const host = opts.host || config.server?.host || '127.0.0.1';

  const renderer = await createRenderer({
    cwd,
    bundlePath: path.join(cwd, SERVER_BUNDLE),
    shellPath: path.join(outDir, 'index.html'),
  });

  console.log('[hydra] Development mode active.');
  const served = await serveDirectory(outDir, port, host, {
    ...serverOptions(cwd, config, opts),
    // Re-read on every dev build, because the bundle is regenerated per build.
    actions: readActionBundle(cwd),
    // `dev` is always the node target: a dev server that dropped `src/api`
    // would make the feature impossible to develop. The static target exists
    // for the artifact, not for the loop.
    api: readApiBundle(cwd),
    ssr: renderer.available ? renderer : null,
    // The dev server injects the HMR client into every HTML response, because
    // the build wrote the file and the page has to reach the browser with it.
    injectHtml: (html, nonce) => injectHmrClient(html, '/__hydra/hmr', nonce),
    // A dev server is meant to be reachable; a taken port is normal and the
    // right answer is the next one, not a dead terminal.
    portFallback: true,
  });

  // Live reload. The rebuild already happened on every save; this is the part
  // that tells the browser, and the overlay for the case where it did not.
  const hmr = served && served.server
    ? attachSocketServer(served.server, { allowedOrigins: config.server?.allowedOrigins })
    : null;

  // Watch src/ directory for changes
  const srcDir = path.join(cwd, 'src');
  if (fs.existsSync(srcDir)) {
    let building = false;
    // A save that lands WHILE a build is running used to be dropped by
    // `if (building) return;` and the page stayed stale until the next edit.
    // Remember it and run one more build when the current one finishes.
    let queued = false;
    // A save fires several watch events; the last one is the one that matters,
    // so the rebuild is debounced rather than run per event.
    let timer = null;
    const runRebuild = async () => {
      if (building) {
        queued = true;
        return;
      }
      building = true;
      try {
        const buildInfo = await runBuild(cwd, { dev: true });
        // A successful dev rebuild asks the client to REFRESH (swap the
        // component implementations in place), not to reload. A full reload
        // resets every component's state, which is the whole difference between
        // live reload and Fast Refresh. `ok` remains the message for a plain
        // reload, used when the client cannot refresh (no registry, a bundle
        // that failed to re-import).
        if (hmr) hmr.broadcast(JSON.stringify({ type: 'refresh', entry: buildInfo?.entryUrl }));
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        console.error('[hydra] Build error:', message);
        // The last good build stays. Reloading into a broken bundle would take
        // away the working page the developer was looking at.
        if (hmr) hmr.broadcast(JSON.stringify({ type: 'error', message }));
      } finally {
        building = false;
        if (queued) {
          queued = false;
          runRebuild();
        }
      }
    };
    const rebuild = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(runRebuild, 60);
    };
    const watchers = [];
    const watcher = fs.watch(srcDir, { recursive: true }, rebuild);
    // No `error` listener is an unhandled 'error' event: an EPERM/ENOENT during
    // a directory swap took the whole dev server down.
    watcher.on('error', (err) => {
      console.error(`[hydra] file watcher error: ${err && err.message ? err.message : err}`);
    });
    watchers.push(watcher);

    // `.env` is watched too, and separately, because it lives at the project
    // root: editing it is editing what the client bundle inlines and what the
    // server reads, and a change that only takes effect after a restart is a
    // change nobody believes happened. `watchFile` polls the inode, which is
    // what makes it survive the replace-on-save an editor does — `fs.watch` on
    // a file stops firing the first time that happens.
    const envFile = path.join(cwd, '.env');
    if (fs.existsSync(envFile)) {
      fs.watchFile(envFile, { interval: 300 }, (cur, prev) => {
        if (cur.mtimeMs === prev.mtimeMs) return;
        console.log('[hydra] .env changed — rebuilding');
        rebuild();
      });
      watchers.push({ close: () => fs.unwatchFile(envFile) });
    }

    const closeWatchers = () => {
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* already closed */
        }
      }
    };
    const onStop = () => {
      closeWatchers();
      if (hmr && typeof hmr.close === 'function') {
        try {
          hmr.close();
        } catch {
          /* already closed */
        }
      }
      if (served && typeof served.server?.close === 'function') {
        try {
          served.server.close();
        } catch {
          /* already closed */
        }
      }
    };
    process.once('SIGTERM', onStop);
    process.once('SIGINT', onStop);
    if (served && served.server) {
      // The test path closes the server directly rather than signalling the
      // process; release the watchers with it so node can exit.
      served.server.once('close', () => {
        process.off('SIGTERM', onStop);
        process.off('SIGINT', onStop);
        closeWatchers();
        if (hmr && typeof hmr.close === 'function') {
          try {
            hmr.close();
          } catch {
            /* already closed */
          }
        }
      });
    }
  }
}

/**
 * `hydra run script.hys` — execute a script.
 *
 * The binary used to hand the compiled source straight to `node -`, which
 * cannot resolve the `hydra` specifier: the compiler emits
 * `import { raise_ } from 'hydra'` and node has no idea what that is. So a
 * script that used any runtime helper died with
 * `ERR_MODULE_NOT_FOUND: Cannot find package 'hydra'` — while the README
 * documents importing from `hydra`.
 *
 * Bundling it here fixes that the same way the build does, with the same
 * plugins: one resolver, not a second one that can drift.
 */
export async function runScript(cwd, file, scriptArgs = []) {
  const abs = path.resolve(cwd, file);
  if (!fs.existsSync(abs)) {
    console.error(`[hydra] cannot read ${file}`);
    return 1;
  }
  const config = readConfig(cwd);
  const pkgRoot = path.resolve(HERE, '../..');
  const { esbuild } = await loadBundlerDeps(cwd);

  const pkgNodeModules = path.join(pkgRoot, 'node_modules');
  // A private directory, not a predictable file name in shared /tmp: a local
  // user who pre-creates the name as a symlink must not redirect the write.
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-run-'));
  const outfile = path.join(outDir, 'script.mjs');
  try {
    await esbuild.build({
      entryPoints: [abs],
      bundle: true,
      write: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      outfile,
      jsx: 'automatic',
      logLevel: 'silent',
      resolveExtensions: ['.hys', '.hyx', '.hsx', '.hs', '.mjs', '.js', '.jsx', '.ts', '.tsx', '.json'],
      nodePaths: [path.join(cwd, 'node_modules'), pkgNodeModules],
      plugins: [
        runtimeSpecifierPlugin({
          hydra: path.join(pkgRoot, 'runtime', 'hydra.ts'),
          'hydra/server': path.join(pkgRoot, 'runtime', 'server.ts'),
          'hydra/client': path.join(pkgRoot, 'runtime', 'client.ts'),
        }),
        createHydraEsbuildPlugin(),
        routesEsbuildPlugin(scanRoutesSafe(cwd, config), { base: '/', cwd }),
      ],
    });
  } catch (err) {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {}
    if (!err || !err.errors) throw err;
    for (const e of err.errors) {
      const where = e.location ? `${e.location.file}:${e.location.line}:${e.location.column}: ` : '';
      console.error(`${where}${e.text}`);
    }
    return 1;
  }

  const { spawn } = await import('node:child_process');
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [outfile, ...scriptArgs], {
      cwd,
      stdio: 'inherit',
    });
    child.on('exit', (code) => {
      try {
        fs.rmSync(outDir, { recursive: true, force: true });
      } catch {}
      resolve(code || 0);
    });
  });
}

/** The route table, or an empty one — never a throw from a script runner. */
function scanRoutesSafe(cwd, config) {
  try {
    const dir = pagesDirectory(cwd, config);
    if (!dir) return EMPTY_ROUTES;
    return scanRoutes(dir);
  } catch {
    return EMPTY_ROUTES;
  }
}

/**
 * `hydra migrate <from> <to>` — rewrite a project for a version step.
 *
 * With an empty registry this prints what it looked for and exits 0: a project
 * running it after an upgrade should be told "nothing to do", not be given an
 * error that reads like the command is broken. `--dry-run` reports what WOULD
 * change; `--list` prints the registry.
 */
/**
 * `hydra explain [route]` — answer "why is this page the way it is".
 *
 * Every meta-framework makes a rendering decision per route (SSG, SSR, CSR, and
 * which chunk), and every one of them leaves the answer spread across a config
 * file, a file-naming convention, a route table and a build log. This prints the
 * decision and its reason from data the build already produced, because the
 * build is the thing that made the decision.
 *
 * It never claims more than the artifact knows: a cache lifetime is decided by
 * the loader at request time, so if a route has a loader the line says so rather
 * than guessing a number.
 */
export async function runExplain(cwd = process.cwd(), opts = {}) {
  const config = readConfig(cwd);
  const dir = pagesDirectory(cwd, config);
  if (!dir) {
    console.log('file-based routing is disabled ("routes": false in hydraconfig.json)');
    return 0;
  }
  const table = scanRoutes(dir);
  const want = opts.route || null;
  const rows = table.routes.filter((r) => !want || r.pattern === want || r.pattern === `/${want}`);

  if (rows.length === 0) {
    console.error(`[hydra] explain: no route matches ${want}`);
    const all = table.routes.map((r) => r.pattern).join(', ');
    if (all) console.error(`       routes: ${all}`);
    return 2;
  }

  // What the last build wrote, if it wrote anything: chunk sizes per route are
  // the number people actually want, and they only exist after a build.
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(cwd, '.hydra', 'metafile.json'), 'utf8'));
  } catch {
    meta = null;
  }

  for (const r of rows) {
    const serverFile = r.serverFile || null;
    const ssgOn = config.rendering?.ssg !== false;
    const hasParams = Array.isArray(r.params) && r.params.length > 0;
    // The decision, in the order the build makes it: an explicit `csr` wins, then
    // a route with no parameters is pre-rendered when SSG is on — with or without
    // a loader, and when it has one the loader ran ONCE, at build time. Anything
    // with a parameter is rendered per request unless it exported static_params.
    const rendering =
      r.rendering === 'csr'
        ? 'client only (rendering = "csr")'
        : ssgOn && !hasParams
          ? `pre-rendered at build (static)${serverFile ? ', loader ran at build time' : ''}`
          : serverFile
            ? 'server-rendered per request'
            : 'client shell (no loader, no pre-rendering)';
    console.log(`${r.pattern}`);
    console.log(`  file      : src/pages/${r.file}`);
    if (serverFile) console.log(`  server    : src/pages/${serverFile}`);
    console.log(`  rendering : ${rendering}`);
    console.log(`  params    : ${r.params && r.params.length ? r.params.join(', ') : '(none)'}`);
    if (r.meta && typeof r.meta === 'object' && r.meta.title) {
      console.log(`  title     : ${String(r.meta.title)}`);
    }
    if (ssgOn && !hasParams) {
      console.log('  cache     : static file — revalidate() in a loader only matters for per-request routes');
    } else if (serverFile) {
      console.log('  cache     : decided by the loader at request time (revalidate(event, seconds))');
    } else {
      console.log('  cache     : no loader, so no revalidate() to honour');
    }
    if (meta) {
      const chunk = Object.keys(meta.outputs || {}).find(
        (k) => k.endsWith('.js') && r.file && k.includes(path.basename(r.file, path.extname(r.file))),
      );
      if (chunk) {
        const kb = Math.round(((meta.outputs[chunk].bytes || 0) / 1024) * 10) / 10;
        console.log(`  chunk     : ${path.basename(chunk)} (${kb} KB)`);
      } else {
        console.log('  chunk     : shared bundle (no route-specific chunk found in the last build)');
      }
    } else {
      console.log('  chunk     : unknown until the next `hydra build`');
    }
    console.log('');
  }
  return 0;
}

export async function runMigrate(cwd = process.cwd(), opts = {}) {
  const { from, to, dryRun = false, list = false } = opts;

  if (list) {
    const lines = describeMigrations();
    if (lines.length === 0) {
      console.log('[hydra] no codemods registered yet');
      return 0;
    }
    for (const line of lines) console.log(`  ${line}`);
    return 0;
  }

  if (!from || !to) {
    console.error('[hydra] migrate needs a version on both sides: hydra migrate 0.15 0.16');
    console.error('       hydra migrate --list   prints what is registered');
    return 2;
  }

  const changes = migrationsFor(from, to);
  if (changes.length === 0) {
    console.log(`[hydra] no codemods registered for ${from} → ${to} — nothing to rewrite`);
    console.log(
      '       (a release that breaks source is supposed to ship one; see MIGRATING.md)',
    );
    return 0;
  }

  // Every source file the project owns. `.hyx` and `.hys` only: a codemod that
  // rewrote `.tsx` would be editing files this framework did not generate.
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(hyx|hys)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(cwd, 'src'));

  let touched = 0;
  let changedFiles = 0;
  for (const file of files) {
    const rel = path.relative(cwd, file);
    let text = fs.readFileSync(file, 'utf8');
    const before = text;
    for (const change of changes) {
      if (change.file && !change.file.test(rel)) continue;
      text = change.apply(text, rel);
      touched += 1;
    }
    if (text === before) continue;
    changedFiles += 1;
    if (dryRun) {
      console.log(`  would rewrite ${rel}`);
      continue;
    }
    fs.writeFileSync(file, text, 'utf8');
    console.log(`  rewrote ${rel}`);
  }
  console.log(
    `[hydra] migrate ${from} → ${to}: ${changedFiles} file(s) ${dryRun ? 'would change' : 'changed'} ` +
      `(${changes.length} codemod(s), ${files.length} file(s) scanned)`,
  );
  return 0;
}

/**
 * `hydra test [path]` — run the project's component tests.
 *
 * Bundles each `*.test.hys` with the same resolver, plugins and compiler the
 * build uses, runs it in its own node process, and reports what the file
 * printed. Exit code 1 if any test failed, so CI needs no parsing.
 */
export async function runTests(cwd = process.cwd(), opts = {}) {
  const config = readConfig(cwd);

  // `hydra test --routes [route]` — the contract tests that exist for every
  // route without anybody writing them. Deliberately a separate mode from the
  // `*.test.hys` runner: one runs the project's own tests, the other runs the
  // framework's checks against the project.
  if (opts.routes) {
    // `.env` first, exactly like a build and a server: a loader that needs
    // SESSION_SECRET or DATABASE_URL must fail here for the same reason it would
    // fail in production, and pass here for the same reason it would pass there.
    const envLoad = loadProjectEnv(cwd);
    if (envLoad.applied.length > 0) {
      console.log(`[hydra] .env: ${envLoad.applied.length} variable(s) loaded`);
    }
    const report = await runRouteTests(cwd, { route: opts.route || null });
    if (report.error) {
      console.error(`[hydra] route tests: ${report.error}`);
      return 1;
    }
    for (const r of report.results) {
      if (r.ok) {
        console.log(`  ok   ${r.pattern.padEnd(28)} ${r.ms} ms`);
      } else {
        console.error(`  FAIL ${r.pattern.padEnd(28)} ${r.problems.join('; ')}`);
      }
    }
    const failed = report.results.filter((r) => !r.ok).length;
    console.log(
      `[hydra] route tests: ${report.results.length - failed}/${report.results.length} loader(s) ok`,
    );
    return failed === 0 ? 0 : 1;
  }
  const pkgRoot = path.resolve(HERE, '../..');

  let files;
  if (opts.pattern) {
    const abs = path.resolve(cwd, opts.pattern);
    files = fs.existsSync(abs) && fs.statSync(abs).isFile() ? [abs] : findTestFiles(abs);
    if (files.length === 0) {
      console.error(`[hydra] no test files under ${opts.pattern}`);
      return 1;
    }
  } else {
    const root = testRoot(cwd, config);
    if (!root) {
      console.error(
        '[hydra] no test files found. Put them in tests/, next to the code, or at the root, named `*.test.hys`.',
      );
      return 1;
    }
    files = findTestFiles(root);
  }

  const { esbuild } = await loadBundlerDeps(cwd);
  const routesTable = (() => {
    try {
      const dir = pagesDirectory(cwd, config);
      return dir ? scanRoutes(dir) : EMPTY_ROUTES;
    } catch {
      return EMPTY_ROUTES;
    }
  })();

  const plugins = [
    runtimeSpecifierPlugin({
      hydra: path.join(pkgRoot, 'runtime', 'hydra.ts'),
      'hydra/server': path.join(pkgRoot, 'runtime', 'server.ts'),
      'hydra/client': path.join(pkgRoot, 'runtime', 'client.ts'),
      'hydra/test': path.join(pkgRoot, 'runtime', 'test.ts'),
    }),
    createHydraEsbuildPlugin(),
    // ONE instance of the test runtime, whichever module asks for it.
    //
    // Both the harness and the test file import `hydra/test`. Bundled
    // separately that is two module instances with two `results` arrays and two
    // `pending` queues — the harness would wait on a queue the test file never
    // pushed to, and every test reported "did not run". The runtime is the
    // shared state of a test run, so it has to be shared.
    {
      name: 'hydra-test-single-runtime',
      setup(build) {
        build.onResolve({ filter: /^hydra\/test$/ }, () => ({
          path: path.join(pkgRoot, 'runtime', 'test.ts'),
        }));
      },
    },
    routesEsbuildPlugin(routesTable, { base: normalizeBase(config.base), cwd }),
  ];

  const { file: snapFile, data: snapshots } = readSnapshots(cwd);
  // INSIDE the project, not in os.tmpdir().
  //
  // The bundle keeps react/react-dom external so node resolves them natively
  // (bundling React's CommonJS into ESM breaks on `require("stream")`). A bare
  // specifier resolves relative to the FILE, so a bundle in /tmp finds no
  // `react` — it has to sit under the project whose node_modules has it.
  // `.hydra/` is gitignored and already holds generated artifacts.
  const tmpDir = path.join(cwd, '.hydra', 'tests');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const outfile = path.join(tmpDir, 'bundle.mjs');
  // The snapshot file is written by the CHILD process, so it needs a path it can
  // reach; the parent re-reads it afterwards.
  const snapWork = path.join(tmpDir, 'snapshots.json');
  fs.writeFileSync(snapWork, JSON.stringify(snapshots, null, 2), 'utf8');

  let passed = 0;
  let failed = 0;
  const failures = [];

  try {
    for (const file of files) {
      const rel = path.relative(cwd, file);
      try {
        await bundleTest(esbuild, file, {
          cwd,
          pkgRoot,
          plugins,
          outfile,
        });
      } catch (err) {
        failed += 1;
        const detail =
          err && err.errors
            ? err.errors
                .map((e) => `${e.location ? `${path.relative(cwd, e.location.file)}: ` : ''}${e.text}`)
                .join('\n')
            : err.message || String(err);
        console.error(`FAIL ${rel}\n  = the test file does not compile:\n${indent(detail, '  ')}`);
        failures.push(rel);
        continue;
      }

      const out = await runBundle(outfile, {
        HYDRA_TEST_FILE: rel,
        HYDRA_TEST_SNAPSHOTS: snapWork,
        HYDRA_TEST_STORE: snapWork,
      });
      if (process.env.HYDRA_TEST_DEBUG) {
        console.error(`[dbg] ${rel}: code=${out.code}\nSTDOUT=${out.stdout.slice(-800)}\nSTDERR=${out.stderr.slice(0, 400)}`);
      }
      const results = parseTestOutput(out.stdout);

      if (!results) {
        // No results block means the file threw before reporting. Its stderr is
        // the whole story and must not be swallowed.
        failed += 1;
        console.error(`FAIL ${rel} — the file exited ${out.code} without reporting tests`);
        const detail = (out.stderr || out.stdout || '').trim();
        if (detail) console.error(indent(detail, '  '));
        failures.push(rel);
        continue;
      }

      for (const r of results) {
        if (r.ok) {
          passed += 1;
          console.log(`ok   ${rel} › ${r.name} (${r.ms}ms)`);
        } else {
          failed += 1;
          failures.push(rel);
          console.log(`FAIL ${rel} › ${r.name}`);
          console.log(indent(String(r.error || '').split('\n').slice(0, 12).join('\n'), '  '));
        }
      }
      if (out.stderr && out.stderr.trim() && results.every((r) => r.ok)) {
        // A test can pass and still log. Say so without failing the run.
        console.log(indent(out.stderr.trim().split('\n').slice(0, 6).join('\n'), '  '));
      }
    }
  } finally {
    // Read the snapshots the child processes wrote BEFORE removing the directory
    // they live in. Reading after the `rmSync` meant an empty diff and a
    // snapshot that was never saved — the kind of bug a green run hides
    // indefinitely.
    try {
      if (fs.existsSync(snapWork)) {
        const after = JSON.parse(fs.readFileSync(snapWork, 'utf8'));
        if (JSON.stringify(after) !== JSON.stringify(snapshots)) {
          writeSnapshots(snapFile, after);
          const changed = Object.keys(after).filter((k) => snapshots[k] !== after[k]).length;
          console.log(`[hydra] ${changed} snapshot(s) written to ${path.relative(cwd, snapFile)}`);
        }
      }
    } catch (e) {
      console.error(`[hydra] could not save snapshots: ${e.message}`);
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  console.log(
    `[hydra] ${passed} passed, ${failed} failed (${files.length} file${files.length === 1 ? '' : 's'})`,
  );
  return failed === 0 ? 0 : 1;
}

/** Indent every line of `text` by `pad`. */
function indent(text, pad) {
  return String(text)
    .split('\n')
    .map((l) => pad + l)
    .join('\n');
}

/**
 * `hydra lsp` — run the language server on stdio.
 *
 * `hydra-lsp` is the same thing under the name the editor configs use; both
 * spellings dispatch here.
 */
export async function runLsp(cwd = process.cwd()) {
  const { serve } = await import('./lsp.mjs');
  const config = readConfig(cwd);
  void config;
  return await serve(process.stdin, process.stdout, { version: VERSION });
}

// CLI entrypoint
const argv = process.argv.slice(2);
const cmd = argv[0] || 'dev';

// `--port` is the escape hatch for a taken port: editing hydraconfig.json to
// try a second port is a poor answer when you just want a server now. The value
// is also accepted as `--port=NNNN`.
let portOverride;
const portIdx = argv.findIndex((a) => a === '--port' || a.startsWith('--port='));
if (portIdx !== -1) {
  const raw = argv[portIdx].includes('=') ? argv[portIdx].split('=')[1] : argv[portIdx + 1];
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`[hydra] --port needs a number between 1 and 65535, got ${raw ?? '(nothing)'}`);
    process.exit(1);
  }
  portOverride = n;
}

// Same shape for `--host`, so the default below can actually be overridden from
// the command line when the dev server is meant to be reachable from a phone or
// a container. `--host 0.0.0.0` restores the old behaviour, explicitly.
let hostOverride;
const hostIdx = argv.findIndex((a) => a === '--host' || a.startsWith('--host='));
if (hostIdx !== -1) {
  hostOverride = argv[hostIdx].includes('=') ? argv[hostIdx].split('=')[1] : argv[hostIdx + 1];
}

// `--target` for `build`. Two values, validated here so the error names the
// command line rather than surfacing as a confusing path inside the build.
let targetOverride;
const targetIdx = argv.findIndex((a) => a === '--target' || a.startsWith('--target='));
if (targetIdx !== -1) {
  const raw = argv[targetIdx].includes('=') ? argv[targetIdx].split('=')[1] : argv[targetIdx + 1];
  if (raw !== 'node' && raw !== 'static') {
    console.error(
      `[hydra] --target must be "node" or "static", got ${raw === undefined ? '(nothing)' : `"${raw}"`}. ` +
        `There are deliberately only two.`,
    );
    process.exit(1);
  }
  targetOverride = raw;
}

// Which compiler is actually talking. A supervisor or a person debugging a
// stray server needs this, and it is the one fact that goes missing when a
// checkout is stale.
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
})();

function gitSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: path.join(HERE, '..', '..'),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
  } catch {
    return null;
  }
}

/**
 * The project directory, as a POSITIONAL argument.
 *
 * `hydra build examples/blog` used to ignore the word `examples/blog` entirely
 * and build `process.cwd()`. In a directory with no project that meant the
 * native compiler was handed the path as a FILE, compiled nothing, and printed
 * `OK: compiled 0 file(s)` with exit 0 — a command that reports success while
 * doing nothing is worse than one that fails, because nobody looks at it twice.
 *
 * The commands that take a directory are the ones whose whole job is a project.
 * `dev`, `preview` and `serve` stay on cwd: they own a port and a session, and
 * a positional path there was never documented.
 */
const positionalDir = (() => {
  const takesDir = new Set(['build', 'routes', 'analyze', 'stats', 'doctor', 'init', 'clean']);
  if (!takesDir.has(cmd)) return null;
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a || a.startsWith('-')) continue;
    // Skip a value that belongs to a flag we know takes one.
    if (rest[i - 1] === '--port' || rest[i - 1] === '--host' || rest[i - 1] === '--target') continue;
    return a;
  }
  return null;
})();

const cwd = positionalDir ? path.resolve(process.cwd(), positionalDir) : process.cwd();

if (positionalDir && !fs.existsSync(cwd)) {
  console.error(`[hydra] ${cmd}: no such directory: ${positionalDir}`);
  process.exit(1);
}
if (positionalDir && !fs.existsSync(path.join(cwd, 'hydraconfig.json'))) {
  // A missing config is legal (defaults apply), but a directory that holds no
  // project at all is almost always a typo, and building it silently is how the
  // old behaviour wasted a person's afternoon.
  const hasSource = fs.existsSync(path.join(cwd, 'src'));
  if (!hasSource) {
    console.error(`[hydra] ${cmd}: ${positionalDir} has no hydraconfig.json and no src/ — not a project`);
    process.exit(1);
  }
}

const runOpts = { port: portOverride, host: hostOverride, version: VERSION, sha: gitSha(), target: targetOverride };

// Only act when this file IS the program. Importing the runner used to start a
// dev server as a side effect, which made the server behaviour untestable.
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (!invokedDirectly) {
  // imported as a library: exports only
} else if (cmd === 'dev') {
  runDev(cwd, runOpts).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
} else if (cmd === 'run') {
  const file = argv.slice(1).find((a) => !a.startsWith('-'));
  if (!file) {
    console.error('[hydra] run requires a script file (e.g. hydra run script.hys)');
    process.exit(2);
  }
  const at = argv.indexOf(file);
  const rest = argv.slice(at + 1);
  runScript(cwd, file, rest)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
} else if (cmd === 'explain') {
  const route = argv.slice(1).find((a) => !a.startsWith('-'));
  runExplain(cwd, { route })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
} else if (cmd === 'migrate') {
  const rest = argv.slice(1);
  const dryRun = rest.includes('--dry-run');
  const list = rest.includes('--list');
  const versions = rest.filter((a) => !a.startsWith('-'));
  runMigrate(cwd, { from: versions[0], to: versions[1], dryRun, list })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
} else if (cmd === 'test') {
  const rest = argv.slice(1);
  const routes = rest.includes('--routes');
  const afterRoutes = routes ? rest[rest.indexOf('--routes') + 1] : undefined;
  const pattern = rest.find((a) => !a.startsWith('-') && a !== afterRoutes);
  runTests(cwd, {
    pattern,
    routes,
    route: afterRoutes && !afterRoutes.startsWith('-') ? afterRoutes : null,
  })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
} else if (cmd === 'lsp' || cmd === 'hydra-lsp' || cmd === 'language-server') {
  runLsp(cwd)
    .then((code) => process.exit(code || 0))
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
} else if (cmd === 'build') {
  runBuild(cwd, { target: targetOverride }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (cmd === 'routes') {
  // The table, printed. Reading it out of the bundle is not an option: the
  // whole point is to answer "what does this project's folder layout mean"
  // before and independently of a build.
  const config = readConfig(cwd);
  const wantJson = argv.includes('--json');
  const dir = pagesDirectory(cwd, config);
  if (!dir) {
    if (wantJson) console.log(JSON.stringify({ root: null, routes: [] }, null, 2));
    else console.log('file-based routing is disabled ("routes": false in hydraconfig.json)');
    process.exit(0);
  }
  const table = scanRoutes(dir);
  if (wantJson) {
    console.log(JSON.stringify(routesJson(table), null, 2));
  } else {
    console.log(routeTable(table));
  }
  if (table.errors_diagnostics.length > 0) {
    console.error('\n' + table.errors_diagnostics.map((d) => `error: ${d}`).join('\n'));
    process.exit(1);
  }
} else if (cmd === 'serve' || cmd === 'start') {
  // `serve` is the deployment name; `start` is the one npm scripts reach for.
  // Both were documented in the README and neither existed in the CLI, which
  // treated the word as a file to compile and answered
  // "cannot read serve: No such file or directory".
  runServe(cwd, runOpts).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
} else if (cmd === 'preview') {
  // A preview that cannot bind is a failed preview, exit 1. Staying alive
  // while serving nothing is what turned a busy port into 12,485 restarts
  // under a process manager.
  runPreview(cwd, runOpts).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
} else {
  console.error(`[hydra] Unknown command: ${cmd}`);
  process.exit(1);
}
