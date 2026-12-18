import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { holdBatch, openBatch, readBatch, validateBatch, writeBatch } from '../src/batch.js';
import { reserveAttempt } from '../src/budget.js';
import { runCycle } from '../src/cycle.js';
import { readJson } from '../src/core.js';
import { awaitScheduledTick } from '../src/scheduler.js';

const now = Date.parse('2026-12-11T06:00:00Z');
const interval = 1500000;
const empty = { version: 1, consumedSessionAt: 0, hold: null, window: null };

test('shared cadence preserves the previous cooldown and persists membership and the wake marker', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-batch-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const options = { now, sessionAt: now, includeSister: false, intervalMs: () => interval };
  assert.deepEqual(await readBatch(directory), empty);
  assert.equal(openBatch(empty, { ...options, migrationNotBefore: now + 1 }), empty);
  const current = openBatch(empty, options);
  await writeBatch(directory, current);
  const reopened = await readBatch(directory);
  const unchanged = openBatch(reopened, { ...options, now: now + 1, includeSister: true });
  assert.equal(unchanged, reopened);
  assert.deepEqual(Object.keys(unchanged.window.members), ['primary']);
  const next = openBatch(reopened, { ...options, now: now + interval, includeSister: true });
  assert.notEqual(next.window.id, reopened.window.id);
  assert.deepEqual(Object.keys(next.window.members), ['primary', 'sister']);
});

test('an expired batch waits for a newer supervised cooldown', () => {
  const options = { includeSister: true, intervalMs: () => interval };
  const current = openBatch(empty, { ...options, now });
  current.window.members.primary = { state: 'skipped' };
  current.window.members.sister = { state: 'skipped' };
  const deadline = now + 3600000;
  assert.equal(openBatch(current, { ...options, now: deadline - 1, migrationNotBefore: deadline }), current);
  const next = openBatch(current, { ...options, now: deadline, migrationNotBefore: deadline });
  assert.notEqual(next.window.id, current.window.id);
  assert.equal(next.window.startedAt, deadline);
});

test('sister receives the first turn after primary used the previous window', () => {
  const options = { includeSister: true, intervalMs: () => interval };
  const current = openBatch(empty, { ...options, now });
  current.window.members.primary = { state: 'completed' };
  const next = openBatch(current, { ...options, now: now + interval });
  assert.equal(next.window.firstSlot, 'sister');
  next.window.members.sister = { state: 'completed' };
  const following = openBatch(next, { ...options, now: now + 2 * interval });
  assert.equal(following.window.firstSlot, undefined);
});

test('a timed-out tick returns for shutdown only after the hold is durable', async () => {
  let persisted = false;
  const result = await awaitScheduledTick(new Promise(() => {}), async () => { persisted = true; }, 10);
  assert.equal(result, null);
  assert.equal(persisted, true);

  let finish;
  const tick = new Promise(resolve => { finish = resolve; });
  let settled = false;
  const wait = awaitScheduledTick(tick, async () => { throw new Error('disk unavailable'); }, 10);
  const failure = assert.rejects(wait, /disk unavailable/).then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(settled, false);
  finish({ outcome: 'skipped' });
  await failure;

  let calls = 0;
  const recovered = await awaitScheduledTick(new Promise(() => {}), async () => {
    if (++calls === 1) throw new Error('disk temporarily unavailable');
  }, 10, 10);
  assert.equal(recovered, null);
  assert.equal(calls, 2);
});

test('a shared hold rejects deadlines outside the supported Date range', () => {
  assert.throws(() => validateBatch({
    ...empty, hold: { reason: 'access-restricted', at: now, retryAt: Number.MAX_SAFE_INTEGER }
  }), /Invalid shared batch state/);
});

test('site hold persistence does not depend on the availability of account budget files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-batch-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  await fs.mkdir(path.join(directory, 'budget.json'));
  await holdBatch(directory, 'access-restricted', Date.now() + 60000);
  assert.equal((await readJson(path.join(directory, 'batch.json'))).hold.reason, 'access-restricted');
  await assert.rejects(readBatch(directory));
});

test('reserved attempts and shared holds prevent rotation', () => {
  const current = openBatch(empty, { now, includeSister: true, intervalMs: () => interval });
  const options = { now: now + interval, sessionAt: now + interval, includeSister: true };
  current.window.members.primary = { state: 'reserved', attemptId: 'attempt' };
  assert.equal(openBatch(current, options), current);
  current.window.members.primary = { state: 'failed' };
  current.hold = { reason: 'access-restricted', at: now };
  assert.equal(openBatch(current, options), current);
});

test('wake is consumed without discarding an unexpired pending account', () => {
  const current = openBatch(empty, { now, includeSister: true, intervalMs: () => interval });
  current.window.members.primary = { state: 'completed' };
  const sessionAt = now + 1000;
  const options = { now: sessionAt, sessionAt, includeSister: true, intervalMs: () => interval };
  const resumed = openBatch(current, options);
  assert.equal(resumed.window.id, current.window.id);
  assert.equal(resumed.consumedSessionAt, sessionAt);
  assert.equal(resumed.window.members.sister.state, 'pending');
  resumed.window.members.sister = { state: 'completed' };
  assert.equal(openBatch(resumed, { ...options, now: sessionAt + 1000 }), resumed);
});

test('sign-in during a completed window preserves its cutoff and opens the next window when due', () => {
  const current = openBatch(empty, { now, includeSister: true, intervalMs: () => interval });
  current.window.members.primary = { state: 'completed' };
  current.window.members.sister = { state: 'completed' };
  const sessionAt = now + 1000;
  const options = { sessionAt, includeSister: true, intervalMs: () => interval };
  const resumed = openBatch(current, { ...options, now: sessionAt });
  assert.equal(resumed.window.id, current.window.id);
  assert.equal(resumed.consumedSessionAt, sessionAt);
  const next = openBatch(resumed, { ...options, now: current.window.nextAt });
  assert.notEqual(next.window.id, current.window.id);
  assert.deepEqual(next.window.members, { primary: { state: 'pending' }, sister: { state: 'pending' } });
});

test('per-account attempts carry the batch ID and stop at the same cutoff', () => {
  const { window } = openBatch(empty, { now, includeSister: true, intervalMs: () => interval });
  const attempt = (previous, at, batchWindow = window) => reserveAttempt(previous, {
    now: at, minimumIntervalMinutes: 60, action: 'cycle', batchWindow
  });
  const primary = attempt(null, now);
  const sister = attempt(null, now + 1000);
  assert.equal(primary.budget.batchId, window.id);
  assert.equal(sister.budget.startedAt, primary.budget.startedAt);
  assert.equal(attempt(null, window.nextAt).budgetState, 'batch-expired');
  primary.attempt.outcome = 'failed';
  primary.attempt.failedAt = new Date(now + 1000).toISOString();
  assert.equal(attempt(primary.budget, now + 60000).budgetState, 'retry-wait');
  assert.equal(attempt(primary.budget, now + 61000).budget.attempts.length, 2);
});

test('a batch expiring during the final eligibility check consumes no attempt', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-batch-expiry-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const { window } = openBatch(empty, { now, includeSister: true, intervalMs: () => interval });
  let current = window.nextAt - 1;
  let locked = false;
  const result = await runCycle({ directory, now: current, batchWindow: window, clock: () => current,
    closeAdapter: true,
    lockReservation: async () => () => {},
    authorize: async ({ reservation } = {}) => {
      if (reservation) current = window.nextAt;
      return true;
    },
    adapter: {
      async reserveBrowser() { locked = true; },
      async readName() { assert.fail('Expired batch must not open the profile'); },
      async close() { locked = false; }
    }
  });
  assert.deepEqual(result, { outcome: 'skipped', reason: 'batch-expired' });
  assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
  assert.equal(locked, false);
});
