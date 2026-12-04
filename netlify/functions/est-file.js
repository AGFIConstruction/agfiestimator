import { getStore } from '@netlify/blobs';

// AGFI Estimator — receipt photos uploaded here.
// POST {key,name,type,data(dataURL)} · GET ?key=… · DELETE ?key=…

const STORE = 'agfi-estimator-files';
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
const cleanKey = k => String(k || '').replace(/[^A-Za-z0-9_\-.]/g, '').slice(0, 200);

export default async (req) => {
  if (!authorised(req)) return json({ error: 'locked' }, 401);
  try {
    const s = store();
    const url = new URL(req.url);

    if (req.method === 'GET') {
      const key = cleanKey(url.searchParams.get('key'));
      if (!key) return json({ error: 'key required' }, 400);
      const rec = await s.get(key, { type: 'json' });
      return rec ? json(rec) : json({ error: 'not found' }, 404);
    }

    if (req.method === 'POST') {
      const b = await req.json();
      const key = cleanKey(b && b.key);
      if (!key || !b.data) return json({ error: 'key and data required' }, 400);
      await s.setJSON(key, { name: b.name || '', type: b.type || '', data: b.data, uploadedAt: new Date().toISOString() });
      return json({ ok: true, key });
    }

    if (req.method === 'DELETE') {
      const key = cleanKey(url.searchParams.get('key'));
      if (key) await s.delete(key);
      return json({ ok: true });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    return json({ error: err.message }, 500);
  }
};

export const config = { path: '/api/est-file' };
