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
async function callClaude(body, signal) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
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
      // ONE store group per call, so each call stays well inside Netlify's 60-second limit.
      // The browser runs the three groups side by side and merges them.
      if (!b.name) return json({ error: 'name required' }, 400);
      const region = b.region || 'Hudson, FL (Pasco and Hernando County)';
      const per = b.buyUnit || b.unit || 'each';
      const sold = b.buyUnit ? `It is bought per ${b.buyUnit}${b.perBuyUnit && +b.perBuyUnit !== 1 ? ` (= ${b.perBuyUnit} ${b.unit})` : ''}.` : '';
      const group = ['homedepot', 'lowes', 'local'].includes(b.store) ? b.store : 'homedepot';
      const where = {
        homedepot: `Home Depot (homedepot.com) only.${b.sku ? ` Home Depot store SKU is ${b.sku} — find that exact product.` : ''}`,
        lowes: `Lowe's (lowes.com) only — the same product, or the closest equivalent (same size, grade and type).`,
        local: `one or two LOCAL or TRADE suppliers serving Pasco/Hernando County, Florida, that sell this kind of item (for example 84 Lumber or a local lumber yard for lumber, Sherwin-Williams for paint, Ferguson or Hughes for plumbing, City Electric Supply or Graybar for electrical, Floor & Decor for flooring/tile). NOT Home Depot or Lowe's.`
      }[group];
      const prompt = `Find the current price of this construction material at ${where}
Item: "${b.name}" — category: ${b.category || 'n/a'}. ${sold} Area: ${region}.
RULES — a wrong price is worse than no price:
- Search, then OPEN the product page with the fetch tool and read the price on that page. Do not use prices from search snippets, ads or comparison sites.
- The price must be for ONE ${per}, before tax — not a pallet or multi-pack price, and not a coupon/membership price.
- "same" = same brand, product line and size. Anything else is "equivalent" — say what differs in "note".
- If the page shows no price (e.g. "Get Pricing & Availability"), return no store. Never fill a price in from memory.
- Copy the exact price text you saw on the page (e.g. "$10.97") into "evidence".
- Be quick: at most 2 searches and 2 page opens.
Reply with ONLY one JSON object:
{"per": "${per}", "stores": [{"store": "store name", "product": "exact product name", "price": number, "url": "product page link",
  "match": "same" | "equivalent", "evidence": "price text seen", "note": "" }], "basis": "one short sentence"}`;
      const loc = { type: 'approximate', city: 'Hudson', region: 'Florida', country: 'US', timezone: 'America/New_York' };
      const n = group === 'local' ? 3 : 2;
      const tryTools = [[{ type: 'web_search_20260209', name: 'web_search', max_uses: n, user_location: loc }, { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: n }],
                        [{ type: 'web_search_20250305', name: 'web_search', max_uses: n, user_location: loc }, { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: n }],
                        [{ type: 'web_search_20250305', name: 'web_search', max_uses: n + 1, user_location: loc }]];
      const started = Date.now(), DEADLINE = 50000;      // stop at 50 s, before Netlify's 60 s cut-off
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), DEADLINE);
      let d = null, lastErr = null;
      try {
        for (const tools of tryTools) {
          try {
            let messages = [{ role: 'user', content: prompt }];
            d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 3000, messages, tools }, ctrl.signal);
            for (let i = 0; i < 2 && d.stop_reason === 'pause_turn' && Date.now() - started < DEADLINE - 12000; i++) {
              messages = [...messages, { role: 'assistant', content: d.content }];
              d = await callClaude({ model: process.env.PRICE_MODEL || 'claude-sonnet-5-5', max_tokens: 3000, messages, tools }, ctrl.signal);
            }
            break;
          } catch (e) { lastErr = e; d = null; if (e.name === 'AbortError' || e.status !== 400 || e.plain) break; }
        }
      } finally { clearTimeout(timer); }
      if (!d && lastErr && lastErr.name === 'AbortError') return json({ ok: true, group, timedOut: true, range: { stores: [], dropped: [], per } });
      if (!d) return json({ error: (lastErr && lastErr.plain) ? lastErr.message : 'Price search failed: ' + (lastErr && lastErr.message) }, 502);
      const out = lastJson(d) || { stores: [] };
      const shows = (ev, p) => { const t = String(ev || '').replace(/,/g, ''); return t.includes(Number(p).toFixed(2)) || (Number.isInteger(+p) && t.includes('$' + p)); };
      out.dropped = [];
      out.stores = (Array.isArray(out.stores) ? out.stores : []).filter(x => {
        const ok = x && Number(x.price) > 0 && /^https?:\/\//.test(String(x.url || '')) && shows(x.evidence, x.price);
        if (!ok && x && x.store) out.dropped.push(x.store); return ok; });
      out.per = out.per || per;
      return json({ ok: true, group, seconds: Math.round((Date.now() - started) / 1000), range: out });
    }

    return json({ error: 'Unknown mode' }, 400);
  } catch (e) {
    return json({ error: e.message }, e.status === 429 ? 429 : 500);
  }
};

export const config = { path: '/api/est-ai' };
