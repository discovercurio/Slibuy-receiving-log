/**
 * GET /api/price?id=6038421[&pid=4020477][&fresh=1]
 *
 * Vercel serverless function (plain Node, no dependencies). Looks one sliBuy auction up and returns JSON:
 * title, photo, condition, price, bid count, MSRP, end time and status:
 *   live       – auction still running, price = current bid
 *   sold       – ended with bids, price = winning (sold) bid
 *   no-bids    – ended with 0 bids
 *   not-found  – sliBuy didn't return it
 *
 * How it looks an auction up (same calls the sliBuy website makes):
 *   1. POST /searchprojects  (search by the auction ID)   -> product ID, title, photo, price, end time
 *   2. GET  /getprodetails/<productId>/<auctionId>/1      -> bid count, open/closed flag, price
 * Once an auction ends, search may stop listing it. The scanner page remembers each auction's
 * product ID and sends it as &pid=, so step 2 can still find the sold price.
 */
const SITE = 'https://www.slibuy.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

module.exports = async function handler(req, res) {
  const q = req.query || Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (q.ping) return send(res, 200, { ok: true, ping: true, service: 'sliBuy price lookup' }, 0);

  const id = String(q.id || '').replace(/\D/g, '');
  const pidHint = String(q.pid || '').replace(/\D/g, '');
  if (!id || id.length > 12) return send(res, 400, { ok: false, error: 'Send ?id= with a numeric Auction ID.' }, 0);

  try {
    const result = await lookup(id, pidHint);
    // Let Vercel's edge cache absorb repeat lookups: 2 min while live, 6 h once ended.
    const ttl = q.fresh ? 0 : result.status === 'live' ? 120 : result.status === 'not-found' ? 300 : 21600;
    return send(res, 200, result, ttl);
  } catch (err) {
    return send(res, 502, { ok: false, error: String((err && err.message) || err) }, 0);
  }
};

function send(res, code, body, ttl) {
  res.setHeader('Cache-Control', ttl ? `public, s-maxage=${ttl}, stale-while-revalidate=60` : 'no-store');
  res.statusCode = code;
  res.end(JSON.stringify(body));
}

async function lookup(id, pidHint) {
  const now = new Date();
  const out = { ok: true, id, found: false, url: `${SITE}/search?searchbar=${id}`, checkedAt: now.toISOString(), sources: [] };

  // 1. search (by search bar, then by the site's auctionid parameter)
  let card = null, searchFailures = 0;
  for (const t of [{ keyword: id, auctionId: '' }, { keyword: '', auctionId: id }]) {
    try {
      const items = parseSearchHtml(await searchHtml(t.keyword, t.auctionId), now);
      card = items.find(it => it.auctionId === id) || null;
    } catch (e) { out.searchError = e.message; searchFailures++; }
    if (card) break;
  }
  if (card) {
    out.found = true; out.sources.push('search');
    Object.assign(out, { productId: card.productId, title: card.title, condition: card.condition, location: card.location,
      image: card.imageUrl, price: card.price, priceLabel: card.priceLabel || 'Current Price', end: card.end ? card.end.toISOString() : null });
  }

  // 2. detail popup: bids + open/closed (works with the product ID from search, or the one the page remembered)
  const pid = out.productId || pidHint;
  if (pid) {
    try {
      const d = parseDetailHtml(await detailHtml(pid, id));
      if (d.found) {
        out.found = true; out.sources.push('detail'); out.productId = pid;
        if (d.price != null) out.price = d.price;
        if (d.priceLabel) out.priceLabel = d.priceLabel;
        if (d.bids != null) out.bids = d.bids;
        if (d.end) out.end = d.end.toISOString();
        if (d.siteStatus) out.siteStatus = d.siteStatus;
        if (d.msrp) out.msrp = d.msrp;
        out.title = out.title || d.title; out.condition = out.condition || d.condition; out.image = out.image || d.image;
      }
    } catch (e) { out.detailError = e.message; }
  }

  if (!out.found) {
    // Couldn't reach sliBuy at all: report an error (not cached) rather than "not found".
    if (searchFailures === 2 && (!pid || out.detailError)) throw new Error(`Couldn’t reach sliBuy (${out.searchError}). Try again in a minute.`);
    out.status = 'not-found';
    out.note = 'sliBuy didn’t return this auction. Check the ID, or open the search on sliBuy. ' +
      '(Ended auctions can drop out of sliBuy’s search; scanning an item while it’s live lets the page find its sold price later.)';
    return out;
  }
  if (out.msrp == null) { const m = extractMsrp(out.title); if (m) out.msrp = m; }
  const ended = (out.end && new Date(out.end) <= now) || (out.siteStatus && out.siteStatus !== 'open');
  out.status = !ended ? 'live' : out.bids === 0 ? 'no-bids' : 'sold';
  return out;
}

/* ---------- sliBuy requests ---------- */
async function get(url, opts, tries = 2) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01', ...(opts.headers || {}) } });
      if (r.ok) return await r.text();
      if (![403, 429].includes(r.status) && r.status < 500) throw new Error(`HTTP ${r.status} from sliBuy`);
    } catch (e) { if (i === tries - 1) throw e.name === 'AbortError' ? new Error('sliBuy took too long to answer') : e; }
    finally { clearTimeout(timer); }
    await new Promise(r => setTimeout(r, 1500));
  }
  throw new Error('sliBuy is busy right now — try again in a minute.');
}
function htmlOf(txt) { try { return JSON.parse(txt).html || ''; } catch { return txt; } }

async function searchHtml(keyword, auctionId) {
  const body = 'ajax=1&sh_limit=&uid=&gt=0&auctiontype=&auctionid=' + encodeURIComponent(auctionId) + '&orderby=1' +
    '&searchbar=' + encodeURIComponent(keyword) + '&page=1&fromprice=&toprice=&upcoming=&update=&uptime=&storedate=&wholedate=&ajax=1';
  return htmlOf(await get(`${SITE}/searchprojects`, { method: 'POST', body,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Origin': SITE,
               'Referer': `${SITE}/search?searchbar=${encodeURIComponent(keyword || auctionId)}` } }));
}
async function detailHtml(pid, aid) {
  return htmlOf(await get(`${SITE}/getprodetails/${encodeURIComponent(pid)}/${encodeURIComponent(aid)}/1?ajax=1&orderby=1&_=${Date.now()}`,
    { method: 'GET', headers: { 'Referer': `${SITE}/search?searchbar=${encodeURIComponent(aid)}` } }));
}

/* ---------- parsing (ported from the sliBuy Scanner Apps Script) ---------- */
function decodeEntities(s) {
  return String(s || '').replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** "Sun Oct 25 2026 17:00:00 GMT-0500 (Central Daylight Time)" -> Date */
function parseSiteDate(s) {
  const m = /([A-Z][a-z]{2}) (\d{1,2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT([+-])(\d{2})(\d{2})/.exec(s || '');
  if (!m) return null;
  const utc = Date.UTC(+m[3], MONTHS[m[1]], +m[2], +m[4], +m[5], +m[6]);
  return new Date(utc - (+m[8] * 60 + +m[9]) * 60000 * (m[7] === '-' ? -1 : 1));
}
/** "$40.57 MSRP", "$1,299.99 MSRP", "$120 MSRP ($60 x 2)", "MSRP $99" -> number or null */
function extractMsrp(title) {
  const s = String(title || '');
  const m = /\$\s*([\d,]*\.?\d+)\s*MSRP\b/i.exec(s) || /\bMSRP\s*(?:of|:|-)?\s*\$\s*([\d,]*\.?\d+)/i.exec(s);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return isNaN(n) || n <= 0 ? null : n;
}
function parseSearchHtml(html, fetchedAt) {
  const items = [];
  for (const c of html.split(/<div class="rmwatch_/).slice(1)) {
    const aid = (/Auction Id:\s*<\/strong>\s*(\d+)/.exec(c) || [])[1];
    if (!aid) continue;
    let end = parseSiteDate((/id="tim\d+" value="([^"]*)"/.exec(c) || [])[1]);
    if (!end) { const rem = (/id="remainDay\d+" value="(\d+)"/.exec(c) || [])[1]; if (rem) end = new Date(fetchedAt.getTime() + Number(rem)); }
    const price = (/class="[^"]*masprice\d+[^"]*">([^<]*)</.exec(c) || [])[1];
    items.push({
      auctionId: aid,
      productId: (/^(\d+)/.exec(c) || [])[1] || '',
      title: decodeEntities((/id="ptitle_\d+"[^>]*>([\s\S]*?)<\/h3>/.exec(c) || [])[1]),
      condition: decodeEntities((/class="pro_condition"[^>]*>([\s\S]*?)<\/span>/.exec(c) || [])[1]),
      end,
      priceLabel: decodeEntities((/class="ftnbld bpsstext_\d+">([^<]*)</.exec(c) || [])[1]).replace(/:$/, ''),
      price: price ? Number(String(price).replace(/[^0-9.]/g, '')) : null,
      location: decodeEntities((/Location:\s*<\/strong>\s*<br\s*\/?>([^<]*)</.exec(c) || [])[1]),
      // the card's thumbnail often 403s on S3; its onError fallback is the full-size photo
      imageUrl: (/onThumbnailError\(this,\s*'([^']+)'/.exec(c) || [])[1] || (/<img[^>]*magnifypopnew[^>]*?\ssrc="([^"]+)"/.exec(c) || [])[1] || ''
    });
  }
  return items;
}
/** sliBuy's auction detail popup: price, label, bid count, MSRP, end time, open/closed flag. */
function parseDetailHtml(html) {
  if (!html) return { found: false };
  const price = (/class="[^"]*cbidyn[^"]*">\s*([\d,.]+)\s*</.exec(html) || [])[1];
  const title = (/class="[^"]*fb_title[^"]*"[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/.exec(html) || [])[1];
  const end = (/targetDateq\['\d+'\]\s*=\s*new Date\('([^']+)'\)/.exec(html) || [])[1];
  if (price == null && !title && !end) return { found: false };
  const label = (/sstext_\d+">\s*([^<:]+?)\s*:?\s*</.exec(html) || [])[1];
  const bids = (/>\s*(\d+)\s*Bids?\s*<\/a>/i.exec(html) || [])[1];
  const msrp = (/id="realtime_msrpval"\s+value="([\d.]+)"/.exec(html) || [])[1];
  const cond = (/class="pro_condition"[^>]*>([\s\S]*?)<\/span>/.exec(html) || [])[1];
  return {
    found: true,
    price: price != null ? Number(price.replace(/,/g, '')) : null,
    priceLabel: label ? decodeEntities(label) : '',
    bids: bids != null ? Number(bids) : (/No\s+Bids/i.test(html) ? 0 : null),
    msrp: msrp ? Number(msrp) : null,
    end: end ? parseSiteDate(end) : null,
    siteStatus: (/setIntreval\('\d+','(\w+)'/.exec(html) || [])[1] || '',
    title: title ? decodeEntities(title.replace(/\\"/g, '"').replace(/\\'/g, "'")) : '',
    condition: cond ? decodeEntities(cond) : '',
    image: (/id="fb_avatar"\s+value="([^"]+)"/.exec(html) || [])[1] || ''
  };
}

module.exports._test = { lookup, parseSearchHtml, parseDetailHtml };
