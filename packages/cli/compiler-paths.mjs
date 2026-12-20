// [xihanzu-NR]
/**
 * Where the compiler lives.
 *
 * One place decides, so the build, the semantic check, the LSP and the esbuild
 * plugin cannot disagree about which binary to run. `bin/hydra.js` sets
 * `HYDRA_COMPILER_DIR` when the binary came from a per-platform package, which
 * keeps its addon next to its own `hydra`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function compilerDir() {
  const dir = process.env.HYDRA_COMPILER_DIR;
  return dir && fs.existsSync(dir) ? dir : path.join(HERE, '..', '..', 'bin');
}

/**
 * Candidate files, in priority order: the env override, then the compiler
 * directory, then the checkout's own `bin/`.
 */
export function compilerPaths() {
  const dir = compilerDir();
  const name = process.platform === 'win32' ? 'hydra.exe' : 'hydra';
  return {
    addons: [process.env.HYDRA_NATIVE, path.join(dir, 'hydra.node')].filter(Boolean),
    clis: [process.env.HYDRA_COMPILER, path.join(dir, name), path.join(HERE, '..', '..', 'bin', name)].filter(
      Boolean,
    ),
  };
}

/** The first existing candidate of one kind ('addon' | 'cli'), or null. */
export function findCompilerPath(kind) {
  const list = kind === 'addon' ? compilerPaths().addons : compilerPaths().clis;
  return list.find((p) => fs.existsSync(p)) || null;
}
