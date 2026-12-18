import fs from 'node:fs/promises';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { acquireLock, readJson, validate, validScheduleTarget } from './core.js';
import { runCycle } from './cycle.js';
import { configurationId, readVerification } from './verification.js';
import { automationReadiness, dedicatedBrowsersClosed } from './operation.js';
import { recoverAutomaticHold } from './batch.js';
import { canRecheckNextWindow, isRecoverableFailure } from './errors.js';
import { validateBudget } from './budget.js';
import { runBatchTick } from './batch-worker.js';

export async function awaitScheduledTick(tick, persistHold, timeoutMs = 12 * 60000, holdRetryMs = 30000) {
  const deadline = new AbortController();
  try {
    const result = await Promise.race([tick, wait(timeoutMs, null, { signal: deadline.signal })]);
    if (result !== null) return result;
    const settled = tick.then(() => true, () => true);
    for (;;) {
      try { await persistHold(); return null; }
      catch (error) {
        // Retain ownership while storage is unavailable. Retry persisting the
        // hold if a hung browser has still not returned when storage recovers.
        const retry = new AbortController();
        try {
          if (await Promise.race([settled, wait(holdRetryMs, false, { signal: retry.signal })])) throw error;
        } finally { retry.abort(); }
      }
    }
  } finally {
    deadline.abort();
  }
}

export async function runScheduledTick({ root, directory, createAdapter, now = Date.now(), canRun = async () => true,
  intervalMs, browsersClosed = dedicatedBrowsersClosed }) {
  const configFile = path.join(root, 'config.local.json');
  const config = await readJson(configFile, {});
  const shared = await recoverAutomaticHold(directory, now, browsersClosed);
  if (config.enabled !== true) return { outcome: 'skipped', reason: 'workflow-off' };
  const target = config.scheduleTargetMinutes ?? 30;
  if (!validScheduleTarget(target)) return { outcome: 'skipped', reason: 'invalid-schedule-target' };
  intervalMs ??= () => randomInt(Math.max(5, target - 5) * 60, (target + 5) * 60 + 1) * 1000;
  if (shared.hold?.reason === 'site-maintenance' && shared.hold.retryAt > now) {
    return { outcome: 'skipped', reason: 'maintenance-wait', nextEligibleAt: new Date(shared.hold.retryAt).toISOString() };
  }
  if (config.accounts?.sister?.enabled === true || shared.window || shared.hold) {
    return runBatchTick({ directory, config, readConfig: () => readJson(configFile), createAdapter, now, canRun, intervalMs });
  }
  const ready = await automationReadiness(directory, config);
  if (!ready.ready) return { outcome: 'skipped', reason: 'validation-required' };
  const previous = await readJson(path.join(directory, 'budget.json'), null);
  if (previous && validateBudget(previous).blocked) {
    const failure = previous.attempts.at(-1);
    if (!isRecoverableFailure(failure.reason) && !canRecheckNextWindow(failure.reason)) {
      const check = (await readVerification(directory)).checks.supervisedCycle;
      if (!(Date.parse(check?.at) > Date.parse(failure.failedAt))) return { outcome: 'skipped', reason: 'account-attention' };
    }
  }
  validate(config, true);
  // Running a coordinator tick even during cooldown also reconciles interrupted
  // reservations. No browser launches until an attempt has been reserved.
  const adapter = createAdapter(config);
  try {
    const session = await readJson(path.join(directory, 'windows-session.json'), null);
    const sessionStartedAt = Date.parse(session?.at);
    const control = path.join(directory, 'control');
    await fs.mkdir(control, { recursive: true });
    return await runCycle({ directory, adapter, now, sessionStartedAt: sessionStartedAt <= now ? sessionStartedAt : undefined, minimumIntervalMinutes: config.minimumIntervalMinutes, closeAdapter: true,
      scheduledIntervalMs: intervalMs(),
      lockReservation: () => acquireLock(control),
      authorize: async ({ reservation } = {}) => {
        if (reservation && !(await canRun())) return false;
        const latest = await readJson(configFile);
        return latest.enabled === true && latest.accounts?.sister?.enabled !== true &&
          configurationId(latest) === ready.configurationId &&
          (latest.headless === true) === (config.headless === true) &&
          (await automationReadiness(directory, latest)).ready;
      }
    });
  } catch (error) {
    if (error.code === 'EEXIST') return { outcome: 'skipped', reason: 'already-running' };
    throw error;
  } finally { await adapter.close(); }
}

export async function acquireRunnerLock(directory) {
  const runnerDirectory = path.join(directory, 'runner');
  await fs.mkdir(runnerDirectory, { recursive: true });
  return acquireLock(runnerDirectory);
}
