// Tests for the live recorder's Polymarket US and BRTI parts, the day-file reader and the recorder itself.
//   1. The parsing helpers (us_market.mjs) on answers shaped like the real ones.
//   2. The same helpers on the live public gateway (read-only market data, no account): a window that already
//      finished, whose BRTI seconds must reproduce its published open and close.
//   3. The day-file reader on plain and gzipped files.
//   4. The real recorder for ~90 s in a throwaway folder: every kind of record appears, status.json is written, and
//      an old day file is gzipped (and reads back the same).
// Usage: node src/test_recorder.mjs [--offline]   (--offline skips 2 and 4)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(new URL('.', import.meta.url));
import { timeMs, parseWindows, parseBook, bookKey, parseSettlement, completeBrtiSeconds, latencyStats, eventsUrl, settlementUrl, brtiUrl, isoSec } from './us_market.mjs';
import { readLiveRecords, liveDayFiles } from './live_files.mjs';

const OFFLINE = process.argv.includes('--offline');
let passed = 0; const failed = [];
const check = (name, ok, detail) => { if (ok) passed++; else failed.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail).slice(0, 400)}`); };
// A rate-limited or failing gateway can answer with an HTML page: that counts as no answer (null), not a crash.
const getJson = async (u) => { const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); try { return await r.json(); } catch { console.log(`      (HTTP ${r.status} without JSON from ${u.split('?')[0]})`); return null; } };

// ---------- 1. helpers on shaped answers ----------
check('exchange time with nanoseconds → ms', timeMs('2026-12-08T07:26:55.107572967Z') === Date.parse('2026-12-08T07:26:55.107Z'));
check('missing time → null', timeMs(null) === null && timeMs('nonsense') === null);
const events = { events: [
  { markets: [{ slug: 'cpc-btc-updown-15m-2026-12-08-0730z', status: 'MARKET_STATUS_CLOSED', feeCoefficient: 0.11, orderPriceMinTickSize: 0.01, minimumTradeQty: 0.01,
    assetPriceTerms: { horizon: '15m', asset: { symbol: 'btc' }, windowStart: '2026-12-08T07:30:00Z', windowEnd: '2026-12-08T07:45:00Z', priceToBeat: null, settlementPrice: null } }] },
  { markets: [{ slug: 'cpc-btc-updown-15m-2026-12-08-0715z', status: 'MARKET_STATUS_OPEN', feeCoefficient: 0.11,
    assetPriceTerms: { horizon: '15m', asset: { symbol: 'btc' }, windowStart: '2026-12-08T07:15:00Z', windowEnd: '2026-12-08T07:30:00Z', priceToBeat: { value: '47469.66', currency: 'USD' } } }] },
  { markets: [{ slug: 'cpc-eth-updown-15m-x', assetPriceTerms: { horizon: '15m', asset: { symbol: 'eth' }, windowStart: '2026-12-08T07:15:00Z' } }] },
] };
const ws = parseWindows(events);
check('windows: BTC only, oldest first, by windowStart (not by slug)', ws.length === 2 && ws[0].w === Date.parse('2026-12-08T07:15:00Z') / 1000 && ws[0].slug.endsWith('0715z') &&
  ws[0].status === 'OPEN' && ws[0].open === 47469.66 && ws[1].end - ws[1].w === 900 && ws[1].tick === 0.01, ws);
const book = { marketData: { state: 'MARKET_STATE_OPEN', transactTime: '2026-12-08T07:26:55.107572967Z',
  bids: [{ px: { value: '0.0600' }, qty: '2292.03' }, { px: { value: '0.0700' }, qty: '185.46' }, { px: { value: '0.0100' }, qty: '0' }],
  offers: [{ px: { value: '0.0900' }, qty: '594.4' }, { px: { value: '0.0800' }, qty: '324.09' }, ...Array.from({ length: 8 }, (_, i) => ({ px: { value: String(0.1 + i / 100) }, qty: '10' }))],
  stats: { sharesTraded: '118645.10', lastTradePx: { value: '0.0600' }, lastTradeQty: '174.54' } } };
const bk = parseBook(book);
check('book: best bid first (highest), best ask first (lowest), empty levels dropped, top 5', bk.b[0][0] === 0.07 && bk.b[0][1] === 185.46 && bk.b.length === 2 &&
  bk.a[0][0] === 0.08 && bk.a.length === 5 && bk.st === 'OPEN' && bk.ts === Date.parse('2026-12-08T07:26:55.107Z') && bk.v === 118645.1 && bk.lp === 0.06, bk);
check('no book before trading opens → null', parseBook({}) === null && parseBook({ code: 5 }) === null);
check('book key ignores the exchange clock', bookKey(bk) === bookKey({ ...bk, ts: 1 }) && bookKey(bk) !== bookKey({ ...bk, a: bk.a.slice(1) }));
check('settlement 1 = Up, 0 = Down, not found = null', parseSettlement({ settlement: 1 }) === true && parseSettlement({ settlement: 0 }) === false &&
  parseSettlement({ code: 5, message: 'Settlement not found' }) === null && parseSettlement(null) === null);
const hist = { series: [{ asset: { symbol: 'btc' }, candles: [
  { timestamp: '100', close: '10', tickCount: 60 }, { timestamp: '101', close: '11', tickCount: 60 }, { timestamp: '102', close: '11', tickCount: 0 }, { timestamp: '103', close: '12', tickCount: 60 }] }] };
check('BRTI: a second is complete once a later one exists; gap-filled seconds skipped; only after the last written',
  JSON.stringify(completeBrtiSeconds(hist, 0)) === '[[100,10],[101,11]]' && JSON.stringify(completeBrtiSeconds(hist, 100)) === '[[101,11]]', completeBrtiSeconds(hist, 0));
check('latency stats', JSON.stringify(latencyStats([120, 40, 60, 80, 2000])) === JSON.stringify({ n: 5, p50: 80, p95: 2000, max: 2000 }) && latencyStats([]).n === 0);

// ---------- 3. day-file reader (plain + gzipped, a cut-off last line) ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'btc15-files-'));
  writeFileSync(join(dir, '2026-12-06.jsonl.gz'), gzipSync('{"k":"bn","s":1}\n{"k":"bn","s":2}\n'));
  writeFileSync(join(dir, '2026-12-07.jsonl'), '{"k":"bn","s":3}\n{"k":"bn","s"');
  writeFileSync(join(dir, 'status.json'), '{}');
  const got = []; readLiveRecords((r) => got.push(r.s), dir);
  check('day files: gzipped and plain, oldest first, cut-off line skipped, other files ignored', got.join() === '1,2,3' && liveDayFiles(dir).length === 2, got);
  rmSync(dir, { recursive: true, force: true });
}

if (!OFFLINE) {
  // ---------- 2. live gateway, a finished window (read-only) ----------
  const now = Math.floor(Date.now() / 1000), w = Math.floor(now / 900) * 900 - 1800; // the window that ended 15–30 min ago
  const live = parseWindows(await getJson(eventsUrl(w, w)));
  const win = live.find((x) => x.w === w);
  check('live: the series lists the window that started 30 min ago, with its open and close', !!win && win.open > 0 && win.close > 0, live);
  if (win) {
    const up = parseSettlement(await getJson(settlementUrl(win.slug)));
    check('live: its settlement is Up or Down, and agrees with close ≥ open', up === (win.close >= win.open), { up, open: win.open, close: win.close });
    const secs = new Map(completeBrtiSeconds(await getJson(brtiUrl(w - 30)), 0));
    check('live: BRTI at T−1 is the published open, at T+899 the published close', Math.abs(secs.get(w - 1) - win.open) < 0.006 && Math.abs(secs.get(w + 899) - win.close) < 0.006,
      { atOpen: secs.get(w - 1), open: win.open, atClose: secs.get(w + 899), close: win.close });
  }

  // ---------- 4. the real recorder, ~90 s, throwaway folder ----------
  const dir = mkdtempSync(join(tmpdir(), 'btc15-rec-'));
  const old = '{"k":"bn","s":1}\n'.repeat(1000);
  writeFileSync(join(dir, '2026-01-01.jsonl'), old);
  const script = join(fileURLToPath(new URL('.', import.meta.url)), 'record_live.mjs');
  const child = spawn(process.execPath, [script], { env: { ...process.env, LIVE_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  await new Promise((r) => setTimeout(r, 90000));
  child.kill();
  const kinds = {}; readLiveRecords((r) => { kinds[r.k] = (kinds[r.k] || 0) + 1; }, dir);
  check('recorder: Binance seconds (bn)', kinds.bn >= 60, kinds);
  check('recorder: BRTI seconds, the last hour filled in (bri)', kinds.bri >= 3000, kinds);
  check('recorder: the US window and its book (uwin, ub)', kinds.uwin >= 1 && kinds.ub >= 1, kinds);
  const ub = []; readLiveRecords((r) => { if (r.k === 'ub') ub.push(r); }, dir);
  check('recorder: each US book snapshot says how old it is (the gateway caches it up to 30 s)', ub.length > 0 && ub.every((r) => Number.isFinite(r.age) && r.age >= 0 && r.age <= 60 && r.snap <= r.t), ub.slice(0, 2));
  check('recorder: the global window and its book (win, pb)', kinds.win >= 1 && kinds.pb >= 1, kinds);
  const st = existsSync(join(dir, 'status.json')) ? JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')) : null;
  check('recorder: status.json with today\'s counts', !!st && st.today.binance.seconds > 0 && st.today.us.windows >= 1 && Array.isArray(st.warnings), st);
  check('recorder: polls slowly enough that the gateway never says "too many requests"', !!st && st.today.us.rateLimited === 0, st && st.today.us);
  check('recorder: an old day file is gzipped and reads back the same', !existsSync(join(dir, '2026-01-01.jsonl')) && existsSync(join(dir, '2026-01-01.jsonl.gz')) &&
    kinds.bn >= 1000, out.split('\n').filter((l) => /compressed|gzip/.test(l)));
  check('recorder: no unexpected errors', !/unexpected error|failed:/.test(out), out.split('\n').filter((l) => /error|failed/i.test(l)).slice(0, 5));
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 5. the outside watchdog's decisions (keepalive.mjs) ----------
// Dec 31, 2026: the recorder's own watchdog logged "exiting so launchd restarts", then process.exit(1) hung and
// it stayed alive with every timer stopped, recording nothing. launchd saw a live pid; the keepalive saw a status
// file that was still being rewritten and logged a warning rather than restarting anything. These drive the real
// script as its launchd job does, over the five states it has to tell apart. Case B fails on any build whose
// keepalive only looks at how old the status file is.
{
  const realHome = process.env.HOME;
  const realLogPath = join(realHome, 'Library', 'Logs', 'btc-15m', 'keepalive.log');
  const realLogBefore = existsSync(realLogPath) ? statSync(realLogPath).mtimeMs : 0;
  const ka = mkdtempSync(join(tmpdir(), 'btc15m-keepalive-'));
  const dir = join(ka, 'data', 'live');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(ka, 'src'), { recursive: true });
  mkdirSync(join(ka, 'Library', 'Logs', 'btc-15m'), { recursive: true });
  writeFileSync(join(ka, 'src', 'keepalive.mjs'), readFileSync(join(HERE, 'keepalive.mjs')));

  const decide = (updatedAgoSec, bn, bri) => {
    writeFileSync(join(dir, 'status.json'), JSON.stringify({
      updated: new Date(Date.now() - updatedAgoSec * 1000).toISOString(),
      secondsSinceLast: { bn, bri }, warnings: [] }));
    rmSync(join(dir, 'keepalive.json'), { force: true });
    const r = spawnSync(process.execPath, [join(ka, 'src', 'keepalive.mjs'), '--dry-run'],
      { encoding: 'utf8', env: { ...process.env, HOME: ka }, timeout: 30000 });
    return (r.stdout || '') + (r.stderr || '');
  };

  const wouldRestart = (out) => /restarting com\.btc15m\.recorder/.test(out);
  const healthy = decide(30, 0, 2);
  check('keepalive: a recorder that is writing and receiving is left alone', !wouldRestart(healthy) && healthy.trim() === '', healthy);
  const wedged = decide(30, 1200, 1210);
  check('keepalive: writing its status file but both feeds silent 20 min counts as stopped', wouldRestart(wedged) && /recording nothing/.test(wedged), wedged);
  const oneFeed = decide(30, 1200, 2);
  check('keepalive: one dead feed while the other records is not a restart (the recorder caps those itself)', !wouldRestart(oneFeed), oneFeed);
  const early = decide(30, 540, 550);
  check('keepalive: feeds silent under the deadline are left to the recorder\'s own watchdog', !wouldRestart(early), early);
  const stale = decide(1200, 0, 2);
  check('keepalive: a stale status file still counts as stopped', wouldRestart(stale), stale);
  const realLog = join(realHome, 'Library', 'Logs', 'btc-15m', 'keepalive.log');
  check('keepalive: the test wrote to its own log, not the real one',
    !existsSync(realLog) || statSync(realLog).mtimeMs === realLogBefore, { realLog, realLogBefore });
  rmSync(ka, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed.length} failed${failed.length ? ': ' + failed.join('; ') : ''}`);
process.exit(failed.length ? 1 : 0);
