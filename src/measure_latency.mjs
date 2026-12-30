// Question 3 of Phase 2: how late does this Mac see the world, and how often does it see nothing at all?
//
// Binance delay cannot be measured from the recording: the per-second bars keep no exchange timestamp, and the
// aggTrade stream is the only one of the two that carries an event time at all (btcusdt@bookTicker on this
// endpoint sends only u, s, b, B, a, A). So this opens its own connection and compares the exchange's event time
// with the moment the message arrived.
//
// It doubles as the check that told Dec 30's fault apart from a bad feed: a silent second here, while the
// recorder is also running, means the feed really went quiet; a silent second in the recorder but not here means
// the recorder was not being scheduled to read its socket (NEXT_STEPS step 7).
//
//   node src/measure_latency.mjs [seconds=180]
//
// A negative p50 only means this Mac's clock is behind Binance's by that much; the spread is what matters.
const RUN = Number(process.argv[2] || 180);
const URL = 'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker';

const perSec = new Map(); const lag = []; let messages = 0;
const ws = new WebSocket(URL);
ws.onopen = () => console.log(`connected; listening for ${RUN} s`);
ws.onmessage = (m) => {
  const now = Date.now();
  perSec.set(Math.floor(now / 1000), (perSec.get(Math.floor(now / 1000)) || 0) + 1);
  messages++;
  try { const { data } = JSON.parse(m.data); if (data && data.E) lag.push(now - data.E); } catch { /* not JSON */ }
};
ws.onerror = () => {};
await new Promise((r) => setTimeout(r, RUN * 1000));
try { ws.close(); } catch { /* already gone */ }

if (!messages) { console.log('No messages arrived at all - check the network.'); process.exit(1); }
const secs = [...perSec.keys()].sort((a, b) => a - b);
const from = secs[0] + 2, to = secs.at(-1) - 2; // ignore the ragged first and last seconds
let silent = 0, total = 0;
for (let s = from; s <= to; s++) { total++; if (!perSec.get(s)) silent++; }
lag.sort((a, b) => a - b);
const at = (p) => lag[Math.min(lag.length - 1, Math.floor(p * lag.length))];
const counts = [...perSec.values()].sort((a, b) => a - b);

console.log(`\n${new Date(from * 1000).toISOString()} to ${new Date(to * 1000).toISOString()}`);
console.log(`messages: ${messages}; per second median ${counts[Math.floor(counts.length / 2)]}, low ${counts[0]}`);
console.log(`seconds with no message at all: ${silent} of ${total} (${(100 * silent / total).toFixed(2)}%)`);
console.log(`\naggTrade event time to arrival, ${lag.length} samples:`);
console.log(`  p50 ${at(0.5)} ms   p90 ${at(0.9)} ms   p95 ${at(0.95)} ms   p99 ${at(0.99)} ms   max ${lag.at(-1)} ms`);
console.log(`\nPlan on the p95, not the median: ${at(0.95)} ms of feed delay before any order round-trip.`);
if (silent) console.log(`\nNote: ${silent} silent second(s) here means the feed itself went quiet, not the recorder.`);
