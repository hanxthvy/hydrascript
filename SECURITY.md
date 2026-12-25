<!-- [xihanzu-NR] -->
# Security Policy

## Supported Versions

Only the latest published release of HydraScript receives security updates.

| Version | Supported          |
| ------- | ------------------ |
| >= 0.13 | :white_check_mark: |
| < 0.13  | :x:                |

## Reporting a Vulnerability

If you discover a security vulnerability within HydraScript, please do **NOT** open a public issue.

Instead, please report security vulnerabilities via one of the following channels:
1. **GitHub Private Vulnerability Reporting**: Use the "Report a vulnerability" button under the **Security** tab of this repository.
2. **Direct Email**: Send details directly to `contact@hanz.dev`.

Please include:
- A clear description of the vulnerability and its potential impact.
- Exact steps to reproduce, proof of concept, or minimal test case.
- Any suggested fixes or mitigations if available.

We will acknowledge receipt within 48 hours and work with you to coordinate a disclosure timeline and patch release.

## Scope & Architectural Defenses

HydraScript provides built-in defenses in its server layer (`hydra dev`, `hydra preview`, `hydra serve`):
- **Origin check on state-changing requests**: Cross-origin form POSTs to actions and API routes are refused to prevent CSRF. With no `server.allowedOrigins`, only a loopback `Origin` is trusted and the server warns at startup; list the site's public origins to accept them. `Sec-Fetch-Site: cross-site` and `Origin: null` are always refused.
- **Path decoding once**: the routing boundary decodes each path segment once; middleware, page middleware, SSR and the action router all match that same decoded path.
- **Page middleware covers data requests**: with `server.middlewarePages` on, `src/middleware.hys` runs for page requests, `/__hydra/data` loader requests, and `<path>/index.html`.
- **Fail-closed request gate**: `on_request` runs before middleware and routing; a hook that throws, or an API bundle that fails to load, answers 500 instead of running the request without the gate. A 5xx drops any `Set-Cookie` the hook or middleware set.
- **Default response headers**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy`.
- **Request size limit**: Configurable request body limit (`server.bodyLimit`), defaulting to 1 MiB with a clean 413 reply.
- **Rate limiting**: Configurable per-IP rate limiting via `server.rateLimit`. `X-Forwarded-For` is read only from a peer named in `server.trustProxy`, walked right-to-left through listed proxies; `OPTIONS` preflight consumes the same budget.
- **Cache isolation**: the SSR page cache is never used for a request carrying `Cookie` or `Authorization`, and its key is the raw path and query.
- **Environment isolation**: Only variables prefixed with `PUBLIC_` are reachable by client bundles; non-public variables read by client code trigger compile/build errors.

Content Security Policy (CSP) is intentionally left to the project operator (configured via `server.headers` in `hydraconfig.json`) because arbitrary third-party resources vary per project.
