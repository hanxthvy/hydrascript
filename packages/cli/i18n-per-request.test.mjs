// [xihanzu-NR]
/**
 * A loader's `set_i18n()` belongs to ITS request, not to the process.
 *
 * The bug this locks: the loader ran before the request's AsyncLocalStorage
 * store was opened, so `set_i18n` found no seed and wrote the module-global
 * catalog. Two concurrent requests for `?lang=en` and `?lang=id` then rendered
 * in whichever one called it last — each visitor's page silently in the other's
 * language, and nothing failed. The runtime now opens the store before the
 * loader and carries the catalog into the seed the render reads.
 *
 * Driven against the real runtime module (bundled with esbuild, the same way
 * `cookies.test.mjs` reaches `runtime/server.ts`), because the property is
 * "two async chains cannot see each other's catalog" — that is not observable
 * by reading the code.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
// React must resolve from the bundle's own location, so it is written inside an
// example that has the dependency installed.
const OUT_DIR = path.join(ROOT, 'examples', 'blog');

const runtime = await (async () => {
  const esbuild = await import('esbuild');
  const outfile = path.join(OUT_DIR, `.i18n-runtime-${process.pid}.mjs`);
  try {
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'runtime', 'hydra.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      outfile,
      logLevel: 'silent',
      // Entry lives in `runtime/`, which has no `node_modules`; React comes
      // from the example checkout that does.
      nodePaths: [path.join(OUT_DIR, 'node_modules')],
      plugins: [
        {
          name: 'hydra-routes-stub',
          setup(build) {
            build.onResolve({ filter: /^hydra:routes$/ }, () => ({ path: 'routes', namespace: 'hydra-routes' }));
            build.onLoad({ filter: /.*/, namespace: 'hydra-routes' }, () => ({
              contents: [
                'export const routes = [];',
                'export const pages = {};',
                'export const lazyPages = {};',
                'export const primedPages = {};',
                'export const pageLayouts = {};',
                'export const pageErrors = {};',
                'export const notFound = null;',
                'export const hasNotFound = false;',
                'export const base = "/";',
                'export const pageMeta = {};',
                'export const shellMeta = { title: null, description: null };',
              ].join('\n'),
              loader: 'js',
            }));
          },
        },
      ],
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    fs.rmSync(outfile, { force: true });
  }
})();

const { t, set_i18n, __enter_ssr_seed, __with_ssr_seed, __set_async_local_storage } = runtime;
const TABLE = { routes: [], pages: {}, lazyPages: {}, primedPages: {}, pageLayouts: {}, pageErrors: {}, notFound: null, hasNotFound: false, base: '/', pageMeta: {}, shellMeta: { title: null, description: null } };

test('the runtime exposes the per-request pieces the server relies on', () => {
  for (const fn of [t, set_i18n, __enter_ssr_seed, __with_ssr_seed, __set_async_local_storage]) {
    assert.equal(typeof fn, 'function');
  }
});

// Without an injected store the per-request path does not exist at all, and
// every later assertion here would pass trivially against the module slot.
__set_async_local_storage(AsyncLocalStorage);

const YIELD = () => new Promise((resolve) => setTimeout(resolve, 0));

/** What the generated `loadFor` + `withRequest` do for ONE request, in order. */
async function renderRequest(pattern, url, catalog, stagger) {
  const seed = { table: TABLE, path: pattern, url };
  // `loadFor` runs the loader here, with the store already open.
  __enter_ssr_seed(seed);
  const loaderCatalog = catalog;
  for (let i = 0; i < stagger; i++) await YIELD();
  set_i18n(loaderCatalog);
  for (let i = 0; i < 8 - stagger; i++) await YIELD();
  const data = { lang: Object.values(loaderCatalog)[0] };
  return __with_ssr_seed({ ...seed, data }, () => t('hello'));
}

test('concurrent requests each render their own loader catalog', async () => {
  for (let round = 0; round < 25; round++) {
    const [en, id] = await Promise.all([
      renderRequest('/page', '/page?lang=en', { hello: `hello-en-${round}` }, 1),
      renderRequest('/page', '/page?lang=id', { hello: `halo-id-${round}` }, 3),
    ]);
    assert.equal(en, `hello-en-${round}`, `round ${round}: the en request rendered another catalog`);
    assert.equal(id, `halo-id-${round}`, `round ${round}: the id request rendered another catalog`);
  }
});

test('a catalog set outside any request still does not leak into one', async () => {
  // The browser's / SSG's module slot. A server request must not be painted
  // with it, or a visitor sees the build's language.
  set_i18n({ hello: 'module-slot' });
  const out = await renderRequest('/page', '/page?lang=en', { hello: 'request-catalog' }, 0);
  assert.equal(out, 'request-catalog');
});

test('one request after another does not inherit the previous seed', async () => {
  const first = await renderRequest('/page', '/page?lang=en', { hello: 'first' }, 0);
  // No `set_i18n` in this second request: it must fall back to the module slot
  // / global catalog, never to the first request's.
  const seed = { table: TABLE, path: '/page', url: '/page?lang=id' };
  __enter_ssr_seed(seed);
  await YIELD();
  const second = __with_ssr_seed({ ...seed, data: null }, () => t('hello'));
  assert.equal(first, 'first');
  assert.notEqual(second, 'first', 'a later request rendered the previous request\'s catalog');
});
