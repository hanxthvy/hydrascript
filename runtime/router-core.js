// [xihanzu-NR]
/**
 * Route matching, shared by the compiler-side scanner and the runtime.
 *
 * This file exists as plain JavaScript for exactly one reason: there must be
 * ONE matcher. The CLI needs it to enumerate routes and the browser needs it to
 * resolve the current URL, and two implementations of the same rule is the bug
 * this repository has already been bitten by more than once — a build that
 * agrees with itself and a page that does not is exactly what a duplicated
 * source of truth produces.
 *
 * No dependencies, no imports, no build step. `packages/cli/router.mjs` imports
 * it directly under Node; `runtime/hydra.ts` imports it through esbuild when a
 * page is bundled.
 */

/**
 * Rank a pattern segment. Lower is more specific, and matching relies on the
 * route table already being sorted this way.
 */
export const SEGMENT_RANK = { literal: 0, group: 0, param: 1, catchall: 2 };

/**
 * Compare two routes so the more specific one sorts first.
 *
 * Segment by segment, left to right: a literal beats a param, which beats a
 * catch-all. The tiebreak (shorter, then alphabetical) only ever applies
 * between routes that cannot both match the same URL, so it decides the order
 * the table is *read* in, never which route answers.
 */
export function compareRoutes(a, b) {
  const shared = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < shared; i++) {
    const ra = SEGMENT_RANK[a.segments[i].kind] ?? 3;
    const rb = SEGMENT_RANK[b.segments[i].kind] ?? 3;
    if (ra !== rb) return ra - rb;
  }
  if (a.segments.length !== b.segments.length) return a.segments.length - b.segments.length;
  return String(a.pattern).localeCompare(String(b.pattern));
}

/**
 * Decode a URL path ONCE, segment by segment, at the routing boundary.
 *
 * The single canonical decode. Callers route on the RAW path (`matchRoute`
 * decodes through `pathSegments`, which uses the same `decodePart`) and hand
 * middleware the decoded path this returns — so a guard on `req.path` and the
 * route that answers see the SAME string. Decoding the already-decoded path a
 * second time is what let `/api/%2561dmin` pass a guard on `/api/admin`.
 *
 * A malformed escape stays literal rather than throwing: the URL simply will
 * not match, and the caller's 404 is the right answer.
 */
export function decodePath(urlPath) {
  let withoutQuery = String(urlPath ?? '/').split('#')[0].split('?')[0];
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    withoutQuery = withoutQuery.replace(/\/+$/, '');
  }
  const trimmed = withoutQuery.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '') return '/';
  // Segments joined plainly: a segment whose decode contains `/` makes the guard
  // read MORE path than the matcher (which keeps it one segment), so a guard can
  // only become stricter, never skip a route `/admin%2Fsecret` could hit.
  return '/' + trimmed.split('/').map(decodePart).join('/');
}

/** Split an already-decoded path into segments. `/` is the empty list. */
function splitSegments(urlPath) {
  const raw = String(urlPath ?? '/');
  // A query string or hash is not part of the route.
  let withoutQuery = raw.split('#')[0].split('?')[0];
  // A trailing slash is the same route as no trailing slash. A pre-rendered page
  // is served at `/notes/` (a directory index), so without this the client
  // matched nothing on its own HTML and rendered an EMPTY route where the server
  // had rendered the page: React #418, and only on a pre-rendered route.
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    withoutQuery = withoutQuery.replace(/\/+$/, '');
  }
  // Stripping the trailing slashes of `/` leaves the empty string, and
  // `''.split('/')` is `['']` — one empty segment, which matches nothing. The
  // root URL has to become the empty LIST, or `/` stops resolving to `/`.
  const trimmed = withoutQuery.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '') return [];
  return trimmed.split('/');
}

/** Split a URL path into decoded segments. `/` is the empty list. */
export function pathSegments(urlPath) {
  return splitSegments(urlPath).map(decodePart);
}

function decodePart(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    // A malformed escape is a literal, not a crash: the URL simply will not
    // match a route, and the not-found page is the right answer.
    return part;
  }
}

/**
 * Assign a param WITHOUT going through the prototype chain.
 *
 * A route file may be named `[__proto__].hys` or `[constructor].hys`, and plain
 * assignment treats those as slots rather than keys: `params.__proto__ = 'x'` is
 * silently dropped for a string, and with an ARRAY it REPLACES the params
 * object's prototype — so the page renders with params that are not what the URL
 * said, and `params.slug` now resolves through attacker-chosen data. Defining an
 * own property bypasses the setter and keeps the object's shape (`{}`), so
 * existing code that assumes a normal object keeps working.
 */
function setParam(params, name, value) {
  Object.defineProperty(params, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Match one route's segments against a URL's segments.
 *
 * Returns the params object, or `null`. No backtracking: this pattern language
 * has no alternation, so a single left-to-right pass is complete.
 */
export function matchSegments(urlParts, patternParts) {
  const params = {};
  let i = 0;

  for (let p = 0; p < patternParts.length; p++) {
    const seg = patternParts[p];
    if (seg.kind === 'group') continue;

    if (seg.kind === 'catchall') {
      const rest = urlParts.slice(i);
      if (rest.length === 0 && !seg.optional) return null;
      setParam(params, seg.name, rest);
      return params;
    }

    if (i >= urlParts.length) return null;
    const value = urlParts[i];
    i += 1;

    if (seg.kind === 'param') {
      setParam(params, seg.name, value);
    } else if (seg.value !== value) {
      return null;
    }
  }

  return i === urlParts.length ? params : null;
}

/**
 * Resolve a URL path against a sorted route table.
 *
 * Returns `{ route, params }`, or `null` when nothing matches. The first match
 * wins and the table is sorted by specificity at generation time, so there is
 * no second pass and no scoring here.
 */
export function matchRoute(urlPath, routes) {
  return matchSegmentsOf(pathSegments(urlPath), routes);
}

/**
 * Resolve a path that has ALREADY been decoded once, without decoding again.
 *
 * The server boundaries decode once (`decodePath`) and hand the result both to
 * middleware and to this. Matching the decoded string with `matchRoute` would
 * decode a second time, so `/dashboard/%2561dmin` reached `/dashboard/admin`
 * while the guard read the harmless form.
 */
export function matchDecoded(decodedPath, routes) {
  return matchSegmentsOf(splitSegments(decodedPath), routes);
}

function matchSegmentsOf(parts, routes) {
  for (const route of routes || []) {
    const params = matchSegments(parts, route.segments || []);
    if (params) return { route, params };
  }
  return null;
}

/** The query string of a URL path, as an object. */
export function parseQuery(urlPath) {
  const raw = String(urlPath ?? '');
  const at = raw.indexOf('?');
  if (at === -1) return {};
  const withoutHash = raw.slice(at + 1).split('#')[0];
  const out = {};
  for (const pair of withoutHash.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? '' : pair.slice(eq + 1);
    // Same reason as route params: `?constructor=a` must be a key, not a
    // replacement for the object's own method, and `?__proto__=` must survive.
    setParam(out, decodePart(key), decodePart(value));
  }
  return out;
}

/**
 * Pick the page component out of a loaded module.
 *
 * One rule, used by the runtime and by the pre-render pass, so a page renders
 * the same in both: `default` if it was exported, otherwise the first exported
 * PascalCase function. A file that exports neither is not a page, and saying so
 * is the caller's job — this returns null rather than guessing.
 */
export function pickPageComponent(mod) {
  if (!mod) return null;
  if (typeof mod.default === 'function') return mod.default;
  const named = Object.keys(mod).filter(
    (k) => k !== 'default' && typeof mod[k] === 'function' && /^[A-Z]/.test(k),
  );
  return named.length > 0 ? mod[named[0]] : null;
}
