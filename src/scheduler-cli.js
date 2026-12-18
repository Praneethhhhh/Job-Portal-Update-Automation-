import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { holdBatch } from './batch.js';
import { lazyBrowserAdapter } from './browser.js';
import { awaitScheduledTick, runScheduledTick, acquireRunnerLock } from './scheduler.js';
import { taskAllowsLocalWrites, windowsTaskStatus } from './operation.js';
import { workerStatusWriter } from './worker-status.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = path.join(root, '.local');
const reportTick = workerStatusWriter(directory);
let stopping = false, timer, wake;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopping = true; clearTimeout(timer); wake?.(); });
let release;
try {
  if (process.argv.slice(2).some(flag => flag !== '--managed')) throw new Error();
  release = await acquireRunnerLock(directory);
  const managed = process.argv.includes('--managed');
  let available = true;
  let nextTaskCheck = 0;
  while (!stopping) {
    if (Date.now() >= nextTaskCheck) {
      const scheduler = await windowsTaskStatus(root);
      nextTaskCheck = Date.now() + 60000;
      // Disabling/removing a task lets an in-progress reserved cycle finish,
      // then the worker exits rather than performing another attempt.
      if (scheduler.state === 'different-installation') {
        console.error('The Windows scheduler belongs to a different installation. Start the worker from that folder.');
        process.exitCode = 1;
        break;
      }
      if (managed && ['paused', 'not-installed'].includes(scheduler.state)) break;
      available = managed ? scheduler.state === 'enabled' : taskAllowsLocalWrites(scheduler) && scheduler.state !== 'paused';
    }
    let pollDelay = 15000;
    try {
      const tick = available ? runScheduledTick({ root, directory,
        canRun: async () => {
          if (stopping) return false;
          const current = await windowsTaskStatus(root);
          return managed ? current.state === 'enabled' : taskAllowsLocalWrites(current) && current.state !== 'paused';
        },
        createAdapter: (config, account) => lazyBrowserAdapter(directory, config, { account })
      }) : Promise.resolve({ outcome: 'skipped', reason: 'task-unavailable' });
      const result = await awaitScheduledTick(tick, async () => {
        stopping = true;
        await holdBatch(directory, 'browser-close-unconfirmed');
      });
      // The hold is durable. The next Windows launch will preserve the
      // reservation and journal until browser exit is confirmed.
      if (result === null) process.exit(1);
      await reportTick(result).catch(() => {});
      if (['batch-waiting', 'migration-cooldown', 'maintenance-wait'].includes(result.reason)) {
        const untilEligible = Date.parse(result.nextEligibleAt) - Date.now();
        if (untilEligible > 0) pollDelay = Math.min(60000, untilEligible);
      }
      if (['shared-hold', 'account-attention', 'validation-required'].includes(result.reason)) pollDelay = 60000;
      if (result.outcome !== 'skipped') console.log(JSON.stringify(result));
      if (result.reason === 'browser-close-unconfirmed') break;
    } catch (error) {
      if (error?.code === 'browser-close-unconfirmed') {
        // A close failure can also escape a single-account tick. Keep the
        // runner alive until its hold is durable, then let Windows restart it.
        for (;;) {
          try { await holdBatch(directory, 'browser-close-unconfirmed'); break; }
          catch { await pause(30000); }
        }
        break;
      }
      await reportTick({ outcome: 'skipped', reason: 'tick-failed' }).catch(() => {});
      console.error(JSON.stringify({ outcome: 'failed', reason: 'Scheduler tick could not complete; inspect local setup.' }));
    }
    // Short wall-clock polling naturally resumes with one eligibility check;
    // no list of missed hours or in-memory attempt count is replayed.
    if (!stopping) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, pollDelay); });
  }
} catch (error) {
  if (error.code !== 'EEXIST') { console.error('Scheduler could not start; check setup and the runner lock.'); process.exitCode = 1; }
} finally { await release?.(); }
