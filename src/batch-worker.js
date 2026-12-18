import path from 'node:path';
import { accountContext } from './accounts.js';
import { mergeHold, openBatch, readBatch, writeBatch } from './batch.js';
import { budgetStatus, validateBudget } from './budget.js';
import { acquireControlLock, readJson } from './core.js';
import { runCycle, validateCycle } from './cycle.js';
import { canRecheckNextWindow, isRecoverableFailure } from './errors.js';
import { automationReadiness } from './operation.js';
import { configurationId, readVerification } from './verification.js';

export async function runBatchTick({ directory, config, readConfig, createAdapter, now, canRun, intervalMs }) {
  const unlock = await acquireControlLock(directory);
  let batch, candidates, migrationNotBefore;
  try {
    batch = await readBatch(directory);
    if (batch.hold) return { outcome: 'skipped', reason: 'shared-hold' };
    const persisted = JSON.stringify(batch);
    const session = await readJson(path.join(directory, 'windows-session.json'), null).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const accounts = await Promise.all(['primary', 'sister'].map(async slot => {
      try {
        const account = accountContext(directory, config, slot);
        const raw = await readJson(path.join(account.directory, 'budget.json'), null);
        const budget = raw && validateBudget(raw);
        const pending = await readJson(path.join(account.directory, 'pending-cycle.json'), null);
        if (pending) validateCycle(pending);
        return { slot, account, budget, pending };
      } catch { return { slot, invalid: true }; }
    }));
    migrationNotBefore = Math.max(0, ...accounts.map(({ account, budget }) =>
      account?.included && budget && !budget.batchId
        ? Math.max(Date.parse(budget.startedAt) + budget.intervalMs,
          (Date.parse(budget.attempts.at(-1).failedAt ?? budget.attempts.at(-1).finishedAt) || 0) + 60000)
        : 0));
    for (const row of accounts) {
      const member = batch.window?.members[row.slot];
      if (!member) continue;
      const budget = row.budget;
      const attempt = budget?.attempts.at(-1);
      const finishedAt = Date.parse(attempt?.finishedAt ?? attempt?.failedAt);
      if (Number.isFinite(finishedAt)) batch.nextAttemptAt = Math.max(batch.nextAttemptAt ?? 0, finishedAt + 60000);
      if (member.state === 'attention') continue;
      if (budget?.batchId !== batch.window.id) {
        if (member.state === 'reserved') batch.window.members[row.slot] = { state: 'attention' };
        continue;
      }
      if (attempt.reason === 'access-restricted') {
        batch.window.members[row.slot] = { state: 'attention' };
      } else if (budget.closed) {
        batch.window.members[row.slot] = { state: attempt.updateCompleted === false ? 'restored-only' : 'completed' };
      } else if (budget.blocked) {
        batch.window.members[row.slot] = { state: 'attention' };
      } else if (attempt.outcome !== 'running' && (now >= batch.window.nextAt || budget.attempts.length >= 2)) {
        batch.window.members[row.slot] = { state: 'failed' };
      } else {
        // The coordinator reconciles a running record under the account lock.
        batch.window.members[row.slot] = { state: 'reserved', attemptId: attempt.id };
      }
    }
    recordBatchCompletion(batch);
    batch = openBatch(batch, { now, intervalMs, sessionAt: Date.parse(session?.at), migrationNotBefore,
      includeSister: config.accounts?.sister?.enabled === true });
    if (JSON.stringify(batch) !== persisted) await writeBatch(directory, batch);
    candidates = accounts;
  } finally { await unlock(); }
  if (batch.hold) return { outcome: 'skipped', reason: 'shared-hold' };
  const hasWork = Object.values(batch.window?.members ?? {}).some(member => ['pending', 'reserved'].includes(member.state));
  if (!batch.window || (now < migrationNotBefore && (!hasWork ||
      (now >= batch.window.nextAt && !Object.values(batch.window.members).some(member => member.state === 'reserved'))))) {
    const next = Math.max(migrationNotBefore, batch.window?.nextAt ?? 0);
    return { outcome: 'skipped', reason: 'migration-cooldown', nextEligibleAt: new Date(next).toISOString() };
  }

  const window = batch.window;
  if (window.firstSlot === 'sister') candidates.reverse();
  async function update(slot, member, hold, finishedAt) {
    const release = await acquireControlLock(directory);
    try {
      const current = await readBatch(directory);
      if (current.window?.id !== window.id) throw new Error('Shared batch changed during attempt');
      current.window.members[slot] = member;
      if (hold) current.hold = mergeHold(current.hold, hold);
      if (Number.isFinite(finishedAt)) current.nextAttemptAt = Math.max(current.nextAttemptAt ?? 0, finishedAt + 60000);
      recordBatchCompletion(current);
      await writeBatch(directory, current);
    } finally { await release(); }
  }
  for (const { slot, account, budget, invalid } of candidates) {
    const member = window.members[slot];
    if (!member || !['pending', 'reserved'].includes(member.state)) continue;
    if (invalid) { await update(slot, { state: 'attention' }); continue; }
    if (budget?.batchId === window.id && budget.attempts.at(-1).outcome === 'running') {
      try {
        return await runCycle({ directory: account.directory, shared: directory, now, reconcileOnly: true });
      } catch (error) {
        if (error.code === 'EEXIST') return { outcome: 'skipped', reason: 'already-running' };
        await update(slot, { state: 'attention' }, undefined, now);
        return { outcome: 'failed', reason: 'attempt-state-reconciliation', account: slot };
      }
    }
    if (!account.included) { await update(slot, { state: 'skipped' }); continue; }
    let ready;
    try {
      ready = await automationReadiness(account.directory, account.config);
      if (budget?.blocked && budget.attempts.at(-1).reason !== 'access-restricted' &&
          !isRecoverableFailure(budget.attempts.at(-1).reason) &&
          !canRecheckNextWindow(budget.attempts.at(-1).reason)) {
        const report = await readVerification(account.directory);
        const check = report.checks.supervisedCycle;
        if (!(Date.parse(check?.at) > Date.parse(budget.attempts.at(-1).failedAt))) ready = { ready: false };
      }
    } catch { ready = { ready: false }; }
    if (!ready.ready) { await update(slot, { state: 'attention' }); continue; }
    const status = budget?.batchId === window.id ? budgetStatus(budget, now) : null;
    const nextAttemptAt = Math.max(batch.nextAttemptAt ?? 0,
      status?.budgetState === 'retry-wait' ? Date.parse(status.nextEligibleAt) : 0);
    if (now < nextAttemptAt) {
      return { outcome: 'skipped', reason: 'attempt-spacing', nextEligibleAt: new Date(nextAttemptAt).toISOString() };
    }
    const adapter = createAdapter(account.config, account);
    const attemptClock = Date.now();
    let result;
    try {
      result = await runCycle({
        directory: account.directory, shared: directory, adapter, now, batchWindow: window,
        minimumIntervalMinutes: account.config.minimumIntervalMinutes, closeAdapter: true,
        lockReservation: () => acquireControlLock(directory),
        authorize: async ({ reservation } = {}) => {
          if (reservation && !(await canRun())) return false;
          const next = accountContext(directory, await readConfig(), slot);
          return next.included && next.config.enabled === true &&
            next.identityRequired === account.identityRequired &&
            next.config.headless === account.config.headless && configurationId(next.config) === ready.configurationId &&
            (await automationReadiness(next.directory, next.config)).ready && !(await readBatch(directory)).hold;
        },
        onReserved: async attempt => {
          const current = await readBatch(directory);
          if (current.window?.id !== window.id) throw new Error('Shared batch changed during reservation');
          current.window.members[slot] = { state: 'reserved', attemptId: attempt.id };
          await writeBatch(directory, current);
        }
      });
    } catch (error) {
      if (error.code === 'EEXIST') return { outcome: 'skipped', reason: 'already-running' };
      if (error.code !== 'browser-close-unconfirmed') {
        const persistedBudget = await readJson(path.join(account.directory, 'budget.json'), null);
        const attempt = persistedBudget?.attempts.at(-1);
        if (persistedBudget?.batchId === window.id && attempt) {
          // Reconcile the durable attempt on the next tick before handing off.
          return { outcome: 'failed', reason: 'attempt-state-reconciliation', account: slot };
        }
      }
      const hold = error.code === 'browser-close-unconfirmed' ? { reason: error.code, at: now, browserExitRequired: true } : undefined;
      await update(slot, { state: 'attention' }, hold);
      if (hold) return { outcome: 'failed', reason: hold.reason, account: slot };
      continue;
    }
    if (result.outcome === 'skipped') {
      if (result.reason === 'account-identity-recovery-mismatch') {
        await update(slot, { state: 'attention' });
        continue;
      }
      if (['manual-attention', 'exhausted', 'completed', 'minimum-interval-after-test'].includes(result.reason)) {
        await update(slot, { state: 'skipped' });
        continue;
      }
      return result;
    }
    const savedBudget = await readJson(path.join(account.directory, 'budget.json'));
    const lastAttempt = savedBudget.attempts.at(-1);
    const finishedAt = Math.max(Date.parse(lastAttempt.finishedAt ?? lastAttempt.failedAt), now + Date.now() - attemptClock);
    const hold = result.reason === 'site-maintenance' && result.retryAt > now
      ? { reason: result.reason, at: now, retryAt: result.retryAt }
      : result.reason === 'access-restricted'
      ? { reason: result.reason, at: now, ...(result.retryAt > now ? { retryAt: result.retryAt } : {}) }
      : undefined;
    if (result.outcome === 'restored') {
      await update(slot, { state: lastAttempt.updateCompleted === false ? 'restored-only' : 'completed' }, undefined, finishedAt);
    }
    else if (!result.retryable || result.attemptsUsed >= 2) await update(slot, { state: result.retryable ? 'failed' : 'attention' }, hold, finishedAt);
    else await update(slot, { state: 'reserved', attemptId: lastAttempt.id }, hold, finishedAt);
    return { ...result, account: slot };
  }
  return { outcome: 'skipped', reason: 'batch-waiting',
    nextEligibleAt: new Date(window.nextAt).toISOString() };
}

function recordBatchCompletion(batch) {
  if (!batch.window || !batch.nextAttemptAt ||
      !Object.values(batch.window.members).every(member => member.state === 'completed')) return;
  const completedAt = batch.nextAttemptAt - 60000;
  if (completedAt >= batch.window.startedAt) batch.lastBatchCompletedAt = completedAt;
}
