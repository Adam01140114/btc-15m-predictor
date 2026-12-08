// Downloads Binance USD-M futures "metrics" for BTCUSDT (5-minute open interest and long/short ratios,
// daily archives since Dec 2021) and stores them as binary columns in data/btcusdt_metrics/.
// Usage: node src/download_metrics.mjs
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { ROOT } from './data.mjs';

const CACHE = join(ROOT, 'data', 'binance_zip', 'metrics');
const OUT = join(ROOT, 'data', 'btcusdt_metrics');
mkdirSync(CACHE, { recursive: true });
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function unzipFirst(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const cd = buf.readUInt32LE(eocd + 16);
  const method = buf.readUInt16LE(cd + 10), csize = buf.readUInt32LE(cd + 20), local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + csize);
  return method === 0 ? data : inflateRawSync(data);
}
async function fetchDay(day) {
  const file = `BTCUSDT-metrics-${day}.zip`, path = join(CACHE, file);
  if (existsSync(path)) return readFileSync(path);
  for (let i = 1; i <= 4; i++) {
    const res = await fetch(`https://data.binance.vision/data/futures/um/daily/metrics/BTCUSDT/${file}`).catch(() => null);
    if (res?.status === 404) return null;
    if (res?.ok) { const buf = Buffer.from(await res.arrayBuffer()); writeFileSync(path, buf); return buf; }
    await sleep(1000 * i);
  }
  return null;
}

const days = [];
for (let d = new Date('2021-12-01T00:00:00Z'); d < new Date(Date.now() - 86400000); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
const rows = new Map();
for (let i = 0; i < days.length; i += 12) {
  const bufs = await Promise.all(days.slice(i, i + 12).map(fetchDay));
  for (const buf of bufs) {
    if (!buf) continue;
    for (const line of unzipFirst(buf).toString('utf8').split('\n')) {
      const f = line.split(',');
      if (!f[0] || f[0].startsWith('create_time')) continue;
      const minute = Math.floor(Date.parse(f[0].replace(' ', 'T') + 'Z') / 60000);
      // sum_open_interest, sum_open_interest_value, top-trader long/short (accounts), top-trader (positions), all accounts, taker buy/sell volume ratio
      rows.set(minute, [+f[2], +f[3], +f[4], +f[5], +f[6], +f[7]]);
    }
  }
  process.stdout.write(`\r${Math.min(i + 12, days.length)}/${days.length} days`);
}
const keys = [...rows.keys()].sort((a, b) => a - b);
const names = ['oi', 'oiValue', 'topAccLS', 'topPosLS', 'accLS', 'takerLS'];
const cols = Object.fromEntries(names.map((n) => [n, new Float64Array(keys.length)]));
const minute = new Float64Array(keys);
keys.forEach((k, i) => names.forEach((n, j) => { cols[n][i] = rows.get(k)[j]; }));
writeFileSync(join(OUT, 'minute.bin'), Buffer.from(minute.buffer));
for (const n of names) writeFileSync(join(OUT, `${n}.bin`), Buffer.from(cols[n].buffer));
writeFileSync(join(OUT, 'meta.json'), JSON.stringify({ rows: keys.length, first: new Date(keys[0] * 60000).toISOString(), last: new Date(keys.at(-1) * 60000).toISOString(), names }, null, 2));
console.log(`\n${keys.length} rows, ${new Date(keys[0] * 60000).toISOString()} → ${new Date(keys.at(-1) * 60000).toISOString()}`);
