import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { acquireControlLock, readJson, writeJson } from './core.js';

const slots = ['primary', 'sister'];
const states = ['pending', 'reserved', 'completed', 'restored-only', 'failed', 'skipped', 'attention'];
const holdReasons = ['access-restricted', 'browser-close-unconfirmed'];
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const file = directory => path.join(directory, 'batch.json');

export function validateBatch(batch) {
  if (batch?.version !== 1 || !validTime(batch.consumedSessionAt) ||
      (batch.lastBatchCompletedAt !== undefined && !validTime(batch.lastBatchCompletedAt)) ||
      (batch.nextAttemptAt !== undefined && !validTime(batch.nextAttemptAt)) ||
      (batch.hold !== null && (!holdReasons.includes(batch.hold?.reason) || !validTime(batch.hold.at) ||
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

export async function readBatch(directory) {
  return validateBatch(await readJson(file(directory), { version: 1, consumedSessionAt: 0, hold: null, window: null }));
}

export async function writeBatch(directory, batch) {
  await writeJson(file(directory), validateBatch(batch));
}

export async function holdBatch(directory, reason, retryAt) {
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
    const batch = await readBatch(directory);
    const at = Date.now();
    const deadline = Math.max(batch.hold?.retryAt ?? 0, retryAt ?? 0);
    batch.hold = { reason: batch.hold?.reason === 'browser-close-unconfirmed' ? batch.hold.reason : reason,
      at, ...(deadline > at ? { retryAt: deadline } : {}) };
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
