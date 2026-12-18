import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createCycle, phases, recoveryDecision, publicCycleStatus, runCycle } from '../src/cycle.js';
import { readJson, writeJson, acquireLock } from '../src/core.js';
import { WorkflowError } from '../src/errors.js';

async function fixture(fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-cycle-'));
  try { await fn(directory); } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
function browser(initial) {
  return {
    name: initial, writes: [], reads: 0,
    async readName() { this.reads++; return this.name; },
    async saveName(expected, next) { assert.equal(this.name, expected); this.writes.push(next); this.name = next; }
  };
}

test('a recovery journal cannot follow a replacement account binding', async () => fixture(async directory => {
  const adapter = browser('Original');
  const journal = path.join(directory, 'pending-cycle.json');
  const identity = path.join(directory, 'identity.json');
  const first = 'a'.repeat(64);
  await writeJson(identity, { version: 1, fingerprint: first });
  adapter.saveName = async () => { throw new WorkflowError('offline', true); };
  await runCycle({ directory, adapter });
  assert.equal((await readJson(journal)).accountFingerprint, first);
  const replacement = browser('Original.');
  await writeJson(identity, { version: 1, fingerprint: 'b'.repeat(64) });
  const result = await runCycle({ directory, adapter: replacement, recoverOnly: true });
  assert.equal(result.reason, 'account-identity-recovery-mismatch');
  assert.equal(replacement.reads, 0);
  assert.deepEqual(replacement.writes, []);
  assert.equal((await readJson(journal)).accountFingerprint, first);
}));

test('a torn history append after an interrupted save is archived and recovery completes', async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  const save = adapter.saveName.bind(adapter);
  adapter.saveName = async (expected, next) => {
    if (next === 'Original') throw new WorkflowError('network-unavailable', true);
    await save(expected, next);
  };
  const first = await runCycle({ directory, adapter, now: start });
  const history = path.join(directory, 'history.jsonl');
  await fs.appendFile(history, '{"version":1,"eventId":');
  adapter.saveName = save;
  const result = await runCycle({ directory, adapter, now: Date.parse(first.nextEligibleAt) });
  assert.equal(result.outcome, 'restored');
  assert.deepEqual(adapter.writes, ['Original.', 'Original']);
  assert.equal(await readJson(path.join(directory, 'pending-cycle.json'), null), null);
  const artifacts = (await fs.readdir(directory)).filter(name => name.startsWith('history.jsonl.interrupted-'));
  assert.equal(artifacts.length, 1);
  assert.equal(await fs.readFile(path.join(directory, artifacts[0]), 'utf8'), '{"version":1,"eventId":');
}));

test('forced worker termination after a temporary save recovers without a repeated edit', { timeout: 15000 }, async () => fixture(async directory => {
  const start = Date.now();
  const profile = path.join(directory, 'mock-profile.json');
  await writeJson(profile, { name: 'Original' });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runCycle } from ${JSON.stringify(new URL('../src/cycle.js', import.meta.url).href)};
    import { readJson, writeJson } from ${JSON.stringify(new URL('../src/core.js', import.meta.url).href)};
    const [directory, profile, start] = process.argv.slice(1);
    await runCycle({ directory, now: Number(start), adapter: {
      async readName() { return (await readJson(profile)).name; },
      async saveName(expected, next) {
        await writeJson(profile, { name: next });
        console.log('temporary-save-committed');
        await new Promise(() => setInterval(() => {}, 1000));
      }
    } });
  `, directory, profile, String(start)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    const chunk = await Promise.race([
      once(child.stdout, 'data').then(([data]) => data),
      exited.then(() => { throw new Error('Worker exited before the simulated power interruption'); })
    ]);
    assert.match(chunk.toString(), /temporary-save-committed/);
    child.kill();
    await exited;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  assert.equal((await readJson(profile)).name, 'Original.');
  const adapter = browser('Original.');
  const detectedAt = start + 10000;
  const first = await runCycle({ directory, adapter, now: detectedAt, clock: () => detectedAt });
  assert.equal(first.reason, 'retry-wait');
  assert.equal(adapter.reads, 0);
  const retryAt = Date.parse(first.nextEligibleAt);
  assert.equal((await runCycle({ directory, adapter, now: retryAt, clock: () => retryAt })).outcome, 'restored');
  assert.deepEqual(adapter.writes, ['Original']);
  assert.equal(await readJson(path.join(directory, 'pending-cycle.json'), null), null);
}));

test('a new Windows session starts one fresh cycle and anchors the next hour', async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  assert.equal((await runCycle({ directory, adapter, now: start })).outcome, 'restored');
  const wake = start + 600000;
  assert.equal((await runCycle({ directory, adapter, now: wake + 100, sessionStartedAt: wake })).outcome, 'restored');
  const repeated = await runCycle({ directory, adapter, now: wake + 1000, sessionStartedAt: wake });
  assert.equal(repeated.outcome, 'skipped');
  assert.equal(Date.parse(repeated.nextEligibleAt), wake + 100 + 3600000);
  assert.equal(adapter.writes.length, 4);
}));

test('a Windows wake cannot start a new cycle before sixty seconds after completion', async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  assert.equal((await runCycle({ directory, adapter, now: start, clock: () => start })).outcome, 'restored');
  const wake = start + 10000;
  const skipped = await runCycle({ directory, adapter, now: wake, sessionStartedAt: wake, clock: () => wake });
  assert.equal(skipped.reason, 'attempt-spacing');
  assert.equal(Date.parse(skipped.nextEligibleAt), start + 60000);
  assert.equal(adapter.writes.length, 2);
  assert.equal((await runCycle({ directory, adapter, now: start + 60000, sessionStartedAt: wake, clock: () => start + 60000 })).outcome, 'restored');
  assert.equal(adapter.writes.length, 4);
}));

test('legacy completion state also preserves the sixty-second Windows wake delay', async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  await writeJson(path.join(directory, 'state.json'), { status: 'success', lastSuccessAt: new Date(start).toISOString(), lastAttemptAt: new Date(start).toISOString() });
  const wake = start + 10000;
  const early = await runCycle({ directory, adapter, now: wake, sessionStartedAt: wake });
  assert.equal(early.reason, 'attempt-spacing');
  assert.equal(Date.parse(early.nextEligibleAt), start + 60000);
  assert.equal(adapter.reads, 0);
  assert.equal((await runCycle({ directory, adapter, now: start + 60000, sessionStartedAt: wake })).outcome, 'restored');
}));

test('an access restriction is durably held even if the attempt budget cannot be replaced', async () => fixture(async directory => {
  const budget = path.join(directory, 'budget.json');
  const backup = path.join(directory, 'budget.backup');
  const deadline = Date.now() + 600000;
  await assert.rejects(runCycle({ directory, adapter: {
    async readName() {
      await fs.rename(budget, backup);
      await fs.mkdir(budget);
      const error = new WorkflowError('access-restricted');
      error.retryAt = deadline;
      throw error;
    }
  } }));
  const batch = await readJson(path.join(directory, 'batch.json'));
  assert.equal(batch.hold.reason, 'access-restricted');
  assert.equal(batch.hold.retryAt, deadline);
  await fs.rmdir(budget);
  await fs.rename(backup, budget);
  const adapter = browser('Original');
  assert.equal((await runCycle({ directory, adapter })).reason, 'shared-hold');
  assert.equal(adapter.reads, 0);
}));

test('an editor change before Save gets one delayed retry and never writes the profile', async () => fixture(async directory => {
  const adapter = browser('Original');
  adapter.saveName = async () => { throw new WorkflowError('other-fields-changed'); };
  const start = Date.now();
  const first = await runCycle({ directory, adapter, now: start });
  assert.equal(first.retryable, true);
  const retry = Date.parse(first.nextEligibleAt);
  assert.equal((await runCycle({ directory, adapter, now: retry - 1 })).reason, 'retry-wait');
  assert.equal((await runCycle({ directory, adapter, now: retry })).budgetState, 'exhausted');
  assert.equal((await runCycle({ directory, adapter, now: retry + 1000 })).reason, 'exhausted');
  assert.equal(await readJson(path.join(directory, 'pending-cycle.json'), null), null);
  assert.deepEqual(adapter.writes, []);
}));

test('a new Windows session restarts a legacy pre-save failure without replaying its unused journal', async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  const first = await runCycle({ directory, now: start, adapter: {
    ...adapter, saveName: async () => { throw new WorkflowError('other-fields-changed'); }
  } });
  const file = path.join(directory, 'budget.json');
  const budget = await readJson(file);
  await writeJson(file, { ...budget, blocked: true });
  await writeJson(path.join(directory, 'pending-cycle.json'), { ...createCycle('Original'), id: budget.cycleId, phase: 'temporary-submit-intent' });
  const retryAt = Date.parse(first.nextEligibleAt);
  const wake = retryAt - 1000;
  const early = await runCycle({ directory, adapter, now: wake, sessionStartedAt: wake });
  assert.equal(early.reason, 'retry-wait');
  assert.equal(Date.parse(early.nextEligibleAt), retryAt);
  assert.equal((await runCycle({ directory, adapter, now: retryAt, sessionStartedAt: wake })).outcome, 'restored');
  assert.deepEqual(adapter.writes, ['Original.', 'Original']);
  assert.equal((await readJson(file)).attempts.length, 1);
  assert.equal((await runCycle({ directory, adapter, now: retryAt + 1000, sessionStartedAt: wake })).outcome, 'skipped');
}));

for (const evidence of ['legacy history', 'budget after interrupted history write']) {
test(`manual recovery discards a proven unused journal using ${evidence}`, async () => fixture(async directory => {
  const adapter = browser('Original');
  const start = Date.now();
  const failed = await runCycle({ directory, now: start, adapter: {
    ...adapter, saveName: async () => { throw new WorkflowError('other-fields-changed'); }
  } });
  const budgetFile = path.join(directory, 'budget.json');
  const budget = await readJson(budgetFile);
  const attempt = budget.attempts.at(-1);
  if (evidence === 'legacy history') {
    delete attempt.stoppedBeforeSave;
    await writeJson(budgetFile, budget);
  } else {
    assert.equal(attempt.stoppedBeforeSave, true);
    const historyFile = path.join(directory, 'history.jsonl');
    const history = await fs.readFile(historyFile, 'utf8');
    await fs.writeFile(historyFile, history.replace(/[^\r\n]+:failed[^\r\n]*\r?\n/g, ''));
    assert.doesNotMatch(await fs.readFile(historyFile, 'utf8'), /:failed/);
  }
  const journal = path.join(directory, 'pending-cycle.json');
  await writeJson(journal, { ...createCycle('Original'), id: budget.cycleId, phase: 'temporary-submit-intent' });
  adapter.name = 'Original.';
  const reads = adapter.reads;
  const result = await runCycle({ directory, adapter, recoverOnly: true, now: Date.parse(failed.nextEligibleAt) });
  assert.deepEqual(result, { outcome: 'nothing-to-recover', reason: 'no-save-was-sent' });
  assert.equal(adapter.reads, reads);
  assert.equal(adapter.name, 'Original.');
  assert.deepEqual(adapter.writes, []);
  assert.equal(await readJson(journal, null), null);
}));
}

test('names preserve punctuation, Unicode and whitespace exactly', () => {
  for (const name of ['Alex', 'Alex.', '  Renée 王.  ']) {
    const cycle = createCycle(name);
    assert.equal(cycle.originalName, name);
    assert.equal(cycle.temporaryName, name + '.');
  }
  for (const name of ['', '   ', null, 42]) assert.throws(() => createCycle(name));
});

test('all phases reconcile original, temporary and conflicting names conservatively', () => {
  for (const phase of phases) {
    const cycle = { ...createCycle('Original'), phase };
    assert.equal(recoveryDecision(cycle, 'Original'), 'complete');
    assert.equal(recoveryDecision(cycle, 'Original.'), 'restore');
    assert.equal(recoveryDecision(cycle, 'User edited'), 'conflict');
  }
  assert.throws(() => recoveryDecision({ ...createCycle('Name'), temporaryName: 'Wrong' }, 'Name'));
  assert.throws(() => publicCycleStatus({}));
  assert.ok(!JSON.stringify(publicCycleStatus(createCycle('Private Name'))).includes('Private Name'));
});

test('full cycle journals intent before each write, restores exactly, then enforces cooldown', async () => fixture(async directory => {
  const adapter = browser('  Original. ');
  const save = adapter.saveName.bind(adapter);
  adapter.saveName = async (expected, next) => {
    const journal = await readJson(path.join(directory, 'pending-cycle.json'));
    assert.equal(journal.phase, adapter.writes.length === 0 ? 'temporary-submit-intent' : 'restore-submit-intent');
    assert.equal(journal.originalName, '  Original. ');
    await save(expected, next);
  };
  assert.equal((await runCycle({ directory, adapter })).outcome, 'restored');
  assert.deepEqual(adapter.writes, ['  Original. .', '  Original. ']);
  assert.equal(adapter.name, '  Original. ');
  assert.equal(await readJson(path.join(directory, 'pending-cycle.json'), null), null);
  const reads = adapter.reads;
  assert.equal((await runCycle({ directory, adapter })).outcome, 'skipped');
  assert.equal(adapter.reads, reads);
}));

for (const failure of ['before-first-save', 'after-first-save', 'before-restore', 'after-restore']) {
  test(`recovers interruption ${failure} without another temporary edit`, async () => fixture(async directory => {
    const adapter = browser('Original');
    const save = adapter.saveName.bind(adapter);
    let calls = 0;
    adapter.saveName = async (expected, next) => {
      calls++;
      const target = failure.includes('first') ? 1 : 2;
      if (calls === target && failure.startsWith('before')) throw new WorkflowError('network-failure', true);
      await save(expected, next);
      if (calls === target && failure.startsWith('after')) throw new WorkflowError('save-unconfirmed', true);
    };
    const start = Date.now();
    const first = await runCycle({ directory, adapter, now: start });
    assert.equal(first.outcome, 'failed');
    assert.ok(await readJson(path.join(directory, 'pending-cycle.json')));
    adapter.saveName = save;
    assert.equal((await runCycle({ directory, adapter, now: Date.parse(first.nextEligibleAt) })).outcome, 'restored');
    assert.equal(adapter.name, 'Original');
    assert.ok(adapter.writes.filter(value => value === 'Original.').length <= 1);
  }));
}

test('conflicting user edits are never overwritten and journal is retained', async () => fixture(async directory => {
  const journal = { ...createCycle('Original'), phase: 'temporary-submit-intent' };
  await writeJson(path.join(directory, 'pending-cycle.json'), journal);
  const adapter = browser('User edited');
  assert.equal((await runCycle({ directory, adapter })).outcome, 'failed');
  assert.deepEqual(adapter.writes, []);
  assert.deepEqual(await readJson(path.join(directory, 'pending-cycle.json')), journal);
  const state = await readJson(path.join(directory, 'state.json'));
  assert.ok(!JSON.stringify(state).includes('User edited'));
}));

test('challenge or unavailable page retains recovery and does not bypass it', async () => fixture(async directory => {
  await writeJson(path.join(directory, 'pending-cycle.json'), createCycle('Original'));
  const adapter = { async readName() { throw new Error('Sensitive name in upstream error'); }, async saveName() { assert.fail('No write expected'); } };
  assert.equal((await runCycle({ directory, adapter })).outcome, 'failed');
  assert.ok(await readJson(path.join(directory, 'pending-cycle.json')));
  assert.ok(!JSON.stringify(await readJson(path.join(directory, 'state.json'))).includes('Sensitive name'));
}));

test('recover-only is a no-op without journal, and locks reject concurrent work', async () => fixture(async directory => {
  const adapter = browser('Original');
  assert.equal((await runCycle({ directory, adapter, recoverOnly: true })).outcome, 'nothing-to-recover');
  assert.equal(adapter.reads, 0);
  const release = await acquireLock(directory);
  await assert.rejects(runCycle({ directory, adapter }), { code: 'EEXIST' });
  assert.equal(adapter.reads, 0);
  await release();
}));

test('corrupt journals fail closed without browser access', async () => fixture(async directory => {
  await fs.writeFile(path.join(directory, 'pending-cycle.json'), '{broken');
  const adapter = browser('Original');
  await assert.rejects(runCycle({ directory, adapter }));
  assert.equal(adapter.reads, 0);
  assert.equal(await fs.readFile(path.join(directory, 'pending-cycle.json'), 'utf8'), '{broken');
}));
