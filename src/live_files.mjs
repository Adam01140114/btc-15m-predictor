// Reads the live recorder's day files (data/live/YYYY-MM-DD.jsonl, and .jsonl.gz once a day is finished), oldest
// first, calling onRecord(record) for every line. Used by replay_live.mjs and check_recording.mjs.
//
// Known-bad stretches of recording live in excluded-periods.json at the repo root. They are applied here, in the
// one place every reader goes through, so no script has to remember them: by default readLiveRecords skips every
// record anchored inside an excluded period, and check_recording.mjs takes the excluded time off the recorded
// total instead of counting it as missing seconds.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ROOT } from './data.mjs';

export const LIVE_DIR = process.env.LIVE_DIR || join(ROOT, 'data', 'live');

// [{ from, to, why }] with from/to in unix seconds, from inclusive, to exclusive. Empty when the file is absent.
export const EXCLUDED = (() => {
  const file = join(ROOT, 'excluded-periods.json');
  if (!existsSync(file)) return [];
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`excluded-periods.json does not parse, so the recording cannot be judged: ${e.message}`); }
  return (parsed.periods || []).map((p, i) => {
    const from = Date.parse(p.from) / 1000, to = Date.parse(p.to) / 1000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      throw new Error(`excluded-periods.json period ${i + 1} has a bad from/to (${p.from} -> ${p.to})`);
    }
    if (!p.why) throw new Error(`excluded-periods.json period ${i + 1} has no "why"; every exclusion has to say why`);
    return { from, to, why: p.why };
  }).sort((a, b) => a.from - b.from);
})();

// The unix second a record belongs to: the second itself for a price tick, the window's open for everything about
// a window. Records with neither (the 'day' summary) are never excluded.
export function recordSecond(r) {
  if (typeof r.s === 'number') return r.s;
  if (typeof r.w === 'number') return r.w;
  return null;
}

export const isExcluded = (sec) => sec != null && EXCLUDED.some((p) => sec >= p.from && sec < p.to);

// How many of the seconds in [a, b] (both inclusive) fall inside an excluded period.
export function excludedWithin(a, b) {
  let n = 0;
  for (const p of EXCLUDED) {
    const lo = Math.max(a, p.from), hi = Math.min(b + 1, p.to); // p.to is exclusive
    if (hi > lo) n += hi - lo;
  }
  return n;
}

export function liveDayFiles(dir = LIVE_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(f)).sort();
}

// includeExcluded: true reads the known-bad stretches too, for looking at what went wrong in them.
export function readLiveRecords(onRecord, dir = LIVE_DIR, { includeExcluded = false } = {}) {
  for (const f of liveDayFiles(dir)) {
    const buf = readFileSync(join(dir, f));
    const text = f.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; } // a line cut short when the recorder was stopped mid-write
      if (!includeExcluded && isExcluded(recordSecond(r))) continue;
      onRecord(r);
    }
  }
}
