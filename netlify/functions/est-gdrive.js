import { getStore } from '@netlify/blobs';

// AGFI Estimator — backs up every bid to Google Drive, one folder per bid:
//   My Drive / AGFI Estimator / Bids / <date – customer – address> /
//        Bid – <customer>.gdoc      (a Google Doc: customer info, notes, scope, every line, totals)
//        bid-data.json               (the exact bid, so it can be restored into the app)
// The same Doc and JSON are updated in place each time the bid changes — no pile of copies.
//
// Uses the "drive.file" permission: this site can only see the folders and files it created.
//
//   GET  /api/gdrive/status
//   GET  /api/gdrive/connect?k=…     (browser navigation → Google approval)
//   GET  /api/gdrive/callback
//   POST /api/gdrive/disconnect
//   POST /api/gdrive/save-bid        {bidId, folderName, docName, html, json}
//
// Netlify env vars: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (the same Google Cloud client the 2027 portal uses is fine),
//   GOOGLE_REDIRECT_URI = https://agfiestimator.netlify.app/api/gdrive/callback  (add this URI in Google Cloud too)

const STORE = 'agfi-estimator-google';
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: HEADERS });
const ROOT_NAME = 'AGFI Estimator';
const SCOPES = 'https://www.googleapis.com/auth/drive.file openid email';
const DOC = 'application/vnd.google-apps.document';

function store() {
  const siteID = process.env.BLOBS_SITE_ID, token = process.env.BLOBS_TOKEN;
  return siteID && token ? getStore({ name: STORE, siteID, token }) : getStore(STORE);
}
const configured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);

async function tokenCall(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.assign({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET }, params)).toString()
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google sign-in error: ' + (d.error_description || d.error || r.status));
  return d;
}
async function accessToken(s) {
  const t = await s.get('tokens', { type: 'json' });
  if (!t) return null;
  if (t.access_token && Date.now() < (t.expiresAt || 0) - 120000) return t.access_token;
  const d = await tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
  t.access_token = d.access_token; t.expiresAt = Date.now() + (d.expires_in || 3600) * 1000;
  await s.setJSON('tokens', t);
  return t.access_token;
}
async function g(tok, url, opts = {}) {
  const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + tok }, opts.headers || {}) }));
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error('Google Drive ' + r.status + ': ' + ((d.error && d.error.message) || '')), { status: r.status });
  return d;
}
async function exists(tok, id) {
  if (!id) return false;
  try { const d = await g(tok, `https://www.googleapis.com/drive/v3/files/${id}?fields=id,trashed`); return d && !d.trashed; } catch { return false; }
}
const makeFolder = (tok, name, parent) => g(tok, 'https://www.googleapis.com/drive/v3/files?fields=id,webViewLink', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: parent ? [parent] : undefined })
});
const clean = v => String(v || '').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 110);

function multipart(meta, mediaType, body) {
  const boundary = 'agfi' + Date.now() + Math.random().toString(36).slice(2);
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mediaType}; charset=UTF-8\r\n\r\n`),
      Buffer.from(body, 'utf8'), Buffer.from(`\r\n--${boundary}--`)
    ])
  };
}
// Create, or update in place. Updating a Google Doc with HTML re-imports its contents.
async function putFile(tok, id, meta, mediaType, content) {
  if (id && await exists(tok, id)) {
    const m = multipart({ name: meta.name }, mediaType, content);
    try {
      return await g(tok, `https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=multipart&fields=id,webViewLink`, {
        method: 'PATCH', headers: { 'Content-Type': m.contentType }, body: m.body });
    } catch (e) {
      // If Drive refuses an in-place update, make a fresh file and move the old one to the trash.
      await g(tok, `https://www.googleapis.com/drive/v3/files/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }).catch(() => {});
    }
  }
  const m = multipart(meta, mediaType, content);
  return g(tok, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink', {
    method: 'POST', headers: { 'Content-Type': m.contentType }, body: m.body });
}

async function bidsFolder(s, tok) {
  const map = (await s.get('folders', { type: 'json' })) || {};
  if (!(await exists(tok, map.root))) { map.root = (await makeFolder(tok, ROOT_NAME)).id; map.bidsDir = null; }
  if (!(await exists(tok, map.bidsDir))) map.bidsDir = (await makeFolder(tok, 'Bids', map.root)).id;
  await s.setJSON('folders', map);
  return map.bidsDir;
}

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/gdrive\/?/, '').replace(/\/$/, '');
  const lock = process.env.PORTAL_KEY;
  const s = store();
  try {
    if (route === 'connect') {
      if (lock && url.searchParams.get('k') !== lock) return new Response('Password missing or wrong.', { status: 401 });
      if (!configured()) return new Response('Google keys are not set on Netlify yet (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI).', { status: 500 });
      const state = crypto.randomUUID();
      await s.setJSON('oauth-state', { state, at: Date.now() });
      return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: process.env.GOOGLE_REDIRECT_URI, response_type: 'code', scope: SCOPES,
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state, login_hint: url.searchParams.get('hint') || ''
      }), 302);
    }
    if (route === 'callback') {
      const saved = await s.get('oauth-state', { type: 'json' });
      if (!saved || saved.state !== url.searchParams.get('state') || Date.now() - saved.at > 15 * 60000)
        return new Response('That Google approval link expired or did not come from this site. Start again from Settings.', { status: 400 });
      await s.delete('oauth-state');
      if (url.searchParams.get('error')) return Response.redirect(new URL('/#/settings', url).toString(), 302);
      const d = await tokenCall({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: process.env.GOOGLE_REDIRECT_URI });
      if (!d.refresh_token) return new Response('Google did not hand back a long-term key. Remove "AGFI" under myaccount.google.com → Security → Third-party access, then connect again.', { status: 400 });
      let email = '';
      try { email = JSON.parse(Buffer.from(String(d.id_token).split('.')[1], 'base64url').toString()).email || ''; } catch {}
      await s.setJSON('tokens', { refresh_token: d.refresh_token, access_token: d.access_token, expiresAt: Date.now() + (d.expires_in || 3600) * 1000, email, connectedAt: new Date().toISOString() });
      return Response.redirect(new URL('/#/settings', url).toString(), 302);
    }

    if (lock && req.headers.get('x-portal-key') !== lock) return json({ error: 'locked' }, 401);

    if (route === 'status') {
      const t = await s.get('tokens', { type: 'json' });
      return json({ configured: configured(), connected: !!t, email: (t && t.email) || '' });
    }
    if (route === 'disconnect' && req.method === 'POST') {
      const t = await s.get('tokens', { type: 'json' });
      if (t) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t.refresh_token), { method: 'POST' }); } catch {} }
      await s.delete('tokens');
      return json({ ok: true });
    }

    const tok = await accessToken(s);
    if (!tok) return json({ error: 'not connected' }, 409);

    if (route === 'save-bid' && req.method === 'POST') {
      const b = await req.json();
      if (!b.bidId || !b.html) return json({ error: 'bidId and html required' }, 400);
      const key = 'bid-' + String(b.bidId).replace(/[^A-Za-z0-9_-]/g, '');
      const rec = (await s.get(key, { type: 'json' })) || {};
      const parent = await bidsFolder(s, tok);
      const folderName = clean(b.folderName) || 'Bid ' + b.bidId;
      if (!(await exists(tok, rec.folderId))) {
        const f = await makeFolder(tok, folderName, parent);
        Object.assign(rec, { folderId: f.id, folderLink: f.webViewLink || ('https://drive.google.com/drive/folders/' + f.id), docId: null, jsonId: null });
      } else if (rec.folderName !== folderName) {
        await g(tok, `https://www.googleapis.com/drive/v3/files/${rec.folderId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: folderName }) });
      }
      rec.folderName = folderName;
      const doc = await putFile(tok, rec.docId, { name: clean(b.docName) || 'Bid', mimeType: DOC, parents: [rec.folderId] }, 'text/html', b.html);
      rec.docId = doc.id; rec.docLink = doc.webViewLink || ('https://docs.google.com/document/d/' + doc.id);
      if (b.json) { const j = await putFile(tok, rec.jsonId, { name: 'bid-data.json', parents: [rec.folderId] }, 'application/json', b.json); rec.jsonId = j.id; }
      rec.savedAt = new Date().toISOString();
      await s.setJSON(key, rec);
      return json({ ok: true, folderLink: rec.folderLink, docLink: rec.docLink, savedAt: rec.savedAt });
    }

    return json({ error: 'Unknown route' }, 404);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
};

export const config = { path: ['/api/gdrive', '/api/gdrive/*'] };
