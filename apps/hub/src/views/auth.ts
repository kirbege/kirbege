/** Sign-in, onboarding and error pages. */
import { html, type Raw } from './html.js';
import { csrfField } from './parts.js';
import { otherSignInMethods, type Methods } from './account.js';


/** csrf: when the browser already holds a session (signing in again, or as someone else), every form carries it. */
/** email: what was typed, put back after a refusal so it can be corrected rather than typed again (escaped like any value). */
export function loginPage(opts: { sent?: boolean; error?: string; notice?: string; next?: string | null; methods?: Methods; csrf?: string; email?: string }): Raw {
  return html`<section class="narrow">
  <h1>Sign in</h1>
  ${opts.sent ? html`<p class="flash">If that address can sign in, a link is on its way. It works once, for 15 minutes.</p>` : html`
  <p class="muted">We email you a sign-in link. No password.</p>
  ${opts.error ? html`<p class="error">${opts.error}</p>` : ''}
  ${opts.notice ? html`<p class="flash">${opts.notice}</p>` : ''}
  <form method="post" action="/login" class="stack">${opts.csrf ? csrfField(opts.csrf) : ''}
    ${opts.next ? html`<input type="hidden" name="next" value="${opts.next}">` : ''}
    <label for="email">Work email</label>
    <input id="email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required maxlength="254"${opts.email ? html` value="${opts.email.slice(0, 254)}"` : ''}>
    <button>Email me a link</button>
  </form>
  ${otherSignInMethods(opts.methods ?? { google: false, microsoft: false, sso: false }, opts.next ?? null, opts.csrf)}`}
</section>`;
}

/** The page a sign-in link opens: one button, so a link opened by a mail scanner signs nobody in. */
/** csrf: a confirmation link is opened in the browser that holds the session it confirms, so its form needs the token. */
export function confirmSignInPage(token: string, next: string | null, csrf?: string): Raw {
  return html`<section class="narrow">
  <h1>Sign in</h1>
  <form method="post" action="/auth/verify" class="stack">${csrf ? csrfField(csrf) : ''}
    <input type="hidden" name="token" value="${token}">
    ${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
    <button>Sign in to Kirbege</button>
  </form>
  <p class="muted">The link works once, for 15 minutes.</p>
</section>`;
}

export function onboardingPage(csrf: string, error?: string): Raw {
  return html`<section class="narrow">
  <h1>Set up your organization</h1>
  <p class="muted">Reports from <code>kirbege assure --upload</code> land in a project. You can add more later.</p>
  ${error ? html`<p class="error">${error}</p>` : ''}
  <form method="post" action="/onboarding" class="stack">${csrfField(csrf)}
    <label for="org">Organization</label><input id="org" name="org" required maxlength="120">
    <label for="project">First project</label><input id="project" name="project" required maxlength="80" value="Production billing">
    <button>Create</button>
  </form>
</section>`;
}

/** What a server error page says, by code: fixed sentences, so nothing an exception carried can be shown. */
export const SERVER_FAULTS = {
  internal: 'Something went wrong.',
  busy: 'The hub is busy, or its database did not answer in time. Nothing was changed. Try again in a moment.',
  amount_too_large: `An amount on this page is larger than ${Number.MAX_SAFE_INTEGER} minor units and cannot be shown exactly, so it is not shown at all.`,
} as const;

/**
 * A 4xx page. message is shown as written: pass only the hub's own sentences (a HubError's message, a constant), never
 * an exception's text. A 5xx status shows the generic sentence whatever message says: use serverErrorPage for those.
 */
export function errorPage(status: number, message: string): Raw {
  if (status >= 500) return serverErrorPage('internal');
  return html`<section class="narrow"><h1>${status === 404 ? 'Not found' : status === 403 ? 'Not allowed' : 'Something went wrong'}</h1><p>${message}</p><p><a href="/">Home</a></p></section>`;
}

/** A 5xx page: a fixed sentence and the request's reference (to find it in the log), never the error itself. */
export function serverErrorPage(fault: keyof typeof SERVER_FAULTS, reference?: string): Raw {
  return html`<section class="narrow"><h1>Something went wrong</h1><p>${SERVER_FAULTS[fault]}${reference ? ` Reference: ${reference}` : ''}</p><p><a href="/">Home</a></p></section>`;
}
