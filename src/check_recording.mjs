// How the live recording is going, against Phase 1's "done when" in NEXT_STEPS.md (at least 10 days recorded in
// total, outages excluded; at least 1,000 settled windows on each venue; under 1% missing seconds while recording). Also measures how often a
// Binance-based result matches each venue's official result (the global market matched 97% in the research), and
// checks that the recorded BRTI seconds reproduce the US market's published open and close.
//
// Stretches listed in excluded-periods.json are known-bad recording and count toward nothing: the time comes off
// the recorded total rather than counting as missing seconds, and no window inside one reaches any figure below.
// The day table still shows those days, marked, so a bad patch stays visible instead of quietly disappearing.
// Usage: node src/check_recording.mjs
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { LIVE_DIR, liveDayFiles, readLiveRecords, EXCLUDED, isExcluded, recordSecond, excludedWithin } from './live_files.mjs';

const files = liveDayFiles();
if (!files.length) { console.log(`Nothing recorded yet in ${LIVE_DIR}. Start src/record_live.mjs.`); process.exit(0); }

const days = new Map(); // UTC day → counts
const day = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
const D = (d) => { if (!days.has(d)) days.set(d, { bn: 0, bri: 0, pm: 0, pmOut: 0, us: 0, usOut: 0, ub: 0, first: Infinity, last: 0, excluded: false }); return days.get(d); };
const pmWin = new Set(), usWin = new Set(), seenPmOut = new Set(), seenUsOut = new Set(), seenBri = new Set(); // a window is counted once in the table, even if a restart wrote it again
const bn = new Map(), bri = new Map(), pmOut = new Map(), usOut = new Map(), usBook = new Map(), usRt = [];
let minSec = Infinity, maxSec = 0;
// Read the excluded stretches too, so the table can show them; `skip` keeps them out of everything that is judged.
readLiveRecords((r) => {
  const skip = isExcluded(recordSecond(r));
  if (r.k === 'bn') {
    const d = D(day(r.s)); d.bn++; d.first = Math.min(d.first, r.s); d.last = Math.max(d.last, r.s);
    if (skip) { d.excluded = true; return; }
    bn.set(r.s, r.c ?? r.bid); minSec = Math.min(minSec, r.s); maxSec = Math.max(maxSec, r.s);
  }
  else if (r.k === 'bri') { if (!seenBri.has(r.s)) { seenBri.add(r.s); const d = D(day(r.s)); d.bri++; if (skip) d.excluded = true; else bri.set(r.s, r.p); } }
  else if (r.k === 'win') { if (!pmWin.has(r.w)) { pmWin.add(r.w); D(day(r.w)).pm++; } }
  else if (r.k === 'out') { if (!seenPmOut.has(r.w)) { seenPmOut.add(r.w); D(day(r.w)).pmOut++; if (!skip) pmOut.set(r.w, r.up); } }
  else if (r.k === 'uwin') { if (!usWin.has(r.w)) { usWin.add(r.w); D(day(r.w)).us++; } }
  else if (r.k === 'uout') { if (!seenUsOut.has(r.w)) { seenUsOut.add(r.w); D(day(r.w)).usOut++; if (!skip) usOut.set(r.w, r); } }
  else if (r.k === 'ub') { D(day(r.w)).ub++; if (!skip) usBook.set(r.w, (usBook.get(r.w) || 0) + 1); }
  else if (r.k === 'urt' && r.p95 != null) { if (!skip) usRt.push(r.p95); }
}, LIVE_DIR, { includeExcluded: true });

console.log(`Recording in ${LIVE_DIR}: ${files.length} day file(s), ${files[0].slice(0, 10)} to ${files.at(-1).slice(0, 10)}\n`);
console.log('Day (UTC)   Binance s  missing  BRTI s  global windows/outcomes  US windows/outcomes  US book records');
for (const [d, c] of [...days].sort()) {
  const span = c.last >= c.first ? c.last - c.first + 1 : 0;
  const miss = span ? (100 * (1 - c.bn / span)).toFixed(2) + '%' : '-';
  console.log(`${d}  ${String(c.bn).padStart(9)}  ${miss.padStart(7)}  ${String(c.bri).padStart(6)}  ${String(c.pm).padStart(14)}/${String(c.pmOut).padEnd(8)}  ${String(c.us).padStart(10)}/${String(c.usOut).padEnd(8)}  ${String(c.ub).padStart(10)}${c.excluded ? '   EXCLUDED, counts toward nothing' : ''}`);
}

// Binance's own 60-second averages around each window, the way each venue settles: open = mean of the 60 seconds
// before the start, close = mean of the 60 seconds before the end; Up if close ≥ open.
const avg60 = (endSec) => { const xs = []; for (let s = endSec - 60; s < endSec; s++) if (bn.get(s)) xs.push(bn.get(s)); return xs.length >= 50 ? xs.reduce((a, b) => a + b) / xs.length : null; };
const agree = (outs, upOf) => {
  let n = 0, same = 0;
  for (const [w, o] of outs) { const a = avg60(w), b = avg60(w + 900); if (a == null || b == null) continue; n++; if ((b >= a) === upOf(o)) same++; }
  return n ? `${same} of ${n} (${(100 * same / n).toFixed(1)}%)` : 'not enough Binance seconds yet';
};
// BRTI: the recorded series at T−1 and T+899 should be exactly the published open and close.
let briN = 0, briOk = 0, briDir = 0;
for (const [w, o] of usOut) {
  const a = bri.get(w - 1), b = bri.get(w + 899);
  if (a == null || b == null) continue;
  briN++;
  if (o.open != null && o.close != null && Math.abs(a - o.open) < 0.006 && Math.abs(b - o.close) < 0.006) briOk++;
  if ((b >= a) === o.up) briDir++;
}
// Recorded time = the stretches with Binance data, where a gap over 10 minutes counts as an outage (not as missing
// seconds), so one long outage (Dec 9–16, 2026) doesn't make the missing-seconds check impossible to pass. A gap
// that is only there because the stretch was excluded is neither: the recorder was running, the data is just not
// being counted, so it is reported apart from the outages.
const OUTAGE_SEC = 600;
const secs = [...bn.keys()].sort((a, b) => a - b);
const outages = [], gapsExcluded = [];
let recorded = 0, longest = 0, stretchStart = secs[0];
for (let i = 1; i <= secs.length; i++) {
  if (i === secs.length || secs[i] - secs[i - 1] > OUTAGE_SEC) {
    recorded += secs[i - 1] - stretchStart + 1;
    longest = Math.max(longest, secs[i - 1] - stretchStart + 1);
    if (i < secs.length) {
      const a = secs[i - 1] + 1, b = secs[i] - 1;
      (excludedWithin(a, b) > (b - a + 1) / 2 ? gapsExcluded : outages).push([a, b]);
      stretchStart = secs[i];
    }
  }
}
const missing = recorded ? 100 * (1 - bn.size / recorded) : 100;
const settledGlobal = pmOut.size, settledUs = usOut.size, spanDays = recorded / 86400;
const fmt = (sec) => new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ');
const excludedDays = EXCLUDED.reduce((t, p) => t + (p.to - p.from), 0) / 86400;
console.log(`
Binance result vs official result: global ${agree(pmOut, (up) => up)}; US ${agree(usOut, (o) => o.up)}
BRTI seconds reproduce the US open and close exactly: ${briN ? `${briOk} of ${briN}` : 'no settled US window with both seconds yet'}${briN ? `; direction ${briDir} of ${briN}` : ''}
US book: ${usBook.size} windows with book records${usRt.length ? `; request round-trip p95 per window, median ${usRt.sort((a, b) => a - b)[Math.floor(usRt.length / 2)]} ms` : ''}

Outages (no Binance data for over ${OUTAGE_SEC / 60} min): ${outages.length ? outages.map(([a, b]) => `${fmt(a)} → ${fmt(b)} UTC (${((b - a + 1) / 3600).toFixed(1)} h)`).join('; ') : 'none'}
Excluded as known bad (excluded-periods.json): ${EXCLUDED.length ? EXCLUDED.map((p) => `${fmt(p.from)} → ${fmt(p.to - 1)} UTC (${((p.to - p.from) / 3600).toFixed(1)} h)`).join('; ') : 'none'}${EXCLUDED.map((p) => `\n  - ${p.why}`).join('')}

Phase 1 "done when" (NEXT_STEPS.md), counting recorded time only${EXCLUDED.length ? `, with ${excludedDays.toFixed(1)} excluded day(s) left out` : ''}:
  10+ days recorded (in total):  ${spanDays.toFixed(1)} days ${spanDays >= 10 ? '✓' : ''} (longest unbroken stretch ${(longest / 86400).toFixed(1)} days${gapsExcluded.length ? ', which an excluded stretch splits in two' : ''})
  1,000+ settled global windows: ${settledGlobal} ${settledGlobal >= 1000 ? '✓' : ''}
  1,000+ settled US windows:     ${settledUs} ${settledUs >= 1000 ? '✓' : ''}
  under 1% missing seconds:      ${missing.toFixed(2)}% ${missing < 1 ? '✓' : ''} (within recorded time)`);

const statusFile = join(LIVE_DIR, 'status.json');
if (existsSync(statusFile)) {
  const st = JSON.parse(readFileSync(statusFile, 'utf8'));
  const age = Math.round((Date.now() - Date.parse(st.updated)) / 1000);
  console.log(`\nRecorder status (${age < 180 ? 'updated ' + age + ' s ago' : `NOT updated for ${Math.round(age / 60)} min: is the recorder running?`}): ` +
    (st.warnings.length ? 'WARNINGS: ' + st.warnings.join('; ') : 'no warnings'));
  const wdFile = join(LIVE_DIR, 'watchdog.json');
  if (existsSync(wdFile)) {
    try {
      const wd = JSON.parse(readFileSync(wdFile, 'utf8'));
      if (wd.silentSince) console.log(`Watchdog: no data since ${new Date(wd.silentSince).toISOString().slice(0, 16)} UTC; ${wd.restarts} automatic restart(s) so far.`);
    } catch { /* ignore */ }
  }
}
