// Passkeys: the only script the hub runs, on the sign-in, Account and confirm pages (CSP script-src 'self').
// Each <form data-passkey="signin|register|confirm"> starts hidden; this shows it when the browser supports
// passkeys, asks the hub for options, lets the browser create or use a passkey, and sends the result back.

(() => {
  if (!window.PublicKeyCredential || !navigator.credentials) return;
  const b64urlToBuf = (s) => {
    const pad = s.length % 4 ? '===='.slice(s.length % 4) : '';
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0)).buffer;
  };
  const bufToB64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const post = async (url, fields) => {
    const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(fields) });
    const body = await res.json().catch(() => ({ error: res.status === 403 ? 'This page expired. Reload it and try again.' : 'Something went wrong. Try again.' }));
    if (!res.ok) throw new Error(body.error || 'Something went wrong. Try again.');
    return body;
  };
  // Only a path on this hub: the server sends one (localRedirect), and this keeps it so whatever the answer says.
  // Not //host or /\\host (other sites, to a browser), nor javascript: or any other scheme.
  const localPath = (to) => (typeof to === 'string' && /^\/(?![/\\])[^\\\s]*$/.test(to) ? to : '/');
  const serialize = (cred) => {
    const r = cred.response;
    const response = { clientDataJSON: bufToB64url(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = bufToB64url(r.attestationObject);
      response.transports = typeof r.getTransports === 'function' ? r.getTransports() : [];
    } else {
      response.authenticatorData = bufToB64url(r.authenticatorData);
      response.signature = bufToB64url(r.signature);
      if (r.userHandle) response.userHandle = bufToB64url(r.userHandle);
    }
    return JSON.stringify({
      id: cred.id, rawId: bufToB64url(cred.rawId), type: cred.type, response,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
    });
  };
  for (const form of document.querySelectorAll('form[data-passkey]')) {
    form.hidden = false;
    const error = form.querySelector('[data-passkey-error]');
    const button = form.querySelector('button');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (button) button.disabled = true;
      if (error) error.textContent = '';
      const fields = {};
      for (const [k, v] of new FormData(form)) if (typeof v === 'string') fields[k] = v;
      fields.purpose = form.getAttribute('data-passkey');
      try {
        // Carrying approvals over: an existing passkey is used first, and its answer goes with the new one.
        if (fields.purpose === 'register' && fields.vouch) {
          const v = await post('/auth/passkey/options', { ...fields, purpose: 'confirm' });
          v.challenge = b64urlToBuf(v.challenge);
          for (const c of v.allowCredentials || []) c.id = b64urlToBuf(c.id);
          const used = await navigator.credentials.get({ publicKey: v });
          if (!used) throw new Error('No passkey was chosen.');
          fields.vouch = serialize(used);
        }
        const o = await post('/auth/passkey/options', fields);
        o.challenge = b64urlToBuf(o.challenge);
        let cred;
        if (fields.purpose === 'register') {
          o.user.id = b64urlToBuf(o.user.id);
          for (const c of o.excludeCredentials || []) c.id = b64urlToBuf(c.id);
          cred = await navigator.credentials.create({ publicKey: o });
        } else {
          for (const c of o.allowCredentials || []) c.id = b64urlToBuf(c.id);
          cred = await navigator.credentials.get({ publicKey: o });
        }
        if (!cred) throw new Error('No passkey was chosen.');
        fields.response = serialize(cred);
        const body = await post('/auth/passkey/verify', fields);
        window.location.assign(localPath(body.redirect));
      } catch (err) {
        if (button) button.disabled = false;
        if (error) error.textContent = err && err.name === 'NotAllowedError' ? 'The passkey request was cancelled or timed out.' : (err?.message) || 'Something went wrong. Try again.';
      }
    });
  }
})();
