// Reads the live recorder's day files (data/live/YYYY-MM-DD.jsonl, and .jsonl.gz once a day is finished), oldest
// first, calling onRecord(record) for every line. Used by replay_live.mjs and check_recording.mjs.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ROOT } from './data.mjs';

export const LIVE_DIR = process.env.LIVE_DIR || join(ROOT, 'data', 'live');

export function liveDayFiles(dir = LIVE_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(f)).sort();
}

export function readLiveRecords(onRecord, dir = LIVE_DIR) {
  for (const f of liveDayFiles(dir)) {
    const buf = readFileSync(join(dir, f));
    const text = f.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; } // a line cut short when the recorder was stopped mid-write
      onRecord(r);
    }
  }
}
