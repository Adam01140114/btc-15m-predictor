// An outside check that the recorder is actually recording.
//
// Why this exists, when record_live.mjs already has a watchdog: that one lives *inside* the recorder, so it can
// only help while the recorder is running. Twice now that has not been enough.
//
//   Dec 9–16, 2026 (153.8 h lost): every feed went silent without closing and the process kept running. The
//     in-process watchdog was written for exactly this, and it works.
//   Dec 29–30, 2026 (32.1 h lost): the in-process watchdog did its job - it saw the silence and exited so launchd
//     would start a fresh process - and then nothing started one. The recorder stayed dead from 08:38 UTC on the
//     29th until the Mac was rebooted 31 hours later. Nothing noticed, because the only thing watching the
//     recorder was the recorder.
//
// So this runs as its own launchd job on a timer, outside the recorder entirely. It reads the status file the
// recorder rewrites every minute; if that file has gone stale, the recorder is not writing - dead, wedged, or
// never restarted - and this kickstarts the job and says so.
//
//   node src/keepalive.mjs            check, and restart the recorder if it is not writing
//   node src/keepalive.mjs --dry-run  say what it would do, change nothing
//
// STALE_MIN (default 12) is the minutes of no status update that count as stopped. It sits well clear of the
// in-process watchdog, which acts at 5 minutes of feed silence and takes ~30 s to come back, so this never
// interrupts a recovery already under way.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'data', 'live');
const STATUS = join(DIR, 'status.json');
const STATE = join(DIR, 'keepalive.json');
const LOG = join(process.env.HOME, 'Library', 'Logs', 'btc-15m', 'keepalive.log');
const LABEL = process.env.KEEPALIVE_LABEL || 'com.btc15m.recorder';
const STALE_MS = Math.max(6, Number(process.env.STALE_MIN) || 12) * 60e3;
// A fresh status file only proves the recorder's timers are running, not that anything is being recorded. If
// both price feeds have been silent this long while the file stays punctual, the in-process watchdog has had
// its 5 minutes and failed, so this restarts the job anyway. Well clear of that watchdog's own deadline.
const DEAD_MS = Math.max(8, Number(process.env.DEAD_MIN) || 15) * 60e3;
const DRY = process.argv.includes('--dry-run');

function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}`;
  console.log(line);
  try { mkdirSync(dirname(LOG), { recursive: true }); appendFileSync(LOG, line + '\n'); } catch { /* best effort */ }
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const writeState = (s) => { try { writeFileSync(STATE, JSON.stringify(s)); } catch { /* best effort */ } };
function notify(msg) {
  if (process.platform !== 'darwin' || DRY) return;
  execFile('osascript', ['-e', `display notification "${msg.replace(/["\\]/g, '')}" with title "BTC 15-min recorder"`], () => {});
}

/** The launchd job's pid, 0 when loaded but not running, or null when it is not loaded at all. */
async function jobPid() {
  try {
    const { stdout } = await run('launchctl', ['list']);
    const line = stdout.split('\n').find((l) => l.endsWith(`\t${LABEL}`) || l.split('\t')[2] === LABEL);
    if (!line) return null;
    const pid = Number(line.split('\t')[0]);
    return Number.isFinite(pid) ? pid : 0;
  } catch {
    return null;
  }
}

async function main() {
  const status = readJson(STATUS);
  const state = readJson(STATE) || {};
  const now = Date.now();
  const updated = status?.updated ? Date.parse(status.updated) : NaN;
  const staleFor = Number.isFinite(updated) ? now - updated : null;
  const pid = await jobPid();

  // Writing within the window: nothing to do, bar any warning the recorder is raising about itself. Say something
  // only if this had been complaining or the recorder is, so a healthy recorder leaves no log at all.
  // Both feeds silent for DEAD_MS while the status file stays fresh: writing, but recording nothing.
  const silence = status?.secondsSinceLast || {};
  const bnDead = Number(silence.bn) * 1000, briDead = Number(silence.bri) * 1000;
  const feedsDead = Number.isFinite(bnDead) && Number.isFinite(briDead)
    && Math.min(bnDead, briDead) >= DEAD_MS ? Math.min(bnDead, briDead) : null;

  if (staleFor !== null && staleFor < STALE_MS && feedsDead === null) {
    const next = { ...state };
    if (state.downSince) {
      const mins = ((now - state.downSince) / 60e3).toFixed(0);
      log(`recorder is writing again after ${mins} min (${state.restarts || 0} restart${state.restarts === 1 ? '' : 's'} from here)`);
      notify(`Recorder is recording again after ${mins} min.`);
      for (const k of ['downSince', 'restarts', 'lastRestartAt', 'notifiedAt']) delete next[k];
    }
    // A recorder that writes its status file punctually can still be recording badly. On Dec 30, 2026 it lost
    // 13.6% of an hour's seconds to this Mac being too busy to let it read its socket, and every check here
    // passed, because the file was never stale. The recorder now says so in status.json; this is the only thing
    // that reads that file on a timer, so this is where saying it out loud has to happen.
    const warnings = Array.isArray(status?.warnings) ? status.warnings : [];
    const warnKey = warnings.join('; ');
    if (warnings.length) {
      if (warnKey !== state.warnKey || now - (state.warnLoggedAt || 0) > 3600e3) {
        log(`recorder is writing, but reports: ${warnKey}`);
        next.warnKey = warnKey; next.warnLoggedAt = now;
      }
      if (now - (state.warnedAt || 0) > 6 * 3600e3) { notify(`Recorder warning: ${warnings[0]}`); next.warnedAt = now; }
    } else if (state.warnKey) {
      log('recorder warnings have cleared');
      for (const k of ['warnKey', 'warnLoggedAt', 'warnedAt']) delete next[k];
    }
    if (JSON.stringify(next) !== JSON.stringify(state)) writeState(next);
    return;
  }

  const why = feedsDead !== null
    ? `status file is current, but both price feeds have been silent ${(feedsDead / 60e3).toFixed(1)} min (over ${DEAD_MS / 60e3}) - writing, but recording nothing`
    : staleFor === null
      ? `no status file at ${STATUS}`
      : `status file ${(staleFor / 60e3).toFixed(1)} min old (over ${STALE_MS / 60e3})`;

  // Not loaded at all means somebody unloaded it, and kickstart cannot help. That needs a person.
  if (pid === null) {
    log(`PROBLEM: ${why}, and ${LABEL} is not loaded in launchd. Load it: launchctl load ~/Library/LaunchAgents/${LABEL}.plist`);
    if (now - (state.notifiedAt || 0) > 6 * 3600e3) {
      notify(`The recorder is not running and its launchd job is not loaded. It needs loading by hand.`);
      state.notifiedAt = now;
    }
    writeState({ ...state, downSince: state.downSince || now });
    return;
  }

  const downSince = state.downSince
    || (feedsDead !== null ? now - feedsDead : Number.isFinite(updated) ? updated : now);
  log(`${why}; recorder ${pid ? `running as pid ${pid}` : 'not running'} - restarting ${LABEL}`);

  if (DRY) { log('--dry-run: not restarting'); return; }

  try {
    // kickstart -k stops it first where it is running, so a wedged process is replaced rather than left behind.
    await run('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${LABEL}`]);
    const restarts = (state.restarts || 0) + 1;
    log(`restarted ${LABEL} (restart ${restarts} this outage)`);
    if (now - (state.notifiedAt || 0) > 6 * 3600e3) {
      notify(`The recorder had stopped writing for ${staleFor === null ? 'a while' : (staleFor / 60e3).toFixed(0) + ' min'}; restarted it.`);
      state.notifiedAt = now;
    }
    writeState({ ...state, downSince, restarts, lastRestartAt: now });
  } catch (e) {
    log(`PROBLEM: could not restart ${LABEL}: ${e.message}`);
    if (now - (state.notifiedAt || 0) > 6 * 3600e3) {
      notify('The recorder has stopped and could not be restarted automatically.');
      state.notifiedAt = now;
    }
    writeState({ ...state, downSince });
  }
}

main().catch((e) => { log(`keepalive failed: ${e.stack || e.message}`); process.exit(1); });
