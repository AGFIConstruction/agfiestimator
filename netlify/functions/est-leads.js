// AGFI Estimator ⇄ AGFI Portal 2027 Leads.
//
// Every write goes through the portal's OWN save endpoint (/api/bos-data) with the portal's
// revision check, so it can never overwrite newer work: if the portal saved in between, the
// save is refused (409) and this function re-reads and tries again (up to 4 times).
//
//   GET  /api/leads                      → the portal's leads + its channel / job type / county lists
//   POST /api/leads {action:'create', lead:{customer, phone, email, address, county, jobType, leadSource, apptDate}}
//   POST /api/leads {action:'sync', leadId, bidId, status:'Draft'|'Sent'|'Won'|'Lost', amount, sentDate}
//
// Status rules (a lead is never moved backwards):
//   Sent → "Estimate Sent" with amount + date (starts the portal's follow-up reminders)
//   Won  → "Won" + decision date + amount, and the job is created exactly as the portal's jobFromLead() does
//   Lost → "Did Not Move Forward" + decision date
//   Draft → nothing changes
//
// Netlify env vars on agfiestimator:
//   PORTAL_URL        https://agfiportal2027.netlify.app
//   PORTAL_PASSWORD   the 2027 portal's PORTAL_KEY (leave out if the portal has no lock)
//   PORTAL_KEY        this site's own password

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: HEADERS });

const LEAD_SOLD = ['Won', 'Deposit Received'];
const NOT_WON = ['Did Not Move Forward', 'No Response'];
const BEFORE_SENT = ['New Call', 'Estimate Scheduled', 'Estimate Sent', 'Expired'];

const portalUrl = () => String(process.env.PORTAL_URL || '').replace(/\/+$/, '');
const pHeaders = () => Object.assign({ 'Content-Type': 'application/json' }, process.env.PORTAL_PASSWORD ? { 'x-portal-key': process.env.PORTAL_PASSWORD } : {});
// Florida (America/New_York) calendar date, same as the portal's today()
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const uid = () => Math.random().toString(36).slice(2, 10);
const n = v => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };

async function readState() {
  const r = await fetch(portalUrl() + '/api/bos-data', { headers: pHeaders() });
  if (r.status === 401) throw Object.assign(new Error('The portal refused the password (PORTAL_PASSWORD).'), { status: 502 });
  if (!r.ok) throw Object.assign(new Error('Portal read failed: HTTP ' + r.status), { status: 502 });
  const s = await r.json();
  if (!s || typeof s !== 'object') throw Object.assign(new Error('The portal has no saved data yet — open it once first.'), { status: 502 });
  s.leads = Array.isArray(s.leads) ? s.leads : []; s.jobs = Array.isArray(s.jobs) ? s.jobs : [];
  return s;
}
// Read → change → save with the portal's revision check; retry if someone saved in between.
async function mutate(change) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const s = await readState();
    const result = change(s);
    if (!result || result.noChange) return result || {};
    const body = Object.assign({}, s, { _baseRev: Number(s._rev || 0), _device: 'agfi-estimator' });
    const r = await fetch(portalUrl() + '/api/bos-data', { method: 'POST', headers: pHeaders(), body: JSON.stringify(body) });
    if (r.status === 409) { await new Promise(ok => setTimeout(ok, 400 + attempt * 600)); continue; }
    if (!r.ok) throw Object.assign(new Error('Portal save failed: HTTP ' + r.status), { status: 502 });
    return result;
  }
  throw Object.assign(new Error('The portal kept saving at the same moment — try again in a minute.'), { status: 409 });
}

// ---- copied from the portal (index.html v4 · Dec 3) so jobs come out identical ----
function nextJobId(S) {
  const yr = String(new Date().getFullYear()); let max = 0;
  S.jobs.forEach(j => { const m = /^(\d{4})-(\d+)$/.exec(String(j.jobId || '')); if (m && m[1] === yr) { const v = parseInt(m[2], 10); if (v > max) max = v; } });
  let id = yr + '-' + String(max + 1).padStart(3, '0'), guard = 0;
  while (S.jobs.some(j => j.jobId === id) && guard < 999) { max++; guard++; id = yr + '-' + String(max + 1).padStart(3, '0'); }
  return id;
}
function jobFromLead(S, lead) {
  if (!lead) return null;
  if (lead.jobId && S.jobs.some(j => j.jobId === lead.jobId)) return null;
  const jobId = nextJobId(S);
  const job = { id: uid(), jobId, customer: lead.customer || '', jobType: lead.jobType || '',
    customerType: lead.customerType || '', leadSource: lead.leadSource || '', county: lead.county || '',
    status: 'Scheduled', contract: n(lead.estimateAmount), estStart: '', estComplete: '',
    permitReq: 'No', permitClosed: 'N/A', fromLead: lead.id, notes: lead.notes || '' };
  S.jobs.push(job); lead.jobId = jobId;
  if (!lead.decisionDate) lead.decisionDate = today();
  return job;
}
// -------------------------------------------------------------------------------

const slim = l => ({ id: l.id, customer: l.customer || '', contact: l.contact || '', status: l.status || '', dateReceived: l.dateReceived || '',
  county: l.county || '', jobType: l.jobType || '', leadSource: l.leadSource || '', estimateAmount: l.estimateAmount || '', estimateDate: l.estimateDate || '',
  jobId: l.jobId || '', address: l.address || '', email: l.email || '', phone: l.phone || '', estBidId: l.estBidId || '', apptDate: l.apptDate || '' });

export default async (req) => {
  const lock = process.env.PORTAL_KEY;
  if (lock && req.headers.get('x-portal-key') !== lock) return json({ error: 'locked' }, 401);
  if (!portalUrl()) return json({ error: 'not linked', help: 'Add PORTAL_URL (and PORTAL_PASSWORD) in Netlify → agfiestimator → Environment variables.' }, 409);
  try {
    if (req.method === 'GET') {
      const s = await readState(), st = s.settings || {};
      return json({ ok: true, portalUrl: portalUrl(), leads: s.leads.map(slim),
        options: { channels: st.channels || [], jobTypes: st.jobTypes || [], counties: st.counties || [], customerTypes: st.customerTypes || [] } });
    }
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    const b = await req.json();

    if (b.action === 'create') {
      const x = b.lead || {};
      if (!String(x.customer || '').trim()) return json({ error: 'Customer name required' }, 400);
      const out = await mutate(S => {
        const contact = [x.phone, x.email].map(v => String(v || '').trim()).filter(Boolean).join(' · ');
        const lead = { id: uid(), dateReceived: today(), customer: String(x.customer).trim(), contact,
          leadSource: x.leadSource || '', customerType: x.customerType || '', jobType: x.jobType || '', county: x.county || '',
          estimateDate: '', estimateAmount: '', apptDate: x.apptDate || '', apptTime: x.apptTime || '',
          status: x.apptDate ? 'Estimate Scheduled' : 'New Call', decisionDate: '', jobId: '',
          notes: x.address ? 'Address: ' + x.address : '',
          // extra fields — the portal keeps them untouched; the estimating site uses them
          address: x.address || '', email: x.email || '', phone: x.phone || '', estBidId: b.bidId || '', fromEstimating: true };
        S.leads.push(lead);
        return { lead: slim(lead) };
      });
      return json(Object.assign({ ok: true }, out));
    }

    if (b.action === 'sync') {
      if (!b.leadId) return json({ error: 'leadId required' }, 400);
      const out = await mutate(S => {
        const l = S.leads.find(x => x.id === b.leadId);
        if (!l) return { noChange: true, missing: true };
        const amt = Math.round(n(b.amount) * 100) / 100, before = JSON.stringify(l);
        if (b.bidId && !l.estBidId) l.estBidId = b.bidId;
        let job = null, note = '';
        if (b.status === 'Sent') {
          if (BEFORE_SENT.includes(l.status)) { l.status = 'Estimate Sent'; l.estimateAmount = amt; if (!l.estimateDate) l.estimateDate = b.sentDate || today(); }
          else if (l.status === 'Estimate Sent') l.estimateAmount = amt;
          else note = 'Lead is already "' + l.status + '" in the portal — left as is.';
        } else if (b.status === 'Won') {
          if (!LEAD_SOLD.includes(l.status)) { l.status = 'Won'; l.estimateAmount = amt; if (!l.estimateDate) l.estimateDate = b.sentDate || today(); if (!l.decisionDate) l.decisionDate = today(); }
          job = jobFromLead(S, l);
        } else if (b.status === 'Lost') {
          if (!LEAD_SOLD.includes(l.status) && !NOT_WON.includes(l.status)) { l.status = 'Did Not Move Forward'; if (!l.decisionDate) l.decisionDate = today(); }
          else if (LEAD_SOLD.includes(l.status)) note = 'Lead is "' + l.status + '" in the portal — not changed to lost. Fix it there if the job fell through.';
        }
        const changed = JSON.stringify(l) !== before || !!job;
        return Object.assign(changed ? {} : { noChange: true }, { lead: slim(l), jobId: job ? job.jobId : (l.jobId || ''), createdJob: !!job, note });
      });
      if (out.missing) return json({ error: 'That lead is no longer in the portal (deleted?). Link the bid to another lead.' }, 404);
      return json(Object.assign({ ok: true }, out));
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: e.message }, e.status || 500);
  }
};

export const config = { path: '/api/leads' };
