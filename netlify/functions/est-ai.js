// AGFI Estimator — AI helpers. The API key stays on the server, never in the browser.
//
//   POST /api/est-ai  {mode:'receipt', imageBase64, mediaType}
//        → reads EVERY line item on a receipt (qty, unit, unit price) for the price list
//   POST /api/est-ai  {mode:'price', name, unit, buyUnit, perBuyUnit, category, region}
//        → a market price RANGE with sources, searched on the web. A sanity check, not a bid price.
//
// Netlify env vars:
//   ANTHROPIC_API_KEY   required (the same key the 2027 portal uses works)
//   RECEIPT_MODEL       optional — default claude-haiku-5-5
//   PRICE_MODEL         optional — default claude-sonnet-5-5 (better at reading search results)
//   PORTAL_KEY          the password for THIS site (give it to your contractor)

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: HEADERS });

async function callClaude(body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body)
  });
  const txt = await r.text();
  if (!r.ok) throw Object.assign(new Error('Anthropic API ' + r.status + ': ' + txt.slice(0, 300)), { status: r.status });
  return JSON.parse(txt);
}
function lastJson(d) {
  // With web search the answer is the LAST text block; take the last {...} in it.
  const texts = (d.content || []).filter(c => c.type === 'text').map(c => c.text || '');
  for (let i = texts.length - 1; i >= 0; i--) {
    const m = texts[i].match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch {} }
  }
  const all = texts.join('').match(/\{[\s\S]*\}/);
  if (all) { try { return JSON.parse(all[0]); } catch {} }
  return null;
}

const RECEIPT_PROMPT = `This is a receipt or supplier invoice for a construction contractor in Florida.
List EVERY purchased line item. Reply with ONLY one JSON object, no other text:
{
 "vendor": store/supplier name as printed,
 "date": "YYYY-MM-DD" or "",
 "subtotal": number or null, "tax": number or 0, "total": number or null,
 "lines": [ {
   "desc": item description as printed, expanded so a person can read it (e.g. "1/2in drywall 4x8 sheet"),
   "sku": SKU/item number if printed else "",
   "qty": number (default 1),
   "unit": how it was sold — "EA","SHT","BOX","GAL","BAG","LF","SF","BDL","RL","PC" etc.,
   "unitPrice": price for ONE of that unit, before tax, after any line discount,
   "total": line total before tax
 } ],
 "isRefund": true if a return,
 "confidence": "high" | "medium" | "low",
 "note": anything odd (faded, cut off, discounts you could not assign), else ""
}
Skip non-item lines (subtotal, tax, payment, change, rewards). Keep negative qty for returned items.`;

export default async (req) => {
  const lock = process.env.PORTAL_KEY;
  if (lock && req.headers.get('x-portal-key') !== lock) return json({ error: 'locked' }, 401);
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: 'ANTHROPIC_API_KEY is not set in Netlify → Site configuration → Environment variables.' }, 500);

  let b;
  try { b = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

  try {
    if (b.mode === 'receipt') {
      const { imageBase64, mediaType } = b;
      if (!imageBase64 || !mediaType) return json({ error: 'imageBase64 and mediaType required' }, 400);
      const block = mediaType === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: imageBase64 } }
        : { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } };
      const d = await callClaude({
        model: process.env.RECEIPT_MODEL || 'claude-haiku-5-5', max_tokens: 6000,
        messages: [{ role: 'user', content: [block, { type: 'text', text: RECEIPT_PROMPT }] }]
      });
      const out = lastJson(d);
      if (!out) return json({ error: 'The reader did not return a usable result (stop reason ' + d.stop_reason + '). Try a clearer photo.' }, 422);
      out.lines = Array.isArray(out.lines) ? out.lines : [];
      return json({ ok: true, receipt: out });
    }

    if (b.mode === 'price') {
      if (!b.name) return json({ error: 'name required' }, 400);
      const region = b.region || 'Hudson, FL (Pasco and Hernando County)';
      const sold = b.buyUnit ? `It is usually bought per ${b.buyUnit}${b.perBuyUnit ? ` (= ${b.perBuyUnit} ${b.unit})` : ''}.` : '';
      const prompt = `Find the current retail/contractor price range for this construction material near ${region}:
"${b.name}" (category: ${b.category || 'n/a'}). ${sold}
Search supplier sites (Home Depot, Lowe's, local supply houses, manufacturer list prices). Prefer prices shown for Florida stores.
Give the range per ${b.buyUnit || b.unit || 'unit'}, before tax. If you cannot find real prices, say so — do NOT guess.
Reply at the end with ONLY one JSON object:
{"low": number or null, "high": number or null, "per": "${b.buyUnit || b.unit || 'unit'}", "found": true/false,
 "basis": one sentence on what the range is based on,
 "sources": [{"name": "...", "url": "...", "price": number}] (max 5)}`;
      const body = {
        model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 3000,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 4 }]
      };
      let d;
      try { d = await callClaude(body); }
      catch (e) {
        // Web search not enabled on the API account: answer honestly that nothing was checked.
        return json({ error: 'Web price search failed: ' + e.message + ' — turn on web search for your API key in console.anthropic.com, or skip AI ranges.' }, 502);
      }
      const out = lastJson(d);
      if (!out) return json({ error: 'No usable price result came back.' }, 422);
      out.checkedAt = new Date().toISOString().slice(0, 10);
      return json({ ok: true, range: out });
    }

    return json({ error: 'Unknown mode' }, 400);
  } catch (e) {
    return json({ error: e.message }, e.status === 429 ? 429 : 500);
  }
};

export const config = { path: '/api/est-ai' };
