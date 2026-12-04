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
      const per = b.buyUnit || b.unit || 'each';
      const sold = b.buyUnit ? `It is bought per ${b.buyUnit}${b.perBuyUnit && +b.perBuyUnit !== 1 ? ` (= ${b.perBuyUnit} ${b.unit})` : ''}.` : '';
      const prompt = `Find what this construction material costs RIGHT NOW at stores near ${region}:
"${b.name}"${b.sku ? ` (Home Depot SKU ${b.sku})` : ''} — category: ${b.category || 'n/a'}. ${sold}
Check, in this order:
1. Home Depot (homedepot.com) — the same product if possible.
2. Lowe's (lowes.com) — the same or the closest equivalent (same size, grade and type).
3. One or two local or trade suppliers that serve Pasco/Hernando County (for example 84 Lumber, a local lumber yard, Sherwin-Williams for paint, Ferguson or Hughes for plumbing, City Electric Supply or Graybar for electrical, Floor & Decor for flooring/tile) — only where that kind of store sells this item.
Use the price per ${per}, before tax, as shown on the store's page. Skip sale prices that need a coupon or a membership, and skip bulk/pallet pricing.
If you cannot see a real current price for a store, leave that store out. NEVER estimate or guess a price.
Reply at the end with ONLY one JSON object:
{"per": "${per}", "found": true/false,
 "stores": [{"store": "Home Depot" | "Lowe's" | store name, "product": exact product name you priced, "price": number, "url": "link to the product page",
             "match": "same" | "equivalent", "note": "e.g. in stock at Port Richey, online only, price varies by store" }],
 "low": lowest price in stores or null, "high": highest price in stores or null,
 "basis": one short sentence on how reliable this is}`;
      const loc = { type: 'approximate', city: 'Hudson', region: 'Florida', country: 'US', timezone: 'America/New_York' };
      const tryTools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6, user_location: loc },
                        { type: 'web_search_20250305', name: 'web_search', max_uses: 6, user_location: loc }];
      let d = null, lastErr = null;
      for (const tool of tryTools) {
        try {
          let messages = [{ role: 'user', content: prompt }];
          d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 4000, messages, tools: [tool] });
          // long searches can pause; continue them (up to 3 times)
          for (let i = 0; i < 3 && d.stop_reason === 'pause_turn'; i++) {
            messages = [...messages, { role: 'assistant', content: d.content }];
            d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 4000, messages, tools: [tool] });
          }
          break;
        } catch (e) { lastErr = e; d = null; if (e.status !== 400) break; }   // 400 = this tool version isn't available → try the next
      }
      if (!d) return json({ error: 'Web price search failed: ' + (lastErr && lastErr.message) + ' — web search must be turned on for your API key (console.anthropic.com → Settings → Privacy / Web search).' }, 502);
      const out = lastJson(d);
      if (!out) return json({ error: 'No usable price result came back — try again.' }, 422);
      out.stores = (Array.isArray(out.stores) ? out.stores : []).filter(x => x && Number(x.price) > 0 && /^https?:\/\//.test(String(x.url || '')));
      const prices = out.stores.map(x => Number(x.price));
      out.low = prices.length ? Math.min(...prices) : null; out.high = prices.length ? Math.max(...prices) : null;
      out.found = prices.length > 0;
      out.sources = out.stores.map(x => ({ name: x.store + ' — ' + (x.product || ''), url: x.url, price: x.price }));
      out.checkedAt = new Date().toISOString().slice(0, 10);
      return json({ ok: true, range: out });
    }

    return json({ error: 'Unknown mode' }, 400);
  } catch (e) {
    return json({ error: e.message }, e.status === 429 ? 429 : 500);
  }
};

export const config = { path: '/api/est-ai' };
