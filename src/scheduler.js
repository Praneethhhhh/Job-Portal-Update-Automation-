import fs from 'node:fs/promises';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { acquireLock, readJson, validate, validScheduleTarget } from './core.js';
import { runCycle } from './cycle.js';
import { configurationId } from './verification.js';
import { automationReadiness } from './operation.js';
import { readBatch } from './batch.js';
import { runBatchTick } from './batch-worker.js';

export async function awaitScheduledTick(tick, persistHold, timeoutMs = 12 * 60000) {
  const deadline = new AbortController();
  try {
    const result = await Promise.race([tick, wait(timeoutMs, null, { signal: deadline.signal })]);
    if (result !== null) return result;
    try {
      await persistHold();
    } catch (error) {
      // Retain the runner lock if the hold could not be made durable.
      await tick.catch(() => {});
      throw error;
    }
    return null;
  } finally {
    deadline.abort();
  }
}

export async function runScheduledTick({ root, directory, createAdapter, now = Date.now(), canRun = async () => true,
  intervalMs }) {
  const configFile = path.join(root, 'config.local.json');
  const config = await readJson(configFile, {});
  if (config.enabled !== true) return { outcome: 'skipped', reason: 'workflow-off' };
  const target = config.scheduleTargetMinutes ?? 30;
  if (!validScheduleTarget(target)) return { outcome: 'skipped', reason: 'invalid-schedule-target' };
  intervalMs ??= () => randomInt(Math.max(5, target - 5) * 60, (target + 5) * 60 + 1) * 1000;
  const shared = await readBatch(directory);
  if (config.accounts?.sister?.enabled === true || shared.window || shared.hold) {
    return runBatchTick({ directory, config, readConfig: () => readJson(configFile), createAdapter, now, canRun, intervalMs });
  }
  const ready = await automationReadiness(directory, config);
  if (!ready.ready) return { outcome: 'skipped', reason: 'validation-required' };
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
