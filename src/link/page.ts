/**
 * HTML for the browser-facing Plaid Link handshake page.
 *
 * This is the only browser surface this service exposes. It loads Plaid Link
 * JS from the official CDN (Plaid recommends never self-hosting it), opens
 * the Link modal with the `link_token` we minted, and on success POSTs the
 * `public_token` back to /link/callback.
 *
 * No secrets are baked into this page — only the link_token, which is
 * single-use and short-lived (Plaid expires it after ~30 minutes), and the
 * session id + signature that proves the URL came from this server.
 */

export interface LinkPageProps {
  linkToken: string;
  sessionId: string;
  signature: string;
  institutionHint: string | null;
}

// OAuthReturnPage reads session context from localStorage (set by the start page).
// No server-side props needed — the return page is a fixed static handler.

function escape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderLinkPage(props: LinkPageProps): string {
  const linkToken = escape(props.linkToken);
  const sessionId = escape(props.sessionId);
  const signature = escape(props.signature);
  const hint = props.institutionHint
    ? `<p class="hint">Look for: <strong>${escape(props.institutionHint)}</strong></p>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>Link a bank account</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    background: #f6f7f9;
    color: #1d2129;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .card {
    background: #fff;
    border: 1px solid #e3e6ea;
    border-radius: 12px;
    padding: 32px;
    max-width: 440px;
    width: 100%;
    box-shadow: 0 6px 24px rgba(0,0,0,0.06);
    text-align: center;
  }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p  { color: #505760; line-height: 1.4; margin: 0 0 16px; }
  .hint { background: #eef2ff; padding: 8px 12px; border-radius: 6px; color: #3730a3; }
  button {
    background: #0a85ff;
    color: white;
    font-weight: 600;
    border: none;
    border-radius: 8px;
    padding: 14px 22px;
    font-size: 1rem;
    cursor: pointer;
    width: 100%;
    margin-top: 8px;
  }
  button:hover { background: #0070dd; }
  button:disabled { background: #9aa3ad; cursor: default; }
  #status { margin-top: 16px; font-size: 0.95rem; min-height: 1.4em; }
  .ok    { color: #117a3d; }
  .err   { color: #b00020; }
  @media (prefers-color-scheme: dark) {
    body { background: #0d1117; color: #e6edf3; }
    .card { background: #161b22; border-color: #30363d; box-shadow: none; }
    p { color: #adbac7; }
    .hint { background: #1d273e; color: #a3b8ff; }
  }
</style>
</head>
<body>
<div class="card">
  <h1>Link a bank account</h1>
  <p>You'll be handed off to Plaid's secure portal to log in to your bank.
     The credentials you enter never touch this server.</p>
  ${hint}
  <button id="open" disabled>Loading Plaid&hellip;</button>
  <div id="status"></div>
</div>
<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
<script>
(function () {
  var statusEl = document.getElementById('status');
  var btn = document.getElementById('open');
  var linkToken = ${JSON.stringify(linkToken)};
  var sessionId = ${JSON.stringify(sessionId)};
  var signature = ${JSON.stringify(signature)};

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = cls || '';
  }

  function postCallback(payload) {
    return fetch('/link/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit',
    }).then(function (r) {
      return r.json().catch(function () { return { ok: r.ok }; }).then(function (body) {
        return { status: r.status, body: body };
      });
    });
  }

  if (typeof Plaid === 'undefined') {
    setStatus('Failed to load Plaid Link script. Refresh and try again.', 'err');
    return;
  }

  // Save session context so the OAuth return page can pick it up
  try {
    localStorage.setItem('plaid_session_id', sessionId);
    localStorage.setItem('plaid_sig', signature);
    localStorage.setItem('plaid_link_token', linkToken);
  } catch (e) { /* storage blocked — OAuth flow will fall back gracefully */ }

  var handler = Plaid.create({
    token: linkToken,
    onSuccess: function (public_token, metadata) {
      btn.disabled = true;
      setStatus('Saving link\u2026');
      postCallback({
        s: sessionId,
        sig: signature,
        public_token: public_token,
        institution: metadata && metadata.institution
          ? { id: metadata.institution.institution_id, name: metadata.institution.name }
          : null,
      }).then(function (res) {
        if (res.status === 200) {
          setStatus('Linked successfully. You can close this tab.', 'ok');
        } else {
          var msg = (res.body && res.body.error) || ('HTTP ' + res.status);
          setStatus('Link save failed: ' + msg, 'err');
          btn.disabled = false;
        }
      }).catch(function (e) {
        setStatus('Link save failed: ' + (e && e.message || 'network error'), 'err');
        btn.disabled = false;
      });
    },
    onExit: function (err, metadata) {
      if (err) {
        setStatus('Link cancelled: ' + (err.error_message || err.error_code || 'unknown error'), 'err');
        postCallback({
          s: sessionId,
          sig: signature,
          exit_error: err.error_code || 'unknown',
          exit_message: err.error_message || null,
        });
      } else {
        setStatus('Link cancelled.', '');
      }
    },
    onEvent: function () { /* no-op */ },
  });

  btn.disabled = false;
  btn.textContent = 'Open Plaid Link';
  btn.addEventListener('click', function () { handler.open(); });
})();
</script>
</body>
</html>
`;
}

/**
 * Page served at /link/oauth-return after the user completes OAuth at their
 * bank and is redirected back. Plaid appends oauth_state_id to the URL;
 * we re-initialize Link with receivedRedirectUri so it can complete the flow.
 */
export function renderOAuthReturnPage(): string {

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>Completing bank link&hellip;</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    background: #f6f7f9;
    color: #1d2129;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .card {
    background: #fff;
    border: 1px solid #e3e6ea;
    border-radius: 12px;
    padding: 32px;
    max-width: 440px;
    width: 100%;
    box-shadow: 0 6px 24px rgba(0,0,0,0.06);
    text-align: center;
  }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p  { color: #505760; line-height: 1.4; margin: 0 0 16px; }
  #status { margin-top: 16px; font-size: 0.95rem; min-height: 1.4em; }
  .ok    { color: #117a3d; }
  .err   { color: #b00020; }
  @media (prefers-color-scheme: dark) {
    body { background: #0d1117; color: #e6edf3; }
    .card { background: #161b22; border-color: #30363d; box-shadow: none; }
    p { color: #adbac7; }
  }
</style>
</head>
<body>
<div class="card">
  <h1>Completing bank link&hellip;</h1>
  <p>Finishing up — this should only take a moment.</p>
  <div id="status"></div>
</div>
<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
<script>
(function () {
  var statusEl = document.getElementById('status');

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = cls || '';
  }

  function postCallback(payload) {
    return fetch('/link/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit',
    }).then(function (r) {
      return r.json().catch(function () { return { ok: r.ok }; }).then(function (body) {
        return { status: r.status, body: body };
      });
    });
  }

  var linkToken, sessionId, signature;
  try {
    linkToken  = localStorage.getItem('plaid_link_token');
    sessionId  = localStorage.getItem('plaid_session_id');
    signature  = localStorage.getItem('plaid_sig');
  } catch (e) { /* storage blocked */ }

  if (!linkToken || !sessionId || !signature) {
    setStatus('Session context missing. Please re-open the original link URL and try again.', 'err');
    return;
  }

  if (typeof Plaid === 'undefined') {
    setStatus('Failed to load Plaid Link script. Refresh and try again.', 'err');
    return;
  }

  var handler = Plaid.create({
    token: linkToken,
    receivedRedirectUri: window.location.href,
    onSuccess: function (public_token, metadata) {
      setStatus('Saving link\u2026');
      postCallback({
        s: sessionId,
        sig: signature,
        public_token: public_token,
        institution: metadata && metadata.institution
          ? { id: metadata.institution.institution_id, name: metadata.institution.name }
          : null,
      }).then(function (res) {
        if (res.status === 200) {
          setStatus('Linked successfully. You can close this tab.', 'ok');
        } else {
          var msg = (res.body && res.body.error) || ('HTTP ' + res.status);
          setStatus('Link save failed: ' + msg, 'err');
        }
      }).catch(function (e) {
        setStatus('Link save failed: ' + (e && e.message || 'network error'), 'err');
      });
    },
    onExit: function (err, metadata) {
      if (err) {
        setStatus('Link cancelled: ' + (err.error_message || err.error_code || 'unknown error'), 'err');
        postCallback({
          s: sessionId,
          sig: signature,
          exit_error: err.error_code || 'unknown',
          exit_message: err.error_message || null,
        });
      } else {
        setStatus('Link cancelled.', '');
      }
    },
    onEvent: function () { /* no-op */ },
  });

  handler.open();
})();
</script>
</body>
</html>
`;
}
