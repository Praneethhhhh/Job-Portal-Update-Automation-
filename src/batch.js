import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { acquireControlLock, readJson, writeJson } from './core.js';
import { validateBudget } from './budget.js';
import { acquireBrowserLock } from './accounts.js';

const slots = ['primary', 'sister'];
const states = ['pending', 'reserved', 'completed', 'restored-only', 'failed', 'skipped', 'attention'];
const holdReasons = ['site-maintenance', 'browser-close-unconfirmed', 'access-restricted'];
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const file = directory => path.join(directory, 'batch.json');
const siteBudgetFiles = {
  primary: 'budget.json', sister: path.join('accounts', 'sister', 'budget.json'), minuteTest: 'minute-test-budget.json'
};
const validSiteAttempts = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([slot, ids]) => Object.hasOwn(siteBudgetFiles, slot) && Array.isArray(ids) &&
    ids.length <= 2 && ids.every(id => typeof id === 'string' && id.length > 0));

export function validateBatch(batch) {
  if (batch?.version !== 1 || !validTime(batch.consumedSessionAt) ||
      (batch.lastBatchCompletedAt !== undefined && !validTime(batch.lastBatchCompletedAt)) ||
      (batch.nextAttemptAt !== undefined && !validTime(batch.nextAttemptAt)) ||
      (batch.releasedSiteAttempts !== undefined && !validSiteAttempts(batch.releasedSiteAttempts)) ||
      (batch.hold !== null && (!holdReasons.includes(batch.hold?.reason) || !validTime(batch.hold.at) ||
        (batch.hold.siteAttempts !== undefined && !validSiteAttempts(batch.hold.siteAttempts)) ||
        (batch.hold.browserExitRequired !== undefined && typeof batch.hold.browserExitRequired !== 'boolean') ||
        (batch.hold.reason === 'site-maintenance' && !validTime(batch.hold.retryAt)) ||
        (batch.hold.retryAt !== undefined && (!validTime(batch.hold.retryAt) || batch.hold.retryAt < batch.hold.at)))) ||
      !validBatchWindow(batch.window)) throw new Error('Invalid shared batch state');
  return batch;
}

function validBatchWindow(window) {
  if (window === null) return true;
  if (typeof window?.id !== 'string' || !window.id || !validTime(window.startedAt) || !validTime(window.nextAt)) return false;
  const interval = window.nextAt - window.startedAt;
  if (interval < 300000 || interval > 7500000 || interval % 1000 !== 0) return false;
  if (window.firstSlot !== undefined && (window.firstSlot !== 'sister' || !window.members?.sister)) return false;
  if (!window.members?.primary || typeof window.members !== 'object' || Array.isArray(window.members)) return false;
  return Object.entries(window.members).every(([slot, member]) =>
    slots.includes(slot) && states.includes(member?.state) &&
    (member.state !== 'reserved' || (typeof member.attemptId === 'string' && !!member.attemptId)));
}

async function readStoredBatch(directory) {
  return validateBatch(await readJson(file(directory), { version: 1, consumedSessionAt: 0, hold: null, window: null }));
}

export async function readBatch(directory, { requireSiteEvidence = false } = {}) {
  const batch = await readStoredBatch(directory);
  // An attempt budget can survive a failed shared-hold write. Always derive
  // unresolved site restrictions from that durable evidence before allowing work.
  for (const [slot, budgetFile] of Object.entries(siteBudgetFiles)) {
    let raw;
    try { raw = await readJson(path.join(directory, budgetFile), null); }
    catch (error) {
      if (!requireSiteEvidence && error instanceof SyntaxError) continue;
      throw error;
    }
    if (!raw) continue;
    let budget;
    try { budget = validateBudget(raw); }
    catch (error) {
      if (requireSiteEvidence) throw error;
      continue;
    }
    const acknowledged = batch.releasedSiteAttempts?.[slot] ?? [];
    for (const attempt of budget.attempts) {
      if (attempt.outcome !== 'failed' || !['access-restricted', 'site-maintenance'].includes(attempt.reason) || acknowledged.includes(attempt.id)) continue;
      const at = Date.parse(attempt.failedAt ?? attempt.startedAt);
      const retryAt = validTime(attempt.retryAt) ? attempt.retryAt : 0;
      batch.hold = mergeHold(batch.hold, {
        reason: attempt.reason, at,
        ...(attempt.reason === 'site-maintenance' ? { retryAt: Math.max(retryAt, at + 60000) } : retryAt ? { retryAt: Math.max(retryAt, at) } : {}),
        siteAttempts: { [slot]: [attempt.id] }
      });
    }
  }
  return validateBatch(batch);
}

function mergeSiteAttempts(previous = {}, next = {}) {
  const result = { ...previous };
  for (const [slot, ids] of Object.entries(next)) result[slot] = [...new Set([...(result[slot] ?? []), ...ids])].slice(-2);
  return result;
}

export function mergeHold(previous, next) {
  if (!previous) return next;
  const reason = holdReasons[Math.max(holdReasons.indexOf(previous.reason), holdReasons.indexOf(next.reason))];
  const at = Math.max(previous.at, next.at);
  const deadline = Math.max(previous.retryAt ?? 0, next.retryAt ?? 0);
  const browserExitRequired = previous.browserExitRequired || previous.reason === 'browser-close-unconfirmed' || next.browserExitRequired || next.reason === 'browser-close-unconfirmed';
  const siteAttempts = mergeSiteAttempts(previous.siteAttempts, next.siteAttempts);
  return { reason, at, ...(deadline || reason === 'site-maintenance' ? { retryAt: Math.max(deadline, at) } : {}),
    ...(browserExitRequired ? { browserExitRequired: true } : {}), ...(Object.keys(siteAttempts).length ? { siteAttempts } : {}) };
}

// Clear only the site-attempt evidence observed under the shared and browser locks.
export function releaseBatchHold(batch) {
  if (batch.hold?.siteAttempts) batch.releasedSiteAttempts = mergeSiteAttempts(batch.releasedSiteAttempts, batch.hold.siteAttempts);
  batch.hold = null;
  return batch;
}

export async function writeBatch(directory, batch) {
  await writeJson(file(directory), validateBatch(batch));
}

export async function recoverAutomaticHold(directory, now = Date.now(), browsersClosed) {
  const initial = await readBatch(directory);
  const eligible = hold => hold && hold.reason !== 'access-restricted' &&
    (hold.reason === 'site-maintenance' || hold.browserExitRequired === true) &&
    (!hold.browserExitRequired || browsersClosed) && !(hold.retryAt > now);
  if (!eligible(initial.hold)) return initial;
  const release = await acquireControlLock(directory);
  let unlockBrowser;
  try {
    try { unlockBrowser = await acquireBrowserLock(directory); }
    catch (error) {
      if (error.code === 'EEXIST') return await readBatch(directory);
      throw error;
    }
    // Recheck under both locks; a finishing attempt may have recorded a
    // stronger restriction while the browser lock was being acquired.
    const batch = await readBatch(directory, { requireSiteEvidence: true });
    if (!eligible(batch.hold)) return batch;
    if (batch.hold.browserExitRequired && !await browsersClosed(directory)) return batch;
    await writeBatch(directory, releaseBatchHold(batch));
    return batch;
  } finally { try { await unlockBrowser?.(); } finally { await release(); } }
}

export async function holdBatch(directory, reason, retryAt) {
  if (!holdReasons.includes(reason)) throw new Error('Invalid hold reason');
  let release;
  const deadlineAt = Date.now() + 10000;
  while (!release) {
    try { release = await acquireControlLock(directory); }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadlineAt) throw error;
      await pause(100);
    }
  }
  try {
    // Persist a fresh site restriction even when an unrelated account's budget
    // cannot be read. Readers merge any additional durable attempt evidence.
    const batch = await readStoredBatch(directory);
    const at = Date.now();
    const deadline = Math.max(retryAt ?? 0, reason === 'site-maintenance' ? at + 60000 : 0);
    batch.hold = mergeHold(batch.hold, { reason, at, ...(deadline ? { retryAt: Math.max(deadline, at) } : {}),
      ...(reason === 'browser-close-unconfirmed' ? { browserExitRequired: true } : {}) });
    await writeBatch(directory, batch);
  } finally { await release(); }
}

// Caller serializes state changes under the shared control lock. An unfinished
// reservation must be reconciled against its account budget before rotation.
export function openBatch(batch, { now, sessionAt, includeSister, migrationNotBefore = 0,
  intervalMs = () => randomInt(1500, 2101) * 1000 }) {
  validateBatch(batch);
  if (!validTime(now)) throw new Error('Invalid batch time');
  const { window } = batch;
  if (batch.hold || (window && Object.values(window.members).some(member => member.state === 'reserved'))) return batch;
  const newSession = validTime(sessionAt) && sessionAt <= now && sessionAt > batch.consumedSessionAt;
  if (window && now < window.nextAt) {
    // The previous account budgets remain valid until the shared cutoff,
    // even if both accounts have finished. Sign-in cannot open a window early.
    return newSession ? { ...batch, consumedSessionAt: sessionAt } : batch;
  }
  if (now < migrationNotBefore) return batch;
  const sisterMissedTurn = includeSister && window?.members.sister?.state === 'pending' &&
    window.members.primary.state !== 'pending';
  return validateBatch({
    ...batch,
    consumedSessionAt: newSession ? sessionAt : batch.consumedSessionAt,
    window: {
      id: randomUUID(), startedAt: now, nextAt: now + intervalMs(),
      ...(sisterMissedTurn ? { firstSlot: 'sister' } : {}),
      members: { primary: { state: 'pending' }, ...(includeSister ? { sister: { state: 'pending' } } : {}) }
    }
  });
}
