// Shared behavior for every page: the small-screen menu, waitlist forms, copy buttons, and the docs table of contents.
import { DOCS_MOVED } from './docs-moved';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Waitlist forms post JSON to their data-endpoint (a newsletter or form service).
 * A form is hidden in the page, beside a [data-signup-fallback] block that asks for an email instead. With an endpoint
 * configured the form replaces that block; with none the email request stays, so a sign-up is never silently lost.
 */
function initSignupForms(): void {
  document.querySelectorAll<HTMLFormElement>('form.signup').forEach((form) => {
    const endpoint = form.dataset.endpoint || import.meta.env.VITE_SIGNUP_ENDPOINT || '';
    const show = () => {
      form.hidden = false;
      form.parentElement?.querySelectorAll<HTMLElement>('[data-signup-fallback]').forEach((el) => { el.hidden = true; });
    };
    // data-probe: the endpoint is the site's own (worker/index.ts) and says whether it can send mail yet. Until it
    // can, and wherever it does not exist (local development), the page keeps its email button.
    if (endpoint && form.dataset.probe !== undefined) {
      fetch(endpoint).then((r) => (r.ok ? r.json() : null)).then((answer) => { if (answer?.open === true) show(); }).catch(() => {});
    } else if (endpoint) show();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = form.querySelector<HTMLInputElement>('input[type="email"]')!;
      const status = form.querySelector<HTMLElement>('.status')!;
      const email = input.value.trim();
      const interest = form.querySelector<HTMLSelectElement>('select[name="interest"]')?.value;
      status.className = 'status';
      if (!EMAIL.test(email)) {
        status.textContent = 'Enter an email address like you@company.com.';
        status.classList.add('warn');
        input.focus();
        return;
      }
      // A field people cannot see; the endpoint drops any request that has it filled in.
      const website = form.querySelector<HTMLInputElement>('input[name="website"]')?.value;
      if (!endpoint) {
        status.textContent = 'Sign-ups are not connected yet, so nothing was saved.';
        status.classList.add('warn');
        return;
      }
      status.textContent = 'Sending…';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, source: form.id || location.pathname, ...(interest ? { interest } : {}), ...(website ? { website } : {}) }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        status.textContent = form.dataset.done || "You're on the list. One email when it ships.";
        status.classList.add('ok');
        form.reset();
      } catch {
        status.textContent = form.dataset.failed || 'That did not go through. Try again in a minute.';
        status.classList.add('warn');
      }
    });
  });
}

/**
 * Buttons with data-copy="<element id>" copy that element's text. A button with data-copy-text copies the text it
 * carries, which the page does not show: where that cannot be done, it goes to where the text can be read
 * (data-copy-from).
 */
function initCopyButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('button[data-copy], button[data-copy-text]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const label = btn.textContent;
      const carried = btn.dataset.copyText;
      if (carried !== undefined) {
        const elsewhere = () => { if (btn.dataset.copyFrom) location.assign(btn.dataset.copyFrom); };
        try {
          navigator.clipboard.writeText(carried).then(() => {
            btn.textContent = 'Copied';
            setTimeout(() => (btn.textContent = label), 1500);
          }, elsewhere);
        } catch {
          elsewhere();
        }
        return;
      }
      const target = document.getElementById(btn.dataset.copy!);
      if (!target) return;
      const select = () => {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        btn.textContent = 'Selected';
      };
      try {
        navigator.clipboard.writeText(target.textContent ?? '').then(() => {
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = label), 1500);
        }, select);
      } catch {
        select();
      }
    });
  });
}

/**
 * Folded sections (a provider's facts). A link to one opens it, and "open every…" opens or closes them all. Without
 * this script each still opens with a tap, and the button stays hidden.
 */
function initDetails(): void {
  const openTarget = () => {
    const raw = location.hash.slice(1);
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* a malformed escape (#%E0): look the hash up as written */ }
    const el = id ? document.getElementById(id) : null;
    const details = el?.closest('details');
    if (details) details.open = true;
  };
  openTarget();
  addEventListener('hashchange', openTarget);
  document.querySelectorAll<HTMLButtonElement>('button[data-open-all]').forEach((btn) => {
    const all = [...document.querySelectorAll<HTMLDetailsElement>(btn.dataset.openAll!)];
    if (!all.length) return;
    const label = btn.textContent ?? '';
    btn.closest<HTMLElement>('[hidden]')?.removeAttribute('hidden');
    btn.addEventListener('click', () => {
      const open = !all.every((d) => d.open);
      all.forEach((d) => (d.open = open));
      btn.textContent = open ? label.replace(/^Open/, 'Close') : label;
    });
  });
}

/** The documentation was one page once. A link to one of its old sections goes to the page that section moved to. */
function followMovedDocsLink(): void {
  if (location.pathname !== '/docs/' || location.hash.length < 2) return;
  const id = location.hash.slice(1);
  const target = Object.hasOwn(DOCS_MOVED, id) && !document.getElementById(id) ? DOCS_MOVED[id] : undefined;
  if (target) location.replace(target);
}

/** Highlight the docs section currently in view. */
function initDocsNav(): void {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('.docs-nav a[href^="#"]')];
  if (!links.length || !('IntersectionObserver' in window)) return;
  const byId = new Map(links.map((a) => [a.getAttribute('href')!.slice(1), a]));
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        links.forEach((a) => a.classList.remove('active'));
        byId.get(entry.target.id)?.classList.add('active');
      }
    },
    { rootMargin: '-80px 0px -70% 0px' },
  );
  byId.forEach((_a, id) => {
    const el = document.getElementById(id);
    if (el) observer.observe(el);
  });
}

/** On small screens the main navigation sits behind the Menu button. Every link is also in the footer, so the site works without this. */
function initNavToggle(): void {
  const header = document.querySelector<HTMLElement>('.site-header');
  const button = header?.querySelector<HTMLButtonElement>('.nav-toggle');
  if (!header || !button) return;
  const set = (open: boolean) => {
    header.classList.toggle('nav-open', open);
    button.setAttribute('aria-expanded', String(open));
  };
  button.addEventListener('click', () => set(!header.classList.contains('nav-open')));
  header.querySelectorAll('.site-nav a').forEach((a) => a.addEventListener('click', () => set(false)));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !header.classList.contains('nav-open')) return;
    set(false);
    button.focus();
  });
}

/**
 * Tabs over panels ([data-tabs]): the tab list is hidden in the page and shown here, so without the script every panel
 * is visible in turn. Arrow keys, Home and End move between tabs, as the WAI-ARIA tabs pattern describes.
 */
function initTabs(): void {
  document.querySelectorAll<HTMLElement>('[data-tabs]').forEach((root) => {
    const list = root.querySelector<HTMLElement>('[role="tablist"]');
    const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (!list || !tabs.length) return;
    const select = (i: number, focus: boolean) => {
      tabs.forEach((tab, j) => {
        const on = i === j;
        tab.setAttribute('aria-selected', String(on));
        tab.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(tab.getAttribute('aria-controls')!);
        if (panel) panel.hidden = !on;
      });
      if (focus) tabs[i]!.focus();
    };
    tabs.forEach((tab, i) => {
      tab.addEventListener('click', () => select(i, false));
      tab.addEventListener('keydown', (e) => {
        const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        select((next + tabs.length) % tabs.length, true);
      });
    });
    list.hidden = false;
    root.classList.add('tabs-ready');
    select(0, false);
  });
}

followMovedDocsLink();
initNavToggle();
initSignupForms();
initCopyButtons();
initDocsNav();
initDetails();
initTabs();

/** The hub recording plays muted on a loop, unless the reader asked for less motion: then it waits, with controls. */
function initHubVideo(): void {
  const video = document.querySelector<HTMLVideoElement>('video[data-hub-video]');
  if (!video) return;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const apply = () => {
    if (still.matches) { video.pause(); video.removeAttribute('autoplay'); video.controls = true; }
    else { video.controls = false; void video.play().catch(() => { video.controls = true; }); }
  };
  apply();
  still.addEventListener('change', apply);
}
initHubVideo();
