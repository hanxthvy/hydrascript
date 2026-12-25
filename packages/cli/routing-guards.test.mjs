// [xihanzu-NR]
/**
 * One-decode routing, and the guards that depend on it.
 *
 * Every case here is the same defect in a different doorway: the layer that
 * decides whether a request may proceed and the layer that decides which code
 * answers it were reading DIFFERENT strings (once- vs twice-decoded), or the
 * guard sat behind a door it does not cover (`/__hydra/data`, `index.html`), or
 * a broken gate was treated as an open one.
 *
 * Run: node --test packages/cli/routing-guards.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { serveDirectory } = await import('./runner.mjs');
const { handlePageMiddleware, handleApiRequest, isPageRequest } = await import('./api-routes.mjs');
const { decodePath, matchDecoded, matchRoute } = await import('../../runtime/router-core.js');

const ROUTES = [
  {
    pattern: '/dashboard/admin',
    segments: [
      { kind: 'literal', value: 'dashboard' },
      { kind: 'literal', value: 'admin' },
    ],
    handlers: {},
  },
  {
    pattern: '/dashboard/:id',
    segments: [
      { kind: 'literal', value: 'dashboard' },
      { kind: 'param', name: 'id' },
    ],
    handlers: {},
  },
];

function makeDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-guard-'));
  const all = {
    'index.html': '<html><body><div id="root"></div></body></html>',
    ...files,
  };
  for (const [name, body] of Object.entries(all)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return dir;
}

async function withServer(dir, opts, fn) {
  const { server } = await serveDirectory(dir, 0, '127.0.0.1', { quiet: true, ...opts });
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function request(port, urlPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function fakeRes() {
  return {
    status: null,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    getHeader(name) {
      return this.headers[name];
    },
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, headers || {});
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
    },
  };
}

/**
 * An api bundle shaped like the generated one.
 *
 * `match` records the string it was handed and answers from a literal table: the
 * subject under test is WHICH string reaches it — the same one the middleware
 * read — not the matcher, which is covered by router-core's own tests.
 */
function writeApiBundle(dir, { middleware = null, hooks = {}, routes = {} } = {}) {
  const file = path.join(dir, '.hydra', 'api.cjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A route value is the handler's SOURCE: a function is stringified, anything
  // else is returned as JSON. That lets a test make a handler that throws as
  // easily as one that answers.
  const table = Object.entries(routes).map(([pattern, handler]) => ({
    pattern,
    handler,
    // Literal segments only, so the bundle matches with the REAL `matchDecoded`
    // and the test exercises the actual one-decode rule.
    segments: pattern
      .split('/')
      .filter(Boolean)
      .map((value) => ({ kind: 'literal', value })),
  }));

  // Object-method shorthand (`on_request(event) {…}`) is not an expression; its
  // stringified form needs a `function` head before it can be a value.
  const fn = (v) =>
    typeof v === 'function'
      ? '(' + v.toString().replace(/^[A-Za-z_$][\w$]*\s*\(/, 'function (') + ')'
      : 'null';
  const source = (v) => (typeof v === 'function' ? v.toString() : '() => (' + JSON.stringify(v) + ')');
  fs.writeFileSync(
    file,
    [
      'const seen = [];',
      `const { matchDecoded } = require(${JSON.stringify(
        path.resolve(import.meta.dirname, '../../runtime/router-core.js'),
      )});`,
      'const routes = [' +
        table
          .map(
            (r) =>
              '{ pattern: ' +
              JSON.stringify(r.pattern) +
              ', file: ' +
              JSON.stringify(r.file + '.hys') +
              ', segments: ' +
              JSON.stringify(r.segments) +
              ', handlers: { get: ' +
              source(r.handler) +
              ' } }',
          )
          .join(',\n') +
        '];',
      'module.exports = {',
      '  seen,',
      '  match: (url) => {',
      '    seen.push(url);',
      '    return matchDecoded(url, routes);',
      '  },',
      `  middleware: ${fn(middleware)},`,
      `  hooks: { on_request: ${fn(hooks.on_request)},`,
      '           on_error: null },',
      '};',
    ].join('\n'),
    'utf8',
  );
  return file;
}

// ---------------------------------------------------------------------------
// One decode: guard and route agree
// ---------------------------------------------------------------------------

test('one decode: a double-encoded segment does not reach the route a guard allowed', () => {
  const once = decodePath('/dashboard/%61dmin');
  const twice = decodePath('/dashboard/%2561dmin');
  assert.equal(once, '/dashboard/admin', 'a single escape decodes once');
  assert.equal(twice, '/dashboard/%61dmin', 'an escaped percent stays a percent');
  assert.equal(matchDecoded(once, ROUTES).route.pattern, '/dashboard/admin');
  // A param route may still match — but never the LITERAL route the guard was
  // written for, and its param is the encoded text, not `admin`.
  const twiceHit = matchDecoded(twice, ROUTES);
  assert.notEqual(twiceHit && twiceHit.route.pattern, '/dashboard/admin');
  assert.deepEqual(twiceHit && twiceHit.params, { id: '%61dmin' });
  // The same pair through the raw-path entry point, which is what the client and
  // the compiler use: exactly one decode either way.
  assert.equal(matchRoute('/dashboard/%61dmin', ROUTES).route.pattern, '/dashboard/admin');
  assert.notEqual(matchRoute('/dashboard/%2561dmin', ROUTES).route.pattern, '/dashboard/admin');
});

test('one decode: page middleware reads the path the renderer will match', async () => {
  const dir = makeDir();
  const bundle = writeApiBundle(dir, {
    middleware: function (req) {
      globalThis.__seenPath = req.path;
      return null;
    },
  });
  const req = { method: 'GET', url: '/dashboard/%2561dmin', headers: {} };
  const res = fakeRes();
  await handlePageMiddleware(req, res, '/dashboard/%61dmin', bundle, { decoded: true });
  const seen = globalThis.__seenPath;
  delete globalThis.__seenPath;
  assert.equal(seen, '/dashboard/%61dmin', 'the guard sees the once-decoded path');
  assert.equal(matchDecoded(seen, ROUTES).route.pattern, '/dashboard/:id', 'and the route matcher agrees');
  assert.notEqual(matchDecoded(seen, ROUTES).route.pattern, '/dashboard/admin');
});

test('one decode: the API layer matches what its own middleware saw', async () => {
  const dir = makeDir();
  const api = writeApiBundle(dir, {
    routes: { '/api/admin': { reached: true } },
    middleware: function (req) {
      if (req.path.startsWith('/api/admin')) return [{ error: 'blocked' }, 403];
      return null;
    },
  });
  await withServer(dir, { api }, async (port) => {
    // Double-encoded: ONE decode leaves `/api/%61dmin`, so the guard allows it
    // AND the matcher sees the same harmless string and answers 404. The bug was
    // the matcher decoding a second time to `/api/admin` and reaching the handler.
    const double = await request(port, '/api/%2561dmin');
    assert.equal(double.status, 404, double.body);
    assert.match(double.body, /api_route_not_found/);
    assert.deepEqual(require(api).seen, ['/api/%61dmin'], 'middleware and matcher saw the same string');

    // Single-encoded: one decode IS `/api/admin`, and the guard stops it.
    const single = await request(port, '/api/%61dmin');
    assert.equal(single.status, 403, single.body);
  });
});

test('one decode: SSR renderer matches the decoded path it was handed', async () => {
  // The renderer's `match` is built on `matchDecoded(decodePath(url))`; prove the
  // decode count on the two inputs that used to disagree.
  assert.equal(matchDecoded(decodePath('/dashboard/%61dmin'), ROUTES).route.pattern, '/dashboard/admin');
  assert.notEqual(matchDecoded(decodePath('/dashboard/%2561dmin'), ROUTES).route.pattern, '/dashboard/admin');
});

// ---------------------------------------------------------------------------
// Guard coverage: every door to a guarded page
// ---------------------------------------------------------------------------

test('the data endpoint runs the page middleware for its target', async () => {
  const dir = makeDir();
  writeApiBundle(dir, {
    middleware: function (req) {
      if (req.path.startsWith('/dashboard')) return [{ nope: true }, 403];
      return null;
    },
  });
  let loaded = null;
  const ssr = {
    available: true,
    match: () => null,
    async load(url) {
      loaded = url;
      return { pattern: '/dashboard/:id', params: { id: 'x' }, data: { secret: 1 } };
    },
  };
  const api = path.join(dir, '.hydra', 'api.cjs');
  await withServer(dir, { ssr, api, pageMiddleware: true }, async (port) => {
    const res = await request(port, '/__hydra/data?url=%2Fdashboard%2F42');
    assert.equal(res.status, 403, res.body);
    assert.equal(loaded, null, 'the loader must not run for a refused page');
  });
});

test('<path>/index.html is a page request, so the guard still runs', async () => {
  assert.equal(isPageRequest('GET', '/dashboard/index.html'), true);
  assert.equal(isPageRequest('GET', '/assets/app.js'), false);

  const dir = makeDir({ 'dashboard/index.html': '<html><body>guarded</body></html>' });
  writeApiBundle(dir, {
    middleware: function (req) {
      if (req.path.startsWith('/dashboard')) return [{ nope: true }, 403];
      return null;
    },
  });
  const api = path.join(dir, '.hydra', 'api.cjs');
  await withServer(dir, { api, pageMiddleware: true }, async (port) => {
    const res = await request(port, '/dashboard/index.html');
    assert.equal(res.status, 403, res.body);
    assert.doesNotMatch(res.body, /guarded/);
  });
});

// ---------------------------------------------------------------------------
// A broken gate is closed
// ---------------------------------------------------------------------------

test('on_request that throws answers 500 instead of letting the request through', async () => {
  const dir = makeDir();
  writeApiBundle(dir, {
    hooks: {
      on_request() {
        throw new Error('gate is broken');
      },
    },
  });
  const api = path.join(dir, '.hydra', 'api.cjs');
  await withServer(dir, { api }, async (port) => {
    const res = await request(port, '/anything');
    assert.equal(res.status, 500, res.body);
    assert.match(res.body, /hook_threw/);
  });
});

test('an API bundle that will not load fails the request, not the hook', async () => {
  const dir = makeDir();
  const api = path.join(dir, '.hydra', 'api.cjs');
  fs.mkdirSync(path.dirname(api), { recursive: true });
  fs.writeFileSync(api, 'module.exports = {;\n', 'utf8');
  await withServer(dir, { api }, async (port) => {
    const res = await request(port, '/anything');
    assert.equal(res.status, 500, res.body);
    assert.match(res.body, /api_bundle_missing/);
  });
});

test('hook headers leave with the real status, so a 500 drops their cookie', async () => {
  const dir = makeDir();
  const api = writeApiBundle(dir, {
    routes: {
      '/api/boom': () => {
        throw new Error('handler exploded');
      },
    },
    hooks: {
      on_request(event) {
        event._headers.push(['Set-Cookie', 'session=stale']);
      },
    },
  });
  await withServer(dir, { api }, async (port) => {
    const res = await request(port, '/api/boom');
    assert.equal(res.status, 500, res.body);
    assert.equal(res.headers['set-cookie'], undefined, 'a 5xx must not carry the cookie');
  });
});

test('hook headers ride a passing request out with a 200', async () => {
  const dir = makeDir();
  const api = writeApiBundle(dir, {
    routes: { '/api/ok': { ok: true } },
    hooks: {
      on_request(event) {
        event._headers.push(['Set-Cookie', 'session=fresh']);
      },
    },
  });
  await withServer(dir, { api }, async (port) => {
    const res = await request(port, '/api/ok');
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.headers['set-cookie'], ['session=fresh']);
  });
});
