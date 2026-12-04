import { getStore } from '@netlify/blobs';

// AGFI Estimator — main data store (price list, receipts, bids).
// Store 'agfi-estimator' belongs to this site only. The 2027 portal is only ever READ (see portal-link.js).
//
// Revision checking: every save carries the revision it was built on (_baseRev).
// If the server has moved on since then (another browser saved), the save is
// refused with 409 instead of silently overwriting newer work.
//
// Optional lock: set PORTAL_KEY in Netlify env vars and every request must send
// the same value in the x-portal-key header (the app asks for it once per browser).

const STORE = 'agfi-estimator';
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: HEADERS });

function store() {
  const siteID = process.env.BLOBS_SITE_ID, token = process.env.BLOBS_TOKEN;
  // strong = always read the newest copy (the default can return an older copy for up to ~60 s after a save)
  return siteID && token ? getStore({ name: STORE, siteID, token, consistency: 'strong' }) : getStore({ name: STORE, consistency: 'strong' });
}
function authorised(req) {
  const key = process.env.PORTAL_KEY;
  return !key || req.headers.get('x-portal-key') === key;
}

export default async (req) => {
  if (!authorised(req)) return json({ error: 'locked' }, 401);
  try {
    const s = store();

    if (req.method === 'GET') {
      const data = await s.get('state', { type: 'json' });
      return json(data ?? null);
    }

    if (req.method === 'POST') {
      const body = await req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Expected a JSON object' }, 400);

      const current = await s.get('state', { type: 'json' });
      const serverRev = Number((current && current._rev) || 0);
      const baseRev = Number(body._baseRev || 0);
      if (current && baseRev < serverRev) {
        return json({ error: 'conflict', serverRev, baseRev,
          serverSavedAt: current._savedAt || null, serverDevice: current._device || null }, 409);
      }

      // Keep the previous copy before overwriting — one step of server-side undo.
      if (current) await s.setJSON('state-previous', current);

      const rev = serverRev + 1;
      const savedAt = new Date().toISOString();
      const out = Object.assign({}, body, { _rev: rev, _savedAt: savedAt, _device: body._device || null });
      delete out._baseRev;
      await s.setJSON('state', out);

      // A dated copy once per day, kept on the server (separate from the browser's own snapshots).
      const day = savedAt.slice(0, 10);
      const daily = await s.get('daily-' + day, { type: 'json' });
      if (!daily) await s.setJSON('daily-' + day, out);

      return json({ ok: true, rev, savedAt });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    return json({ error: err.message }, 500);
  }
};

export const config = { path: '/api/est-data' };
