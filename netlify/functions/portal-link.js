// AGFI Estimator — READ-ONLY link to the AGFI Portal 2027.
// It only ever makes GET requests to the portal's own /api/bos-data and /api/bos-file.
// It cannot change or delete anything there, and nothing in the portal has to change.
//
//   GET /api/portal-link/receipts      → the portal's material/receipt records (totals, vendor, job, photo key)
//   GET /api/portal-link/file?key=…    → one receipt photo from the portal (so it can be read line by line here)
//
// Netlify env vars (on THIS site, agfiestimator) — the same two the Leads link uses:
//   PORTAL_URL        https://agfiportal2027.netlify.app
//   PORTAL_PASSWORD   the portal's PORTAL_KEY (leave out if the portal has no lock)
//   PORTAL_KEY        this site's own password

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: HEADERS });
const cleanKey = k => String(k || '').replace(/[^A-Za-z0-9_\-.]/g, '').slice(0, 200);

const portalUrl = () => String(process.env.PORTAL_URL || '').replace(/\/+$/, '');
async function portalGet(path) {
  const r = await fetch(portalUrl() + path, { headers: process.env.PORTAL_PASSWORD ? { 'x-portal-key': process.env.PORTAL_PASSWORD } : {} });
  if (r.status === 401) throw new Error('The portal refused the password (PORTAL_PASSWORD).');
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// The portal's exact field names aren't fixed here, so records are found by shape:
// any array under a key that sounds like materials/receipts/expenses.
function findReceiptArrays(state) {
  const out = [];
  for (const [k, v] of Object.entries(state || {})) {
    if (Array.isArray(v) && /material|receipt|expense|purchase/i.test(k)) out.push([k, v]);
  }
  return out;
}
const pick = (o, re) => { for (const [k, v] of Object.entries(o)) if (re.test(k) && v != null && v !== '') return v; return ''; };
function fileKeyOf(o) {
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string' && /key|file|photo|image|img|receipt|attach/i.test(k) && !/^data:/.test(v) && v.length < 200 && /^[A-Za-z0-9_\-.]+$/.test(v) && !/^(id|jobId)$/i.test(k)) return v;
    if (v && typeof v === 'object' && !Array.isArray(v) && /file|photo|receipt|attach/i.test(k)) { const kk = v.key || v.fileKey; if (kk) return kk; }
  }
  return '';
}
function jobNames(state) {
  const map = {};
  for (const [k, v] of Object.entries(state || {})) {
    if (!Array.isArray(v) || !/job/i.test(k)) continue;
    v.forEach(j => { if (j && typeof j === 'object') { const id = j.jobId || j.id || j.number; if (id) map[id] = j.customer || j.customerName || j.name || ''; } });
  }
  return map;
}

export default async (req) => {
  const lock = process.env.PORTAL_KEY;
  if (lock && req.headers.get('x-portal-key') !== lock) return json({ error: 'locked' }, 401);
  if (req.method !== 'GET') return json({ error: 'Read only' }, 405);
  if (!portalUrl())
    return json({ error: 'not linked', help: 'Add PORTAL_URL and PORTAL_PASSWORD in Netlify → agfiestimator → Environment variables.' }, 409);

  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/portal-link\/?/, '').replace(/\/$/, '');
  try {
    if (route === 'receipts') {
      const state = await portalGet('/api/bos-data');
      if (!state) return json({ ok: true, rows: [], note: 'The portal has no saved data yet.' });
      const jobs = jobNames(state);
      const rows = [];
      const arrays = findReceiptArrays(state);
      arrays.forEach(([listName, arr]) => arr.forEach((r, i) => {
        if (!r || typeof r !== 'object') return;
        const jobId = pick(r, /^job(id)?$/i);
        rows.push({
          portalId: listName + ':' + (r.id || i),
          date: pick(r, /^date$/i), vendor: pick(r, /vendor|store|supplier/i),
          amount: Number(pick(r, /^(amount|total)$/i)) || 0,
          description: pick(r, /desc|note|memo/i), category: pick(r, /categ/i),
          jobId, customer: jobs[jobId] || '', fileKey: fileKeyOf(r)
        });
      }));
      rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return json({ ok: true, rows, lists: arrays.map(a => a[0]), topKeys: Object.keys(state) });
    }

    if (route === 'file') {
      const key = cleanKey(url.searchParams.get('key'));
      if (!key) return json({ error: 'key required' }, 400);
      const rec = await portalGet('/api/bos-file?key=' + encodeURIComponent(key));
      return rec ? json({ ok: true, name: rec.name, type: rec.type, data: rec.data }) : json({ error: 'That photo is not in the portal' }, 404);
    }
    return json({ error: 'Unknown route' }, 404);
  } catch (e) {
    return json({ error: 'Portal read failed: ' + e.message }, 500);
  }
};

export const config = { path: ['/api/portal-link', '/api/portal-link/*'] };
