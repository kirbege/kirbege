# HTML rendering, redirects and the Content-Security-Policy

The hub renders every page on the server with one tagged template, `html```, in `apps/hub/src/views/html.ts`.
This page covers what it does for every value, what it leaves to whoever writes a template, and the checks that back
that up. Tests: `apps/hub/test/auth-pages.test.ts` and `apps/hub/test/html-hardening.test.ts`.

## `html``` escapes by default

Every `${value}` in an `html``` template is escaped: `&`, `<`, `>`, `"` and `'` become entities. A value cannot
end the element or the quoted attribute it sits in, and it cannot open a tag. This applies to strings, numbers
and booleans, and to arrays item by item. `null`, `undefined` and `false` render as nothing.

The result is a `Raw`, so templates can be nested. `html``` output placed inside another `html``` passes through
unchanged, because it is already escaped.

```ts
html`<p title="${finding.title}">${finding.customer}</p>`          // safe: both escaped
html`<ul>${rows.map((r) => html`<li>${r.name}</li>`)}</ul>`         // safe: nested html``
```

## `raw``` bypasses escaping, for constant markup only

`raw``` is the only way to get unescaped markup into a page. It is a tag, not a function, and it accepts only a
template literal without any `${}`:

- **Compile time:** `raw`<b>${x}</b>`` is a type error, because its values are typed `never`.
- **Run time:** `raw('<b>')`, `raw(someString)` and `raw([s] as never)` throw. Only a real template literal
  produces the frozen array, with its `.raw` property, that the tag checks for.
- **No other way in:** `new Raw(...)` throws outside `html.ts`, because the constructor needs a symbol only
  that module holds.

So unescaped markup is always text written in this repository, never a value from the database, a report, a
URL or a person. A test also scans `apps/hub/src` and fails on any `raw(` call or `new Raw(`.

When `raw``` is allowed:

| Use | Example |
| --- | --- |
| A boolean attribute or a constant attribute | `${selected ? raw` selected` : ''}`, `raw` aria-current="page"`` |
| Constant SVG or icon markup | `raw`<rect x="2" y="2" .../>`` |
| A comment marker | `raw`<!--email_off-->`` |
| The one script tag | `raw`<script src="/static/passkey.js" defer></script>`` |

Not allowed, and refused by the type checker, at run time, or both:

```ts
raw(report.title)                           // run time: TypeError
raw`<td>${customer}</td>`                   // compile time: never
raw(`<a href="${url}">`)                    // run time: TypeError
new Raw(MINT, s)                            // MINT is private to html.ts
```

To put a value in markup, use `html```. When the attribute itself is conditional, wrap it in `html```:
`${sort ? html` aria-sort="${sort}"` : ''}`.

## What templates must still do

1. **Quote every attribute value.** Write `href="${x}"`, never `href=${x}`. Escaping cannot protect an unquoted
   attribute.
2. **Validate URLs.** Escaping keeps a value inside `href="..."`, but it does not stop `javascript:` or a link
   to another site.
   - Links built from input use known parts (`/o/${org.id}/p/${project.slug}`).
   - Redirect targets go through `safeNext()` or `localRedirect()`.
   - A meta refresh goes through `safeRefresh()`.
3. **Never interpolate into `<script>`, `<style>` or an `on*=` attribute.** There are none today, and the CSP
   refuses inline script and inline style.

## Redirects

### `next`

The page to return to after signing in or confirming. Pages, forms, emailed links, `auth_flows` rows and the
OAuth state can all carry it.

- `safeNext()` (`routes/shared.ts`) accepts only `/account` and `/o/...` paths, built from letters, digits,
  `_ . -` and a simple query string. It refuses `%`, so an encoded `%2F%2F` or `%5C` cannot slip through. It also
  refuses `.` and `..` segments, any scheme or host, `//`, backslashes, whitespace and anything longer than 300
  characters.
- `next` is checked when it is read: from the query string, a form, or the redirect to `/login`.
- `localRedirect()` checks it again at the redirect: email link, passkey, Google or Microsoft. A stored row is
  used minutes after it was written, so the redirect does not rely on the check made back then.
- `/static/passkey.js` follows a `redirect` from the server only if it is a path (`/...`, not `//` or `/\`).
- Single sign-on (`src/ee/sso.ts`) runs `safeNext()` when it starts. Its final redirect does not check again
  (see "Remaining risks" in the hardening report).

### Meta refresh (`PageContext.refresh`)

Only `/sso/start` uses one, to send the browser to WorkOS after a form post. The CSP's `form-action` would refuse
a redirect there, and a meta refresh is not governed by it. `layout()` writes the refresh only if `safeRefresh()`
accepts it:

- **A path on this hub** (`/...`): not `//` or `/\`, and no whitespace or control characters.
- **An http(s) address at an allowed origin:** its origin must be exactly one of `refreshOrigins`, and it may not
  carry a user name or password.
  - `page()` sets `refreshOrigins` to the WorkOS API origin when single sign-on is on, plus
    `HUB_SSO_REDIRECT_ORIGINS` (bare https origins, for a WorkOS custom authentication domain).
  - With single sign-on off, the list is empty.

Anything else, including `javascript:`, `data:`, `//host` and other sites, is dropped: the page renders without
a refresh. The link on that page is the same address, built by the WorkOS client from configuration.

## Errors shown to people

- **4xx pages** (`errorPage(status, message)`) show the hub's own sentences: a `HubError`'s message or a
  constant. Never pass an exception's text.
- **5xx pages** show a fixed sentence and the request ID (`serverErrorPage`). `errorPage` ignores its message
  for any 5xx status.
  - The unhandled-error handler logs the error's name, its message through `errorText()` (credentials, emails
    and URLs removed), and where it was thrown.
  - The API answers `{ error: 'internal error', requestId }`.
- **Hosted scans** store and show only three kinds of message:
  - Stripe's own answer, redacted.
  - A fixed "could not reach Stripe" sentence for network failures.
  - A fixed internal-error sentence for anything else, which goes to the log and the 500 handler.

## The Content-Security-Policy

Built by `contentSecurityPolicy()` in `apps/hub/src/app.ts`, on every answer:

```
default-src 'none'; [script-src 'self'; connect-src 'self';] style-src 'self'; img-src 'self'; font-src 'self';
form-action 'self' [Stripe authorize origin]; frame-ancestors 'none'; base-uri 'none';
require-trusted-types-for 'script'; trusted-types 'none'
```

| Directive | Why |
| --- | --- |
| `default-src 'none'` | Anything not listed (objects, frames, media, workers) is refused. |
| `script-src 'self'` | Only on pages that call `c.set('scripts', true)`: sign-in, Account, confirm, and sign-in required. They load `/static/passkey.js`, the hub's only script. Every other page has no `script-src`, so no script runs. Never `'unsafe-inline'` or `'unsafe-eval'`. |
| `connect-src 'self'` | The same pages only: `passkey.js` posts to `/auth/passkey/*`. |
| `require-trusted-types-for 'script'`, `trusted-types 'none'` | DOM sinks (`innerHTML`, `eval`, `javascript:` navigation) refuse plain strings, and no policy can be created to allow them. `passkey.js` uses none of them. |
| `style-src`, `img-src`, `font-src 'self'` | `hub.css`, the fonts and the favicon. Pages have no inline `style=` attributes (alert emails do, but they are not served with this CSP). |
| `form-action 'self'` (+ Stripe) | Forms post to the hub. "Connect Stripe" redirects to Stripe's authorize page, so that origin is added when it is set up. |
| `frame-ancestors 'none'` | No framing (clickjacking). |
| `base-uri 'none'` | An injected `<base>` cannot re-point links. |

Adding a script means:

1. Put it in `apps/hub/static/`.
2. Serve it from a fixed route.
3. Have the route set `c.set('scripts', true)` and the page set `scripts: true`.

It must not use `innerHTML`, `eval` or `javascript:` URLs, because Trusted Types refuses them. There are no
nonces or hashes because there is no inline script. Keep it that way.
