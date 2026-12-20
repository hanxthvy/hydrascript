// [xihanzu-NR]
/**
 * `hydra/server` — helpers that only make sense on a server.
 *
 * Importing this from a file that reaches the client bundle is a BUILD ERROR,
 * not a runtime surprise, because a bundler can see the import and a browser
 * cannot resolve `node:fs`. The refusal happens in two places and both matter:
 *
 *   - The compiler refuses it in a `.hyx` file, because a `.hyx` module is a
 *     component module and components render on the client.
 *   - The build refuses it in the client bundle, naming the file that imported
 *     it, so a `.hys` that pulls it in transitively is caught too.
 *
 * What belongs here is the short list a build actually needs: reading a file at
 * build time, and reading an environment variable that must never reach the
 * browser. Anything longer is a framework, and this is not one.
 *
 * The SSG pass resolves this module for real. The client pass does not resolve
 * it at all.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

export interface Env {
  /** Read a variable, or throw. A missing required variable is a config bug. */
  require(name: string): string
  /** Read a variable, `fallback` when it is absent or empty. */
  get(name: string, fallback?: string): string | undefined
  /** Every variable starting with `PUBLIC_`, which the client may also see. */
  public(): Record<string, string>
}

/**
 * `env("NAME")` — the server's environment, with `PUBLIC_` separated.
 *
 * The split is the point. `PUBLIC_*` is what the client is allowed to know, and
 * everything else stays here. A build that finds a non-public name referenced
 * from a client file fails, rather than shipping the value.
 */
export function env(name: string, fallback?: string): string | undefined {
  const v = typeof process !== 'undefined' && process.env ? process.env[name] : undefined
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback
    return undefined
  }
  return v
}

/** `env_require("NAME")` — `env`, but a missing value is an error, not `undefined`. */
export function env_require(name: string): string {
  const v = env(name)
  if (v === undefined) {
    throw new Error(
      `hydra/server: ${name} is not set. Add it to .env, or use env("${name}", default) ` +
        `if a default is genuinely fine.`,
    )
  }
  return v
}

/** `public_env()` — every `PUBLIC_` variable, which the client build may inline. */
export function public_env(): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof process === 'undefined' || !process.env) return out
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('PUBLIC_') && v !== undefined) out[k] = v
  }
  return out
}

/**
 * `read_text(path)` — a file's contents, for content that is read at BUILD time.
 *
 * Deliberately text only, and deliberately synchronous: this is called from a
 * loader during pre-rendering, where a promise buys nothing and a missing file
 * should stop the build with the path in the message.
 */
export function read_text(path: string): string {
  // Resolved lazily so the module can be TYPED and imported in a project that
  // never calls it; a static `import fs` would make every consumer pull node:fs.
  const req = (globalThis as any).require
  if (typeof req !== 'function') {
    throw new Error('hydra/server: read_text() is not available in this runtime')
  }
  const fs = req('node:fs')
  try {
    return fs.readFileSync(path, 'utf8')
  } catch (e: any) {
    throw new Error(`hydra/server: cannot read ${path} — ${e && e.message ? e.message : e}`)
  }
}

/* ------------------------------------------------------------------ headers
 *
 * A loader, an action and an API handler all receive one `event` object, and
 * none of them owns the response. Setting a cookie used to be impossible from
 * any of the three: `Set-Cookie` appeared nowhere in this package, so every
 * project that needed a login hand-rolled a second HTTP layer beside the one
 * the framework already had.
 *
 * What these functions do is append to a list on the event. The runner flushes
 * that list onto the response right before `writeHead`, which is the only
 * moment it can be done safely — and the one place that can drop cookies for a
 * 5xx, because a failing request must not rewrite the visitor's session.
 */

/** The per-request header list, created on first use. */
function headerBag(event: any): any[] {
  if (!event || typeof event !== 'object') {
    throw new Error('hydra/server: expected the event argument (the one your loader/action receives)')
  }
  if (!Array.isArray(event._headers)) event._headers = []
  return event._headers
}

/**
 * `revalidate(event, seconds)` — let this page be cached for `seconds`.
 *
 * It is a REQUEST, not a command: the server decides, and it only obliges when
 * the request carried no `Cookie` header. A page that was rendered for a
 * signed-in visitor must never be handed to the next one, and "the loader
 * remembered to check" is not a guarantee a framework can build a cache on.
 *
 * `seconds = 0` means "do not cache" and is the default for every page.
 */
export function revalidate(event: any, seconds: number, tags: string[] = []): void {
  if (!event || typeof event !== 'object') {
    throw new Error('hydra/server: revalidate() needs the event argument')
  }
  const box = event.cache
  const raw = Math.trunc(Number(seconds))
  if (!Number.isFinite(raw)) {
    throw new Error(`hydra/server: revalidate() seconds must be a number, got ${JSON.stringify(seconds)}`)
  }
  // A ceiling, because `s-maxage` is written straight into `Cache-Control` and a
  // page asking for ten years keeps a stale copy alive longer than the app will.
  // One year is longer than any content this framework serves stays true.
  const n = Math.min(REVALIDATE_MAX_SECONDS, Math.max(0, raw))
  if (!box || typeof box !== 'object') return
  box.seconds = n
  box.tags = Array.isArray(tags) ? tags.map(String) : []
}

/** RFC 7230 `token`: a header name, and nothing that could end the line early. */
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

/**
 * The longest `revalidate()` a page may ask for: one year.
 *
 * Longer than any content this framework serves stays true, and a `s-maxage`
 * pointing a decade out is a mistake that outlives the deployment that made it.
 */
const REVALIDATE_MAX_SECONDS = 60 * 60 * 24 * 365

/** `set_header(event, "X-Thing", "1")` — any response header, from a handler. */
export function set_header(event: any, name: string, value: any): void {
  const n = String(name)
  const v = String(value)
  // Checked where the value is MADE. Node throws out of `writeHead` for both of
  // these, which at request time is a 500 with no line to blame; here it is the
  // handler's own line.
  if (!HEADER_NAME_RE.test(n)) {
    throw new Error(`hydra/server: ${JSON.stringify(n)} is not a valid header name`)
  }
  if (/[\x00-\x1f\x7f]/.test(v)) {
    throw new Error(`hydra/server: header ${n} contains CR, LF or NUL`)
  }
  headerBag(event).push([n, v])
}

function requestHeaders(event: any): any {
  if (!event || typeof event !== 'object') return {}
  if (event.headers && typeof event.headers === 'object') return event.headers
  if (event.request && event.request.headers) return event.request.headers
  return {}
}

function parseCookieHeader(header: any): Record<string, string> {
  // No prototype: a cookie named `__proto__` or `constructor` is data here, and
  // `hasOwnProperty` lookups in the jar below must not see `Object.prototype`.
  const out: Record<string, string> = Object.create(null)
  if (typeof header !== 'string' || header === '') return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (!name) continue
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      out[name] = value
    }
  }
  return out
}

export interface CookieOptions {
  /** Default `/`. A cookie without a path is sent only to the path that set it. */
  path?: string
  /** Seconds. 0 or a negative number expires it now. */
  maxAge?: number
  /** Epoch milliseconds, or a `Date`. */
  expires?: number | Date
  /** Default true — a cookie the page's own JavaScript can read is a stolen session. */
  httpOnly?: boolean
  /** Default false, so dev over plain HTTP works. Set it in production. */
  secure?: boolean
  /** Default `Lax`: sent on navigation, not on a cross-site POST. */
  sameSite?: 'Lax' | 'Strict' | 'None' | 'lax' | 'strict' | 'none'
  domain?: string
}

/** RFC 6265 `cookie-name`: a token, no `=`, `;`, `,`, space or control character. */
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** A `Set-Cookie` attribute value: no delimiter, no whitespace, no CTL. */
const COOKIE_ATTR_BAD = /[\s;,\x00-\x1f\x7f]/

function assertCookieAttr(what: string, value: string): string {
  if (COOKIE_ATTR_BAD.test(value)) {
    throw new Error(
      `hydra/server: cookie ${what} ${JSON.stringify(value)} contains a delimiter or control character`,
    )
  }
  return value
}

function serializeCookie(name: string, value: string, opts: CookieOptions = {}): string {
  // The value is percent-encoded, so it cannot carry a delimiter. The NAME and
  // the attributes are NOT, and an application that forwards request data into
  // them (`?next=` used as a path, a per-tenant domain) would otherwise add
  // attributes — a `Domain=` an attacker chose makes the cookie readable by
  // every sibling origin, and a CRLF splits the header.
  if (!COOKIE_NAME_RE.test(name)) {
    throw new Error(`hydra/server: ${JSON.stringify(name)} is not a valid cookie name`)
  }
  const parts = [`${name}=${encodeURIComponent(value)}`]
  parts.push(`Path=${assertCookieAttr('Path', String(opts.path || '/'))}`)
  if (opts.domain) parts.push(`Domain=${assertCookieAttr('Domain', String(opts.domain))}`)
  if (typeof opts.maxAge === 'number') parts.push(`Max-Age=${Math.trunc(opts.maxAge)}`)
  if (opts.expires !== undefined) {
    const when = opts.expires instanceof Date ? opts.expires : new Date(Number(opts.expires))
    parts.push(`Expires=${when.toUTCString()}`)
  }
  const sameSite = (opts.sameSite || 'Lax').toLowerCase()
  parts.push(`SameSite=${sameSite === 'strict' ? 'Strict' : sameSite === 'none' ? 'None' : 'Lax'}`)
  if (opts.httpOnly !== false) parts.push('HttpOnly')
  if (opts.secure === true) parts.push('Secure')
  return parts.join('; ')
}

export interface CookieJar {
  get(name: string, fallback?: string | null): string | null
  has(name: string): boolean
  all(): Record<string, string>
  set(name: string, value: string, options?: CookieOptions): void
  delete(name: string, options?: CookieOptions): void
}

/**
 * `cookies(event)` — read the request's cookies, write the response's.
 *
 * `set` writes the `Set-Cookie` header at the moment it is called; the value
 * reaches the browser with whatever response the handler ends up producing. A
 * handler that throws after calling `set` does not send the cookie, because the
 * runner drops cookies for a 5xx.
 */
export function cookies(event: any): CookieJar {
  const bag = headerBag(event)
  const found = parseCookieHeader(requestHeaders(event).cookie)
  // The jar's OWN properties are the cookie values. That is not cosmetic: the
  // compiler rewrites `.get(key, default)` into a dict read (`dict_get`), the
  // way Python's `dict.get` means, so a jar that kept its values behind a
  // closure answered `undefined` for every key a `.hys` file asked for. Making
  // the values properties is what makes `jar.get("sid")`, `jar["sid"]` and
  // `"sid" in jar` all mean the same thing — which is how the rest of the
  // language already behaves for dicts.
  const jar: any = Object.create(null)
  for (const [name, value] of Object.entries(found)) {
    // A cookie called `set` must not replace the method that writes cookies.
    if (name === 'get' || name === 'has' || name === 'all' || name === 'set' || name === 'delete') continue
    jar[name] = value
  }
  // One `Set-Cookie` per cookie name. Two writes for the same name in one
  // response are not two cookies; a browser keeps one of them and which one is
  // not something a caller should have to know. `session().set(a)` followed by
  // `.set(b)` therefore replaces the header instead of stacking a second one
  // that may be applied first.
  const dropNamed = (name: string) => {
    const prefix = `${name}=`
    for (let i = bag.length - 1; i >= 0; i--) {
      const [headerName, headerValue] = bag[i]
      if (String(headerName).toLowerCase() !== 'set-cookie') continue
      if (String(headerValue).startsWith(prefix)) bag.splice(i, 1)
    }
  }
  jar.get = (name: string, fallback: string | null = null) => {
    if (Object.prototype.hasOwnProperty.call(found, name)) return found[name]
    return Object.prototype.hasOwnProperty.call(jar, name) ? jar[name] : fallback
  }
  jar.has = (name: string) => Object.prototype.hasOwnProperty.call(found, name)
  jar.all = () => ({ ...found })
  const JAR_METHODS = ['get', 'has', 'all', 'set', 'delete']
  jar.set = (name: string, value: string, options: CookieOptions = {}) => {
    // Serialize BEFORE touching the bag: a refused name must not drop an
    // earlier cookie's header on its way to throwing.
    const n = String(name)
    const header = serializeCookie(n, String(value), options)
    dropNamed(n)
    bag.push(['Set-Cookie', header])
    if (!JAR_METHODS.includes(n)) jar[n] = String(value)
  }
  jar.delete = (name: string, options: CookieOptions = {}) => {
    const n = String(name)
    const header = serializeCookie(n, '', { ...options, maxAge: 0, expires: new Date(0) })
    dropNamed(n)
    bag.push(['Set-Cookie', header])
    delete jar[n]
  }
  return jar as CookieJar
}

/* --------------------------------------------------------------- sessions
 *
 * A session is a signed cookie, and nothing more. No store, no id, no server
 * memory: the data lives in the cookie and the signature is what makes it
 * unforgeable. That has consequences worth stating in the open:
 *
 *   - It is `HttpOnly`, so the page cannot read it.
 *   - It is NOT encrypted. Anything in it is base64 to whoever holds it, which
 *     is why the docs say "ids, roles, a username" and never "a password".
 *   - It does not grow: a cookie is 4 KB for the whole header.
 *   - It survives a restart and works across instances without a store.
 *
 * `node:crypto` rather than a hand-written MAC. This module is the Node half of
 * the runtime (`hydra/server` is refused BY NAME in the client bundle), so the
 * import always resolves where `session()` can be called; a home-made SHA-256
 * was ~180 lines to avoid a dependency the same runtime already requires.
 */

/** `sign(value, secret)` — `value.signature`, both base64url. */
export function sign(value: string, secret: string): string {
  const mac = createHmac('sha256', secret).update(value, 'utf8').digest()
  return `${Buffer.from(value, 'utf8').toString('base64url')}.${mac.toString('base64url')}`
}

/** `unsign(signed, secret)` — the value, or `null`. Never throws on a forgery. */
export function unsign(signed: string, secret: string): string | null {
  if (typeof signed !== 'string') return null
  const dot = signed.lastIndexOf('.')
  // `dot === 0` is a legal value: signing the empty string produces `.mac`,
  // and refusing to verify what this module itself produced is the kind of
  // asymmetry that shows up as "one request had no session".
  if (dot < 0) return null
  const payloadB64 = signed.slice(0, dot)
  const macB64 = signed.slice(dot + 1)
  // Reject anything that is not base64url before decoding: Node's decoder skips
  // invalid characters, which would make differently-spelled tokens verify to
  // the same value. A SHA-256 MAC is always 43 base64url characters.
  if (!/^[A-Za-z0-9_-]*$/.test(payloadB64) || !/^[A-Za-z0-9_-]{43}$/.test(macB64)) return null
  const mac = Buffer.from(macB64, 'base64url')
  const raw = Buffer.from(payloadB64, 'base64url').toString('utf8')
  const expected = createHmac('sha256', secret).update(raw, 'utf8').digest()
  return timingSafeEqual(expected, mac) ? raw : null
}

export interface SessionOptions {
  /** Required. There is no default secret, and a guessable one is worse than none. */
  secret: string
  /** Cookie name. Default `hydra_session`. */
  name?: string
  /** Seconds. Default seven days. */
  maxAge?: number
  path?: string
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
}

export interface Session {
  /** Read one key, or the whole session when called with no argument. */
  get<T = any>(key?: string, fallback?: T): any
  set(key: string, value: any): void
  delete(key: string): void
  /** Forget everything and expire the cookie. */
  clear(): void
  /** Replace the data and write the cookie once. */
  update(data: Record<string, any>): void
}

const SESSION_METHODS = new Set(['get', 'set', 'delete', 'clear', 'update'])

/**
 * Copy the session's data onto the object the caller holds.
 *
 * Same reason as the cookie jar: `s.get("user")` is compiled to a dict read,
 * so the values have to be own properties of the session object. A key that
 * collides with a method name (`get`, `set`, …) stays reachable through
 * `s.get("get")` and never replaces the method.
 */
function syncInto(view: any, data: Record<string, any>): void {
  for (const k of Object.keys(view)) {
    if (!SESSION_METHODS.has(k)) delete view[k]
  }
  for (const [k, v] of Object.entries(data)) {
    if (!SESSION_METHODS.has(k)) view[k] = v
  }
}

function serializable(data: Record<string, any>, what: string): string {
  try {
    return JSON.stringify(data)
  } catch (e: any) {
    throw new Error(
      `hydra/server: the ${what} must be JSON-serializable — ${e && e.message ? e.message : e}`,
    )
  }
}

/**
 * `session(event, secret=...)` — a signed, `HttpOnly` cookie carrying a small
 * object, with `get` / `set` / `delete` / `clear`.
 *
 * Every mutation writes the cookie immediately, so a loader that grants a
 * session and an action that clears one do not need a second "commit" call that
 * everyone forgets. Signing is over the serialized payload, so a tampered value
 * reads as an empty session rather than a thrown error — an attacker gets the
 * public branch, not a 500.
 */
export function session(event: any, options: SessionOptions | string): Session {
  const opts: SessionOptions =
    typeof options === 'string' ? { secret: options } : options || ({} as SessionOptions)
  const secret = opts.secret
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new Error(
      'hydra/server: session() needs a secret of at least 16 characters — ' +
        'session(event, secret=env_require("SESSION_SECRET")), not a literal in the source',
    )
  }
  const name = opts.name || 'hydra_session'
  const jar = cookies(event)

  const raw = jar.get(name)
  let data: Record<string, any> = {}
  if (raw) {
    const verified = unsign(raw, secret)
    if (verified) {
      try {
        const parsed = JSON.parse(verified)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
      } catch {
        data = {}
      }
    }
  }

  const write = () => {
    const value = sign(serializable(data, 'session'), secret)
    jar.set(name, value, {
      maxAge: opts.maxAge === undefined ? 60 * 60 * 24 * 7 : opts.maxAge,
      path: opts.path,
      secure: opts.secure,
      sameSite: opts.sameSite,
    })
  }

  function sync() {
    syncInto(view, data)
  }

  const view: any = {
    get(key?: string, fallback: any = null) {
      if (key === undefined) return { ...data }
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback
    },
    set(key: string, value: any) {
      data[String(key)] = value
      // Serialize now, not at write time: a function or a circular object in a
      // session should fail at the line that put it there.
      serializable(data, `session value for ${JSON.stringify(String(key))}`)
      sync()
      write()
    },
    delete(key: string) {
      delete data[String(key)]
      sync()
      write()
    },
    clear() {
      data = {}
      sync()
      jar.delete(name, { path: opts.path })
    },
    update(next: Record<string, any>) {
      data = { ...(next || {}) }
      sync()
      write()
    },
  }
  syncInto(view, data)
  return view as Session
}

export default { env, env_require, public_env, read_text, cookies, session, set_header, revalidate, sign, unsign }

/* -------------------------------------------------------------- action flow
 *
 * An `action` handles a mutation: it runs on the server when the browser POSTs
 * the form, and returns either a redirect or data for the page.
 *
 * What this deliberately is NOT: it is not a client-side function. A `.server.hys`
 * is not in the client bundle, so `action` cannot be called from a component
 * handler — the component uses a `<form method="post">`, which is what makes the
 * flow work with JavaScript disabled and what makes the server the only place
 * the mutation can happen.
 */

export interface ActionResult {
  /** Where to send the browser next. */
  redirect?: string
  /** 303 by default: POST-then-GET, so a refresh does not repost. */
  status?: number
  /** Data to return instead of redirecting. */
  data?: any
}

/**
 * `redirect("/path")` — the return value an action uses to send the browser on.
 *
 * A plain object, not a thrown exception: a thrown redirect is the shape that
 * makes an action impossible to test, and this compiler has no exception-based
 * control flow to spare.
 */
export function redirect(path: string, status = 303): ActionResult {
  if (typeof path !== 'string' || path === '') {
    throw new Error('hydra/server: redirect() needs a path')
  }
  // A redirect status, checked where the value is MADE. The runtime already
  // refuses to write a non-3xx as a redirect, but that happens after the action
  // has run: the page sees a 303 to nowhere and there is no line to blame. `200`
  // here is the common typo (`redirect('/login', 200)` reads as "it worked"),
  // and answering it as a redirect at all is the wrong fix.
  if (![300, 301, 302, 303, 307, 308].includes(status)) {
    throw new Error(
      `hydra/server: redirect() status must be 301, 302, 303, 307 or 308, not ${status}`,
    )
  }
  // A reload loop is the usual cause of an empty or `/`-only target in a real
  // app, and the browser spins instead of the developer seeing why.
  if (/[\r\n\0]/.test(path)) {
    throw new Error('hydra/server: redirect() target contains CR/LF or NUL')
  }
  return { redirect: path, status }
}

/**
 * `fail(status, data)` — an action that refuses, with the data the page needs to
 * explain why. The page receives it as `action_data`.
 */
export function fail(status: number, data: any = null): { status: number; data: any } {
  return { status, data }
}
