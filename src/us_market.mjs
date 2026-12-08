// Polymarket US market data for the live recorder (record_live.mjs), all from the public gateway: no account and
// no API key. Pure helpers here (parsing, which seconds to write, latency stats) so they can be tested without the
// network (src/test_recorder.mjs); the recorder does the polling.
//
// What the gateway gives (checked Dec 8, 2026):
// - GET /v1/events?seriesId=375&startTimeMin=<ISO>&startTimeMax=<ISO>: the BTC 15-minute windows. Each event has one
//   market; identify it by assetPriceTerms.windowStart, never by guessing its slug ("cpc-btc-updown-15m-…").
//   A window's market is MARKET_STATUS_CLOSED until trading opens (about 90 s before the start), then OPEN, then
//   RESOLVED.
// - GET /v1/markets/{slug}/book: the whole book of the Up ("Yes", long) side. Buying Up pays an offer; buying Down
//   sells Up, so it costs 1 − bid. Also state, transactTime (the exchange's clock) and stats (shares traded, last
//   trade). Empty (no marketData) before trading opens.
// - GET /v1/markets/{slug}/settlement: {settlement: 1} Up won, {settlement: 0} Down won; "not found" until resolved.
// - GET /v1/asset-prices/history?assets=crypto:btc&bucket=ASSET_PRICE_BUCKET_1S: the BRTI settlement price, already
//   averaged over 60 s by the gateway. Its value at second T−1 equals the published priceToBeat of the window that
//   starts at T, and at T+899 its settlementPrice (34 of 34 published values on Dec 8, 2026). Up to 3600 seconds per
//   request; at least a week of history.
export const US = 'https://gateway.polymarket.us/v1';
export const US_SERIES = 375;
export const BOOK_LEVELS = 5;

export const isoSec = (unixSec) => new Date(unixSec * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
export const eventsUrl = (fromSec, toSec) => `${US}/events?seriesId=${US_SERIES}&startTimeMin=${isoSec(fromSec)}&startTimeMax=${isoSec(toSec)}&limit=20`;
export const bookUrl = (slug) => `${US}/markets/${encodeURIComponent(slug)}/book`;
export const settlementUrl = (slug) => `${US}/markets/${encodeURIComponent(slug)}/settlement`;
export const brtiUrl = (fromSec) => `${US}/asset-prices/history?assets=crypto:btc&from=${fromSec}&to=0&bucket=ASSET_PRICE_BUCKET_1S`;

// An ISO time with up to nanoseconds ("2026-12-08T07:26:55.107572967Z") → milliseconds; null if missing/unreadable.
export function timeMs(x) {
  if (!x) return null;
  if (typeof x === 'object' && x.seconds !== undefined) return +x.seconds * 1000 + Math.round((+x.nanos || 0) / 1e6);
  const ms = Date.parse(String(x).replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(ms) ? null : ms;
}
const money = (v) => (v && v.value !== undefined ? +v.value : v == null ? null : +v);

// The BTC 15-minute windows in an /events answer: [{ w (unix start), end, slug, status, fee, tick, minQty, open, close }].
export function parseWindows(json) {
  const out = [];
  for (const e of json?.events || []) {
    for (const m of e.markets || []) {
      const t = m.assetPriceTerms || {};
      if (t.horizon && t.horizon !== '15m') continue;
      if (t.asset?.symbol && t.asset.symbol !== 'btc') continue;
      const w = Date.parse(t.windowStart) / 1000;
      if (!Number.isFinite(w) || !m.slug) continue;
      out.push({
        w, end: Date.parse(t.windowEnd) / 1000 || w + 900, slug: m.slug, status: String(m.status || '').replace('MARKET_STATUS_', ''),
        fee: m.feeCoefficient ?? null, tick: m.orderPriceMinTickSize != null ? +m.orderPriceMinTickSize : null,
        minQty: m.minimumTradeQty != null ? +m.minimumTradeQty : null, open: money(t.priceToBeat), close: money(t.settlementPrice),
      });
    }
  }
  return out.sort((a, b) => a.w - b.w);
}

// A /book answer → the top BOOK_LEVELS of each side as [[price, shares], …] (bids best-first = highest; asks
// best-first = lowest), plus state, the exchange time, cumulative shares traded and the last trade. null = no book.
export function parseBook(json) {
  const md = json?.marketData;
  if (!md) return null;
  const levels = (xs, best) => (xs || []).map((x) => [money(x.px), +x.qty]).filter(([p, q]) => Number.isFinite(p) && q > 0)
    .sort((a, b) => (best === 'high' ? b[0] - a[0] : a[0] - b[0])).slice(0, BOOK_LEVELS);
  const st = md.stats || {};
  return {
    st: String(md.state || '').replace('MARKET_STATE_', ''), ts: timeMs(md.transactTime),
    b: levels(md.bids, 'high'), a: levels(md.offers, 'low'),
    v: st.sharesTraded != null ? +st.sharesTraded : null, lp: money(st.lastTradePx), lq: st.lastTradeQty != null ? +st.lastTradeQty : null,
  };
}
// What decides whether a book record is written: the levels, state and trades, not the clock.
export const bookKey = (bk) => JSON.stringify([bk.st, bk.b, bk.a, bk.v, bk.lp]);

// A /settlement answer → true (Up won), false (Down won) or null (not settled yet).
export function parseSettlement(json) {
  const s = json?.settlement;
  return s === 1 || s === '1' ? true : s === 0 || s === '0' ? false : null;
}

// An /asset-prices/history answer → [[second, price]] for the seconds that are complete: a second counts once a
// later second with prices exists (the last one in the answer may still change). Only seconds after `after`.
export function completeBrtiSeconds(json, after) {
  const series = (json?.series || []).find((s) => s.asset?.symbol === 'btc');
  const c = (series?.candles || []).filter((x) => +x.tickCount > 0).map((x) => [+x.timestamp, +x.close]).filter(([s, p]) => Number.isFinite(s) && p > 0);
  c.sort((a, b) => a[0] - b[0]);
  return c.slice(0, -1).filter(([s]) => s > after);
}

// Request round-trip times (ms) of one window → {n, p50, p95, max}.
export function latencyStats(ms) {
  if (!ms.length) return { n: 0, p50: null, p95: null, max: null };
  const xs = [...ms].sort((a, b) => a - b), at = (q) => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))];
  return { n: xs.length, p50: at(0.5), p95: at(0.95), max: xs[xs.length - 1] };
}
