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

function plainError(status, txt) {
  if (/credit balance is too low/i.test(txt)) return 'Your Anthropic API account is out of credits. Add credits at console.anthropic.com → Plans & Billing, then try again.';
  if (status === 401 || /invalid x-api-key|authentication/i.test(txt)) return 'The ANTHROPIC_API_KEY on Netlify is wrong or was deleted. Make a new key and update it in Netlify.';
  if (status === 429 || /rate limit/i.test(txt)) return 'Too many checks at once — wait a minute and try again.';
  if (status === 529 || /overloaded/i.test(txt)) return 'Anthropic is busy right now — try again in a minute.';
  if (/web search is not enabled|web_search.*not enabled/i.test(txt)) return 'Web search is turned off for your API account. Turn it on at console.anthropic.com → Settings → Privacy.';
  return null;
}
async function callClaude(body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body)
  });
  const txt = await r.text();
  if (!r.ok) { const plain = plainError(r.status, txt); throw Object.assign(new Error(plain || ('Anthropic API ' + r.status + ': ' + txt.slice(0, 300))), { status: r.status, plain: !!plain }); }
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
RULES — a wrong price is worse than no price:
- OPEN each product page with the fetch tool and read the price on that page. Do not take prices from search-result snippets, ads, price-comparison sites or other stores' pages.
- The price must be for ONE ${per}, before tax — not a pallet, a multi-pack or a "per bag when you buy 48" price, and not a coupon/membership/sale-with-conditions price.
- "same" means the same brand, product line and size. A different brand or formula is "equivalent" — say what differs in "note".
- Lowe's and some other stores hide the price until a store is chosen ("Get Pricing & Availability"). If the page you opened does not show a price, LEAVE THAT STORE OUT. Never fill a price in from memory or from another listing.
- For each store, copy the exact price text you saw on the page (e.g. "$10.97") into "evidence".
Reply at the end with ONLY one JSON object:
{"per": "${per}", "found": true/false,
 "stores": [{"store": "Home Depot" | "Lowe's" | store name, "product": exact product name you priced, "price": number, "url": "link to the product page",
             "match": "same" | "equivalent", "evidence": "exact price text seen on that page", "note": "what differs, or e.g. in stock at Port Richey / online only" }],
 "low": lowest price in stores or null, "high": highest price in stores or null,
 "basis": one short sentence on how reliable this is}`;
      const loc = { type: 'approximate', city: 'Hudson', region: 'Florida', country: 'US', timezone: 'America/New_York' };
      // search + fetch (so the price is read off the real product page); older versions as a fallback
      const tryTools = [[{ type: 'web_search_20260209', name: 'web_search', max_uses: 5, user_location: loc }, { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 5 }],
                        [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5, user_location: loc }, { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 5 }],
                        [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6, user_location: loc }]];
      let d = null, lastErr = null;
      for (const tools of tryTools) {
        try {
          let messages = [{ role: 'user', content: prompt }];
          d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 5000, messages, tools });
          // long searches can pause; continue them (up to 4 times)
          for (let i = 0; i < 4 && d.stop_reason === 'pause_turn'; i++) {
            messages = [...messages, { role: 'assistant', content: d.content }];
            d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 5000, messages, tools });
          }
          break;
        } catch (e) { lastErr = e; d = null; if (e.status !== 400 || e.plain) break; }   // only an unknown-tool 400 tries the next version
      }
      if (!d) return json({ error: (lastErr && lastErr.plain) ? lastErr.message : 'Web price search failed: ' + (lastErr && lastErr.message) }, 502);
      const out = lastJson(d);
      if (!out) return json({ error: 'No usable price result came back — try again.' }, 422);
      // keep a store only if it has a real link AND the quoted page text contains that price
      const shows = (ev, p) => { const t = String(ev || '').replace(/,/g, ''); return t.includes(Number(p).toFixed(2)) || (Number.isInteger(+p) && t.includes('$' + p)); };
      out.dropped = [];
      out.stores = (Array.isArray(out.stores) ? out.stores : []).filter(x => {
        const ok = x && Number(x.price) > 0 && /^https?:\/\//.test(String(x.url || '')) && shows(x.evidence, x.price);
        if (!ok && x && x.store) out.dropped.push(x.store); return ok; });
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
