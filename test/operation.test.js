import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson, acquireLock } from '../src/core.js';
import { createCycle, runCycle } from '../src/cycle.js';
import { configurationId, verifyDryRun } from '../src/verification.js';
import { activationReadiness, automationReadiness, operationStatus } from '../src/operation.js';
import { runScheduledTick, acquireRunnerLock } from '../src/scheduler.js';
import { startDashboard } from '../src/dashboard.js';
import { WorkflowError } from '../src/errors.js';
import { chromium } from 'playwright';
import { accountContext, readBindingFingerprint, verifyAccountIdentity } from '../src/accounts.js';
import { holdBatch, openBatch, readBatch, writeBatch } from '../src/batch.js';
import { reserveAttempt } from '../src/budget.js';
import { readWorkerStatus, workerStatusWriter } from '../src/worker-status.js';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const start = Date.parse('2026-11-23T04:50:00Z');
const taskStatus = async () => ({ state: 'not-installed', running: false });
async function fixture(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'operation-test-'));
  const directory = path.join(root, '.local');
  await fs.mkdir(directory);
  await fs.cp(path.join(sourceRoot, 'web'), path.join(root, 'web'), { recursive: true });
  const config = { profileUrl: 'https://www.naukri.com/mnjuser/profile', minimumIntervalMinutes: 60,
    timeoutMs: 1000, headless: true, enabled: false, permissionConfirmed: true, unattendedConfirmed: true,
    selectors: { edit: '#edit', editor: '#editor', name: '#name', close: '.close', save: '.save', success: '#success', challenge: '#challenge', validationError: '#validation' } };
  const configFile = path.join(root, 'config.local.json');
  const saveConfig = async changes => { Object.assign(config, changes); await writeJson(configFile, config); };
  await saveConfig({});
  await writeJson(path.join(directory, 'validation.json'), { version: 1, checks: Object.fromEntries(['visibleDryRun', 'backgroundDryRun', 'supervisedCycle'].map(kind => [kind, { configurationId: configurationId(config), status: 'passed', at: new Date(start).toISOString(), ...(kind === 'supervisedCycle' ? { headless: true } : {}) }])) });
  const model = { name: 'Private Name', reads: 0, saves: [], closes: 0 };
  const createAdapter = () => ({
    async readName() { model.reads++; return model.name; },
    async saveName(expected, next) { assert.equal(model.name, expected); model.name = next; model.saves.push(next); },
    async close() { model.closes++; }
  });
  const options = { root, directory, createAdapter, now: start, intervalMs: () => 2100000 };
  try { await fn({ root, directory, config, configFile, saveConfig, model, options }); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      let raw = '';
      res.setEncoding('utf8'); res.on('data', chunk => { raw += chunk; });
      res.on('end', () => { let data; try { data = JSON.parse(raw); } catch { data = raw; } resolve({ status: res.statusCode, headers: res.headers, data }); });
    });
    req.on('error', reject); req.end(body);
  });
}

test('automation requires valid configuration and explicit site permission', async () => fixture(async ({ directory, config }) => {
  assert.equal((await automationReadiness(directory, config)).ready, true);
  for (const invalid of [{ ...config, permissionConfirmed: false }, { ...config, timeoutMs: 0 }, { ...config, headless: false }, { ...config, timeoutMs: 2000 }]) {
    assert.equal((await automationReadiness(directory, invalid)).ready, false);
  }
}));

test('worker heartbeat reports redacted waits and avoids repeating writes every tick', async () => fixture(async ({ directory }) => {
  let now = start;
  const report = workerStatusWriter(directory, () => now);
  await report({ outcome: 'skipped', reason: 'migration-cooldown', privateValue: 'never persist' });
  const file = path.join(directory, 'worker-status.json');
  assert.deepEqual(await readJson(file), { at: start, code: 'migration-cooldown' });
  now += 15000;
  await report({ outcome: 'skipped', reason: 'migration-cooldown' });
  assert.equal((await readJson(file)).at, start);
  await report({ outcome: 'skipped', reason: 'task-unavailable' });
  assert.equal((await readWorkerStatus(directory)).at, new Date(now).toISOString());
  assert.match((await readWorkerStatus(directory)).message, /Windows Task Scheduler/);
  const nextEligibleAt = new Date(now + 60000).toISOString();
  await report({ outcome: 'skipped', reason: 'attempt-spacing', nextEligibleAt });
  assert.equal((await readWorkerStatus(directory)).nextAt, nextEligibleAt);
}));

async function enableBoth(directory, config, saveConfig) {
  await saveConfig({ enabled: true, accounts: { sister: { enabled: true, permissionConfirmed: true } } });
  const sister = accountContext(directory, config, 'sister');
  await fs.mkdir(sister.directory, { recursive: true });
  await writeJson(path.join(sister.directory, 'validation.json'), await readJson(path.join(directory, 'validation.json')));
}

test('dual activation requires distinct bindings and current validation in both slots', async () => fixture(async ({ directory, config, saveConfig }) => {
  await saveConfig({ selectors: { ...config.selectors, identity: '#identity' } });
  const evidence = await readJson(path.join(directory, 'validation.json'));
  for (const check of Object.values(evidence.checks)) check.configurationId = configurationId(config);
  await writeJson(path.join(directory, 'validation.json'), evidence);
  await enableBoth(directory, config, saveConfig);
  assert.equal((await activationReadiness(directory, config)).ready, false);
  await verifyAccountIdentity(accountContext(directory, config), 'fixture-primary', { bind: true });
  const sister = accountContext(directory, config, 'sister');
  await verifyAccountIdentity(sister, 'fixture-sister', { bind: true });
  assert.equal((await activationReadiness(directory, config)).ready, false, 'legacy evidence cannot certify bound accounts');
  for (const slot of ['primary', 'sister']) {
    const account = accountContext(directory, config, slot);
    const file = path.join(account.directory, 'validation.json');
    const report = await readJson(file);
    for (const check of Object.values(report.checks)) check.fingerprint = await readBindingFingerprint(account.directory);
    await writeJson(file, report);
  }
  assert.equal((await activationReadiness(directory, config)).ready, true);
  await saveConfig({ accounts: { sister: { ...config.accounts.sister, headless: false } } });
  assert.equal((await activationReadiness(directory, config)).ready, false);
  await saveConfig({ accounts: { sister: { ...config.accounts.sister, headless: true } } });
  await fs.unlink(path.join(sister.directory, 'identity.json'));
  await verifyAccountIdentity(sister, 'replacement-sister', { bind: true });
  assert.equal((await activationReadiness(directory, config)).ready, false, 'a replacement identity needs its own evidence');
}));

test('enabling sister during a primary-only reservation requires a new batch tick', async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
  await saveConfig({ enabled: true });
  let switched = false;
  const result = await runScheduledTick({ ...options, canRun: async () => {
    switched = true;
    await enableBoth(directory, config, saveConfig);
    return true;
  } });
  assert.equal(switched, true);
  assert.equal(result.outcome, 'skipped');
  assert.equal(model.reads, 0);
  assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
  assert.equal((await runScheduledTick(options)).account, 'primary');
  assert.deepEqual(Object.keys((await readBatch(directory)).window.members), ['primary', 'sister']);
}));

test('shared worker gives each account its turn and spaces the four attempts', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const names = { primary: 'Primary', sister: 'Sister' };
  const saves = [];
  const failures = { primary: 2, sister: 1 };
  const tick = (now, canRun) => runScheduledTick({ ...options, now, canRun, intervalMs: () => 1500000,
    createAdapter: (_, { slot }) => ({
      async readName() {
        if (failures[slot]-- > 0) throw new WorkflowError('offline', true);
        return names[slot];
      },
      async saveName(expected, next) { assert.equal(names[slot], expected); names[slot] = next; saves.push(slot); },
      async close() {}
    })
  });
  assert.equal((await tick(start)).account, 'primary');
  let next = (await readBatch(directory)).nextAttemptAt;
  assert.equal((await tick(next - 1)).reason, 'attempt-spacing');
  assert.equal((await tick(next, async () => false)).outcome, 'skipped');
  assert.equal((await tick(next)).account, 'primary');
  next = (await readBatch(directory)).nextAttemptAt;
  assert.equal((await tick(next - 1)).reason, 'attempt-spacing');
  assert.equal((await tick(next)).account, 'sister');
  next = (await readBatch(directory)).nextAttemptAt;
  assert.equal((await tick(next - 1)).reason, 'attempt-spacing');
  assert.equal((await tick(next)).account, 'sister');
  assert.equal((await tick(next + 120000)).outcome, 'skipped');
  assert.deepEqual(saves, ['sister', 'sister']);
  assert.equal((await readBatch(directory)).window.nextAt, start + 1500000);
  assert.equal((await tick(start + 1500000)).account, 'primary');
}));

test('site restriction holds both accounts across worker ticks', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const launches = [];
  const createAdapter = (_, { slot }) => ({
    async readName() { launches.push(slot); throw new WorkflowError('access-restricted'); },
    async close() {}
  });
  assert.equal((await runScheduledTick({ ...options, createAdapter })).reason, 'access-restricted');
  assert.equal((await runScheduledTick({ ...options, createAdapter, now: start + 3600000 })).reason, 'shared-hold');
  const sister = accountContext(directory, config, 'sister');
  const manual = await runCycle({ directory: sister.directory, shared: directory, adapter: createAdapter(null, sister) });
  assert.equal(manual.reason, 'shared-hold');
  assert.equal(await readJson(path.join(sister.directory, 'budget.json'), null), null);
  assert.deepEqual(launches, ['primary']);
}));

test('maintenance holds both accounts until the deadline and resumes automatically', async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
  await enableBoth(directory, config, saveConfig);
  const deadline = start + 120000;
  let maintenance = true;
  const tick = now => runScheduledTick({ ...options, now,
    createAdapter: () => maintenance ? {
      async readName() { const error = new WorkflowError('site-maintenance', true); error.retryAt = deadline; throw error; },
      async close() {}
    } : options.createAdapter()
  });
  assert.equal((await tick(start)).reason, 'site-maintenance');
  assert.equal((await tick(deadline - 1)).reason, 'maintenance-wait');
  maintenance = false;
  assert.equal((await tick(deadline)).outcome, 'restored');
  assert.equal((await readBatch(directory)).hold, null);
  assert.deepEqual(model.saves, ['Private Name.', 'Private Name']);
}));

test('browser-close recovery requires confirmed exit and cannot clear an access restriction', async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
  await enableBoth(directory, config, saveConfig);
  await holdBatch(directory, 'browser-close-unconfirmed');
  assert.equal((await runScheduledTick({ ...options, browsersClosed: async () => false })).reason, 'shared-hold');
  assert.equal(model.reads, 0);
  assert.equal((await runScheduledTick({ ...options, browsersClosed: async () => true })).outcome, 'restored');
  await holdBatch(directory, 'access-restricted');
  await holdBatch(directory, 'browser-close-unconfirmed');
  assert.equal((await readBatch(directory)).hold.reason, 'access-restricted');
  assert.equal((await runScheduledTick({ ...options, now: start + 3600000, browsersClosed: async () => true })).reason, 'shared-hold');
}));

test('a durable access restriction survives a failed hold write and a subsequent browser-close failure', async () => fixture(async ({ root, directory, config, saveConfig, options, model }) => {
  await enableBoth(directory, config, saveConfig);
  const deadline = start + 600000;
  const first = await runScheduledTick({ ...options, createAdapter: () => ({
    async readName() { const error = new WorkflowError('access-restricted'); error.retryAt = deadline; throw error; },
    async close() { throw new WorkflowError('browser-close-unconfirmed'); }
  }) });
  assert.equal(first.reason, 'browser-close-unconfirmed');
  const hold = (await readBatch(directory)).hold;
  assert.equal(hold.reason, 'access-restricted');
  assert.equal(hold.browserExitRequired, true);
  assert.equal(hold.retryAt, deadline);
  assert.equal((await runScheduledTick({ ...options, now: start + 61000, browsersClosed: async () => true })).reason, 'shared-hold');
  assert.equal((await runScheduledTick({ ...options, now: deadline, browsersClosed: async () => true })).reason, 'shared-hold');
  assert.equal(model.reads, 0);
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null, browsersClosed: async () => true });
  try {
    const { data } = await request(`${dashboard.url}/api/status`);
    const response = await request(`${dashboard.url}/api/resume`, { method: 'POST',
      headers: { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.token },
      body: JSON.stringify({ confirmed: true, holdAt: data.hold.at }) });
    assert.equal(response.status, 200);
    assert.equal((await readBatch(directory)).hold, null);
    assert.equal((await runScheduledTick({ ...options, now: deadline })).account, 'sister');
    const next = (await readBatch(directory)).window.nextAt;
    const newRestriction = await runScheduledTick({ ...options, now: next, createAdapter: () => ({
      async readName() { throw new WorkflowError('access-restricted'); }, async close() {}
    }) });
    assert.equal(newRestriction.reason, 'access-restricted');
    assert.equal((await readBatch(directory)).hold.reason, 'access-restricted');
  } finally { await dashboard.close(); }
}));

test('browser-close recovery preserves the inter-account delay even for an attention member', async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
  await enableBoth(directory, config, saveConfig);
  const first = await runScheduledTick({ ...options, createAdapter: () => ({
    async readName() { throw new WorkflowError('offline', true); },
    async close() { throw new WorkflowError('browser-close-unconfirmed'); }
  }) });
  assert.equal(first.reason, 'browser-close-unconfirmed');
  const early = await runScheduledTick({ ...options, now: start + 10000, browsersClosed: async () => true });
  assert.equal(early.reason, 'attempt-spacing');
  assert.equal(model.reads, 0);
  assert.equal((await runScheduledTick({ ...options, now: Date.parse(early.nextEligibleAt), browsersClosed: async () => true })).account, 'sister');
}));

for (const dual of [false, true]) {
  test(`a missing maintenance hold is reconstructed from the ${dual ? 'shared' : 'single'} account budget`, async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
    if (dual) await enableBoth(directory, config, saveConfig);
    else await saveConfig({ enabled: true });
    const deadline = start + 600000;
    let window;
    if (dual) {
      const batch = openBatch(await readBatch(directory), { now: start, includeSister: true, intervalMs: () => 2100000 });
      window = batch.window;
      const { budget, attempt } = reserveAttempt(null, { now: start, minimumIntervalMinutes: 60, action: 'cycle', batchWindow: window });
      Object.assign(attempt, { outcome: 'failed', reason: 'site-maintenance', failedAt: new Date(start).toISOString(), retryAt: deadline });
      window.members.primary = { state: 'reserved', attemptId: attempt.id };
      await writeBatch(directory, batch);
      await writeJson(path.join(directory, 'budget.json'), budget);
    } else {
      const first = await runScheduledTick({ ...options, createAdapter: () => ({
        async readName() { const error = new WorkflowError('site-maintenance', true); error.retryAt = deadline; throw error; },
        async close() {}
      }) });
      assert.equal(first.reason, 'site-maintenance');
    }
    assert.equal((await runScheduledTick({ ...options, now: start + 61000 })).reason, 'maintenance-wait');
    assert.equal(model.reads, 0);
    assert.equal((await runScheduledTick({ ...options, now: deadline - 1 })).reason, 'maintenance-wait');
    assert.equal((await runScheduledTick({ ...options, now: deadline })).outcome, 'restored');
    assert.equal((await readBatch(directory)).hold, null);
  }));
}

test('expired maintenance is cleared while Off without profile edits and permits read-only validation', async () => fixture(async ({ directory, config, options, model }) => {
  const batch = await readBatch(directory);
  batch.hold = { reason: 'site-maintenance', at: start - 120000, retryAt: start - 60000 };
  await writeBatch(directory, batch);
  assert.equal((await runScheduledTick(options)).reason, 'workflow-off');
  assert.equal(model.reads, 0);
  assert.equal((await readBatch(directory)).hold, null);
  // Also support verification when no Windows worker is available to clear the
  // elapsed hold first.
  await writeBatch(directory, batch);
  const result = await verifyDryRun({ directory, config, adapter: {
    async dryRun() { return { outcome: 'dry-run-passed' }; }, async close() {}
  }, readConfig: async () => config });
  assert.equal(result.outcome, 'passed');
  assert.equal((await readBatch(directory)).hold, null);
}));

test('a closed or uninspectable browser is rechecked only in a new shared window', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const launches = [];
  let unavailable = true;
  const tick = now => runScheduledTick({ ...options, now, intervalMs: () => 1500000,
    createAdapter: (_, { slot }) => {
      launches.push(slot);
      return unavailable && slot === 'primary' ? {
        async readName() { throw new WorkflowError('security-state-unavailable'); }, async close() {}
      } : options.createAdapter();
    }
  });
  assert.equal((await tick(start)).retryable, false);
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  unavailable = false;
  assert.equal((await tick(start + 1500000)).account, 'primary');
  assert.deepEqual(launches, ['primary', 'sister', 'primary']);
}));

test('a confirmed login challenge remains blocked across single-account windows', async () => fixture(async ({ saveConfig, options, model }) => {
  await saveConfig({ enabled: true });
  const first = await runScheduledTick({ ...options, createAdapter: () => ({
    async readName() { throw new WorkflowError('authentication-required'); }, async close() {}
  }) });
  assert.equal(first.retryable, false);
  assert.equal((await runScheduledTick({ ...options, now: start + 3600000 })).reason, 'account-attention');
  assert.equal(model.reads, 0);
}));

test('a legacy blocked editor timeout resumes pending restoration in the next shared window', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const names = { primary: 'Primary', sister: 'Sister' };
  const saves = [];
  let unavailable = true;
  const tick = now => runScheduledTick({ ...options, now, intervalMs: () => 1500000,
    createAdapter: (_, { slot }) => ({
      async readName() { return names[slot]; },
      async saveName(expected, next) {
        assert.equal(names[slot], expected);
        if (slot === 'primary' && next === 'Primary' && unavailable) throw new WorkflowError('editor-unavailable');
        names[slot] = next;
        saves.push([slot, next]);
      },
      async close() {}
    })
  });
  const first = await tick(start);
  assert.equal(first.retryable, true);
  const budgetFile = path.join(directory, 'budget.json');
  const journalFile = path.join(directory, 'pending-cycle.json');
  const journal = await readJson(journalFile);
  assert.equal(journal.phase, 'restore-submit-intent');
  const budget = await readJson(budgetFile);
  await writeJson(budgetFile, { ...budget, blocked: true });
  const next = (await readBatch(directory)).nextAttemptAt;
  assert.equal((await tick(next)).account, 'sister');
  assert.deepEqual(await readJson(journalFile), journal);
  unavailable = false;
  const recovered = await tick(start + 1500000);
  assert.equal(recovered.account, 'primary');
  assert.equal(recovered.outcome, 'restored');
  assert.equal(await readJson(journalFile, null), null);
  assert.deepEqual(saves.filter(([slot]) => slot === 'primary'), [['primary', 'Primary.'], ['primary', 'Primary']]);
}));

test('a sister login challenge preserves her recovery while primary remains eligible', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const sister = accountContext(directory, config, 'sister');
  const pending = { ...createCycle('Sister'), phase: 'temporary-submit-intent' };
  await writeJson(path.join(sister.directory, 'pending-cycle.json'), pending);
  const launches = [];
  const names = { primary: 'Primary', sister: 'Sister.' };
  const createAdapter = (_, { slot }) => ({
    async readName() {
      launches.push(slot);
      if (slot === 'sister') throw new WorkflowError('authentication-required');
      return names[slot];
    },
    async saveName(expected, next) { assert.equal(names[slot], expected); names[slot] = next; },
    async close() {}
  });
  const tick = now => runScheduledTick({ ...options, now, createAdapter, intervalMs: () => 1500000 });
  assert.equal((await tick(start)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  assert.equal((await tick(start + 1500000)).account, 'primary');
  assert.equal(launches.filter(slot => slot === 'sister').length, 1);
  assert.deepEqual(await readJson(path.join(sister.directory, 'pending-cycle.json')), pending);
  await tick((await readBatch(directory)).nextAttemptAt);
  assert.equal((await readBatch(directory)).window.members.sister.state, 'attention');
}));

test('migration preserves a primary cooldown and rollback preserves the sister state files', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await saveConfig({ enabled: true });
  assert.equal((await runScheduledTick(options)).outcome, 'restored');
  const legacy = await readJson(path.join(directory, 'budget.json'));
  assert.equal(legacy.batchId, undefined);
  await enableBoth(directory, config, saveConfig);
  const sister = accountContext(directory, config, 'sister');
  const tick = now => runScheduledTick({ ...options, now, createAdapter: options.createAdapter });
  const next = start + legacy.intervalMs;
  assert.equal((await tick(next - 1)).reason, 'migration-cooldown');
  assert.equal((await tick(next)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  assert.ok((await readBatch(directory)).lastBatchCompletedAt);
  const sisterBudget = await readJson(path.join(sister.directory, 'budget.json'));
  await saveConfig({ accounts: { sister: { ...config.accounts.sister, enabled: false } } });
  assert.equal((await tick(next + 2100000)).account, 'primary');
  assert.deepEqual(await readJson(path.join(sister.directory, 'budget.json')), sisterBudget);
  assert.deepEqual(Object.keys((await readBatch(directory)).window.members), ['primary']);
}));

test('migration honors 60 seconds after the last legacy failure', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const failedAt = start - 10000;
  const timestamp = value => new Date(value).toISOString();
  await writeJson(path.join(directory, 'budget.json'), {
    version: 1, startedAt: timestamp(start - 3660000), intervalMs: 3600000, cycleId: 'legacy',
    closed: false, blocked: false,
    attempts: [0, 1].map(index => ({
      id: 'legacy-' + index, startedAt: timestamp(start - 3660000 + index * 60000),
      failedAt: timestamp(index ? failedAt : start - 3660000), action: 'cycle', outcome: 'failed'
    }))
  });
  assert.equal((await runScheduledTick(options)).reason, 'migration-cooldown');
  const next = await runScheduledTick({ ...options, now: failedAt + 60000 });
  assert.equal(next.account, 'primary');
}));

test('a failed history write cannot hand off to sister before a retry is decided', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const history = path.join(directory, 'history.jsonl');
  const backup = path.join(directory, 'history.snapshot');
  const launched = [];
  let inject = true;
  const createAdapter = (settings, account) => {
    const adapter = options.createAdapter(settings, account);
    return {
      ...adapter,
      async readName() {
        launched.push(account.slot);
        if (inject && account.slot === 'primary') {
          inject = false;
          await fs.rename(history, backup);
          await fs.mkdir(history);
          throw new WorkflowError('offline', true);
        }
        return adapter.readName();
      }
    };
  };
  const tick = now => runScheduledTick({ ...options, createAdapter, now });
  assert.equal((await tick(start)).reason, 'attempt-state-reconciliation');
  await fs.rmdir(history);
  await fs.rename(backup, history);
  const budget = await readJson(path.join(directory, 'budget.json'));
  const retryAt = Date.parse(budget.attempts[0].failedAt) + 60000;
  assert.equal((await tick(retryAt - 1)).reason, 'attempt-spacing');
  assert.deepEqual(launched, ['primary']);
  assert.equal((await tick(retryAt)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
}));

test('a finished minute test on primary does not delay sister', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  await writeJson(path.join(directory, 'minute-test.json'), {
    version: 1, id: 'finished-test', status: 'completed', startedAt: new Date(start - 120000).toISOString(),
    expiresAt: new Date(start + 180000).toISOString(), lastAttemptAt: new Date(start - 5000).toISOString(),
    cyclesStarted: 2, cyclesCompleted: 2
  });
  const result = await runScheduledTick(options);
  assert.equal(result.account, 'sister');
  assert.equal((await readBatch(directory)).window.members.primary.state, 'skipped');
}));

test('post-sign-in tick preserves completed budgets and runs both accounts in the next window', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const tick = now => runScheduledTick({ ...options, now });
  assert.equal((await tick(start)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  const previous = await readBatch(directory);
  const signIn = previous.nextAttemptAt + 1000;
  await writeJson(path.join(directory, 'windows-session.json'), { at: new Date(signIn).toISOString() });
  assert.equal((await tick(signIn)).outcome, 'skipped');
  assert.equal((await readBatch(directory)).window.id, previous.window.id);
  assert.equal((await tick(previous.window.nextAt)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  assert.equal((await readBatch(directory)).window.members.sister.state, 'completed');
}));

test('restart reconciles a reservation persisted before its shared record and restores only', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const batch = openBatch(await readBatch(directory), { now: start, includeSister: true, intervalMs: () => 1500000 });
  await writeBatch(directory, batch);
  const cycle = createCycle('Primary');
  const { budget } = reserveAttempt(null, {
    now: start, minimumIntervalMinutes: 60, cycleId: cycle.id, action: 'cycle', batchWindow: batch.window
  });
  await writeJson(path.join(directory, 'budget.json'), budget);
  await writeJson(path.join(directory, 'pending-cycle.json'), { ...cycle, phase: 'temporary-submit-intent' });
  const names = { primary: 'Primary.', sister: 'Sister' };
  const saves = [];
  const tick = now => runScheduledTick({ ...options, now, createAdapter: (_, { slot }) => ({
    async readName() { return names[slot]; },
    async saveName(expected, next) { assert.equal(names[slot], expected); names[slot] = next; saves.push([slot, next]); },
    async close() {}
  }) });
  assert.equal((await tick(start + 1000)).outcome, 'skipped');
  const interrupted = await readJson(path.join(directory, 'budget.json'));
  const retryAt = Date.parse(interrupted.attempts[0].failedAt) + 60000;
  assert.equal(interrupted.attempts[0].reason, 'process-interrupted');
  assert.equal((await tick(retryAt - 1)).outcome, 'skipped');
  assert.equal((await tick(retryAt)).account, 'primary');
  assert.equal((await tick((await readBatch(directory)).nextAttemptAt)).account, 'sister');
  assert.deepEqual(saves, [['primary', 'Primary'], ['sister', 'Sister.'], ['sister', 'Sister']]);
  assert.equal((await readBatch(directory)).window.members.primary.state, 'completed');
}));

test('unconfirmed browser close creates a shared hold and stops the next account', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const createAdapter = (_, { slot }) => {
    assert.equal(slot, 'primary');
    return {
      async readName() { throw new WorkflowError('offline', true); },
      async close() { throw new WorkflowError('browser-close-unconfirmed'); }
    };
  };
  assert.equal((await runScheduledTick({ ...options, createAdapter })).reason, 'browser-close-unconfirmed');
  assert.equal((await runScheduledTick({ ...options, createAdapter, browsersClosed: async () => false })).reason, 'shared-hold');
}));

test('an interrupted final primary attempt cannot start sister in the reconciliation tick', async () => fixture(async ({ directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  const batch = openBatch(await readBatch(directory), { now: start, includeSister: true, intervalMs: () => 1500000 });
  const first = reserveAttempt(null, { now: start, minimumIntervalMinutes: 60, action: 'cycle', batchWindow: batch.window });
  first.attempt.outcome = 'failed';
  first.attempt.failedAt = new Date(start).toISOString();
  const retry = reserveAttempt(first.budget, { now: start + 60000, minimumIntervalMinutes: 60, action: 'cycle', batchWindow: batch.window });
  batch.window.members.primary = { state: 'reserved', attemptId: retry.attempt.id };
  await writeBatch(directory, batch);
  await writeJson(path.join(directory, 'budget.json'), retry.budget);
  const resumed = start + 70000;
  const tick = now => runScheduledTick({ ...options, now });
  assert.equal((await tick(resumed)).outcome, 'skipped');
  const budget = await readJson(path.join(directory, 'budget.json'));
  const next = Date.parse(budget.attempts.at(-1).failedAt) + 60000;
  assert.equal((await tick(next - 1)).reason, 'attempt-spacing');
  assert.equal((await tick(next)).account, 'sister');
}));

test('an expired batch reconciles an interrupted slot before starting a new batch', async () => fixture(async ({ directory, config, saveConfig, options, model }) => {
  await enableBoth(directory, config, saveConfig);
  const batch = openBatch(await readBatch(directory), { now: start, includeSister: true, intervalMs: () => 1500000 });
  const sister = accountContext(directory, config, 'sister');
  const { budget, attempt } = reserveAttempt(null, {
    now: batch.window.nextAt - 1000, minimumIntervalMinutes: 60, action: 'cycle', batchWindow: batch.window
  });
  batch.window.members.primary = { state: 'completed' };
  batch.window.members.sister = { state: 'reserved', attemptId: attempt.id };
  await writeBatch(directory, batch);
  await writeJson(path.join(sister.directory, 'budget.json'), budget);
  const now = batch.window.nextAt + 1000;
  assert.equal((await runScheduledTick({ ...options, now })).outcome, 'skipped');
  assert.equal(model.reads, 0);
  assert.equal((await readBatch(directory)).window.id, batch.window.id);
  const reconciled = (await readJson(path.join(sister.directory, 'budget.json'))).attempts.at(-1);
  assert.equal(reconciled.reason, 'process-interrupted');
  const next = Date.parse(reconciled.failedAt) + 60000;
  assert.equal((await runScheduledTick({ ...options, now: next - 1 })).reason, 'attempt-spacing');
  assert.equal((await runScheduledTick({ ...options, now: next })).account, 'primary');
}));

test('dashboard isolates account status and protects resume without resetting the batch', async () => fixture(async ({ root, directory, config, saveConfig }) => {
  await enableBoth(directory, config, saveConfig);
  const sister = accountContext(directory, config, 'sister');
  await fs.writeFile(path.join(sister.directory, 'budget.json'), 'invalid');
  const batch = openBatch(await readBatch(directory), { now: start, includeSister: true, intervalMs: () => 1500000 });
  batch.hold = { reason: 'access-restricted', at: start, retryAt: Date.now() + 60000 };
  await writeBatch(directory, batch);
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  try {
    const { data } = await request(`${dashboard.url}/api/status`);
    assert.equal(data.accounts.primary.localStateValid, true);
    assert.equal(data.accounts.sister.localStateValid, false);
    assert.equal(data.nextBatchAt, new Date(batch.window.nextAt).toISOString());
    assert.equal((await request(`${dashboard.url}/api/activity?account=sister&before=primary:10`)).status, 400);
    const body = JSON.stringify({ confirmed: true, holdAt: start });
    const headers = { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.token };
    const resume = overrides => request(`${dashboard.url}/api/resume`, { method: 'POST', body, headers: { ...headers, ...overrides } });
    assert.equal((await resume({ 'X-CSRF-Token': 'bad' })).status, 403);
    assert.equal((await resume()).status, 409);
    await writeBatch(directory, { ...batch, hold: { reason: 'access-restricted', at: start } });
    assert.equal((await resume()).status, 200);
    assert.deepEqual(await readBatch(directory), { ...batch, hold: null });
    assert.equal((await request(`${dashboard.url}/api/status`)).data.enabled, true);
  } finally { await dashboard.close(); }
}));

test('dashboard shows both accounts and a saved timer applies to the next batch only', async () => fixture(async ({ root, directory, config, saveConfig, options }) => {
  await enableBoth(directory, config, saveConfig);
  await saveConfig({ accountLabel: 'Account A', accounts: { sister: { ...config.accounts.sister, label: 'Account B' } } });
  await runScheduledTick(options);
  const before = await readBatch(directory);
  const accessKey = 'fixture-dashboard-secret';
  const authorization = { Authorization: `Bearer ${accessKey}` };
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    assert.equal((await request(`${dashboard.url}/api/status`)).status, 401);
    assert.equal((await request(`${dashboard.url}/api/activity`)).status, 401);
    await page.goto(dashboard.privateUrl);
    const cards = page.locator('#account-overview article');
    await cards.nth(1).waitFor({ state: 'visible' });
    assert.deepEqual(await cards.locator('h3').allTextContents(), ['Account A’s dashboard', 'Account B’s dashboard']);
    assert.deepEqual(await cards.first().locator('dt').allTextContents(),
      ['Completed today', 'Completed all time', 'Failed attempts today', 'Failed attempts all time']);
    await page.locator('#activity tr').first().waitFor({ state: 'visible' });
    await page.route('**/api/activity?account=sister', route => route.fulfill({ status: 503 }));
    await page.locator('#account-select').selectOption('sister');
    await page.locator('#activity-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#activity tr').count(), 0);
    const { data } = await request(`${dashboard.url}/api/status`, { headers: authorization });
    assert.equal(data.scheduleTargetMinutes, 30);
    const change = (minutes, token) => request(`${dashboard.url}/api/schedule`, {
      method: 'POST', headers: { ...authorization, Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify({ minutes })
    });
    assert.equal((await change(60, 'invalid')).status, 403);
    assert.equal((await change(4, data.token)).status, 400);
    assert.equal((await change(5, data.token)).status, 200);
    await runScheduledTick({ ...options, now: before.window.nextAt, intervalMs: undefined });
    const short = await readBatch(directory);
    assert.ok(short.window.nextAt - short.window.startedAt >= 300000 && short.window.nextAt - short.window.startedAt <= 600000);
    await page.locator('#schedule-minutes').fill('60');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/schedule') && response.request().method() === 'POST');
    await page.locator('#save-schedule').click();
    assert.equal((await saved).status(), 200);
    assert.equal(await page.locator('#schedule-range').textContent(), '55–65 minutes. Applies to the next window.');
    assert.deepEqual(await readBatch(directory), short);
    await runScheduledTick({ ...options, now: short.window.nextAt, intervalMs: undefined });
    const { window } = await readBatch(directory);
    assert.notEqual(window.id, before.window.id);
    assert.ok(window.nextAt - window.startedAt >= 3300000 && window.nextAt - window.startedAt <= 3900000);
  } finally {
    await browser.close();
    await dashboard.close();
  }
}));

test('scheduler reclaims runner and workflow locks left by an exited process', async () => fixture(async ({ directory, options, saveConfig }) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  await once(child, 'exit');
  const runner = path.join(directory, 'runner');
  await fs.mkdir(runner);
  for (const folder of [directory, runner]) await writeJson(path.join(folder, 'run.lock'), { pid: child.pid });
  const release = await acquireRunnerLock(directory);
  try {
    await saveConfig({ enabled: true });
    assert.equal((await runScheduledTick(options)).outcome, 'restored');
  } finally { await release(); }
}));

test('Off prevents reservation; cooldown and sleep/resume do not replay missed hours', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  assert.equal((await runScheduledTick(options)).reason, 'workflow-off');
  assert.equal(model.reads, 0);
  assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
  await saveConfig({ enabled: true });
  assert.equal((await runScheduledTick(options)).outcome, 'restored');
  assert.equal(model.saves.length, 2);
  assert.equal((await runScheduledTick({ ...options, now: start + 1800000 })).outcome, 'skipped');
  assert.equal(model.saves.length, 2);
  assert.equal((await runScheduledTick({ ...options, now: start + 10 * 3600000 })).outcome, 'restored');
  assert.equal(model.saves.length, 4);
  assert.equal((await runScheduledTick({ ...options, now: start + 10 * 3600000 + 15000 })).outcome, 'skipped');
  assert.equal(model.saves.length, 4);
}));

test('scheduled recovery restores only, and turning Off cancels a waiting retry', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  await saveConfig({ enabled: true });
  await writeJson(path.join(directory, 'pending-cycle.json'), { ...createCycle('Private Name'), phase: 'temporary-submit-intent' });
  model.name = 'Private Name.';
  assert.equal((await runScheduledTick(options)).outcome, 'restored');
  assert.deepEqual(model.saves, ['Private Name']);
  assert.equal((await operationStatus({ ...options, taskStatus, now: start })).completedTotal, 1);
  const failOptions = { ...options, now: start + 3600000, createAdapter: () => ({ readName: async () => { model.reads++; throw new WorkflowError('offline', true); }, close: async () => {} }) };
  assert.equal((await runScheduledTick(failOptions)).outcome, 'failed');
  await saveConfig({ enabled: false });
  const before = model.reads;
  assert.equal((await runScheduledTick({ ...failOptions, now: start + 3661000 })).reason, 'workflow-off');
  assert.equal(model.reads, before);
  assert.equal((await readJson(path.join(directory, 'budget.json'))).attempts.length, 1);
}));

test('scheduled transient failures get one delayed retry and no third attempt', async () => fixture(async ({ directory, options, saveConfig }) => {
  await saveConfig({ enabled: true });
  let reads = 0;
  const failing = { ...options, createAdapter: () => ({ readName: async () => { reads++; throw new WorkflowError('offline', true); }, close: async () => {} }) };
  assert.equal((await runScheduledTick(failing)).outcome, 'failed');
  assert.equal((await runScheduledTick({ ...failing, now: start + 59000 })).outcome, 'skipped');
  assert.equal((await runScheduledTick({ ...failing, now: start + 61000 })).outcome, 'failed');
  assert.equal((await runScheduledTick({ ...failing, now: start + 120000 })).outcome, 'skipped');
  assert.equal(reads, 2);
  assert.equal((await readJson(path.join(directory, 'budget.json'))).attempts.length, 2);
}));

test('sign-in and wake each start a fresh cycle and the next interval is persisted at second precision', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  await saveConfig({ enabled: true });
  const marker = path.join(directory, 'windows-session.json');
  for (const now of [start, start + 600000]) {
    await writeJson(marker, { at: new Date(now).toISOString() });
    assert.equal((await runScheduledTick({ ...options, now })).outcome, 'restored');
    const budget = await readJson(path.join(directory, 'budget.json'));
    assert.ok(budget.intervalMs >= 1500000 && budget.intervalMs <= 2100000);
    assert.equal(budget.intervalMs % 1000, 0);
    const early = await runScheduledTick({ ...options, now: now + budget.intervalMs - 1000 });
    assert.equal(early.outcome, 'skipped');
    assert.equal(Date.parse(early.nextEligibleAt), now + budget.intervalMs);
    assert.deepEqual(await readJson(path.join(directory, 'budget.json')), budget);
  }
  assert.equal(model.saves.length, 4);
  const budget = await readJson(path.join(directory, 'budget.json'));
  assert.equal((await runScheduledTick({ ...options, now: Date.parse(budget.startedAt) + budget.intervalMs })).outcome, 'restored');
  assert.equal(model.saves.length, 6);
}));

test('Off saved during the Windows check prevents an attempt from being reserved', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  await saveConfig({ enabled: true });
  const result = await runScheduledTick({ ...options, canRun: async () => {
    await saveConfig({ enabled: false });
    return true;
  } });
  assert.equal(result.reason, 'workflow-off');
  assert.equal(model.reads, 0);
  assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
}));

test('a delayed worker handles a sign-in or wake signal once', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  await saveConfig({ enabled: true });
  assert.equal((await runScheduledTick(options)).outcome, 'restored');
  await writeJson(path.join(directory, 'windows-session.json'), { at: new Date(start + 60000).toISOString() });
  const delayed = start + 6 * 60000;
  assert.equal((await runScheduledTick({ ...options, now: delayed })).outcome, 'restored');
  assert.equal((await runScheduledTick({ ...options, now: delayed + 15000 })).outcome, 'skipped');
  assert.equal(model.saves.length, 4);
}));

test('runner lock and workflow lock prevent overlapping browser work', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  const releaseRunner = await acquireRunnerLock(directory);
  try { await assert.rejects(acquireRunnerLock(directory), { code: 'EEXIST' }); }
  finally { await releaseRunner(); }
  await saveConfig({ enabled: true });
  const release = await acquireLock(directory);
  try { assert.equal((await runScheduledTick(options)).reason, 'already-running'); }
  finally { await release(); }
  assert.equal(model.reads, 0);
}));

test('scheduled browser closes while the workflow lock is still held', async () => fixture(async ({ directory, options, saveConfig }) => {
  await saveConfig({ enabled: true });
  let closeUnderLock = false;
  const original = options.createAdapter;
  options.createAdapter = () => ({ ...original(), async close() {
    const lock = await readJson(path.join(directory, 'run.lock'), null);
    closeUnderLock ||= lock !== null;
  } });
  assert.equal((await runScheduledTick(options)).outcome, 'restored');
  assert.equal(closeUnderLock, true);
}));

test('a paused/unknown scheduler at reservation prevents a new attempt', async () => fixture(async ({ directory, options, model, saveConfig }) => {
  await saveConfig({ enabled: true });
  assert.equal((await runScheduledTick({ ...options, canRun: async () => false })).reason, 'workflow-off');
  assert.equal(model.reads, 0);
  assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
}));

test('a dashboard from another installation does not serve stale data or accept controls', async () => fixture(async ({ root, directory, configFile }) => {
  const dashboard = await startDashboard({
    root, directory, port: 0, accessKey: null,
    taskStatus: async () => ({ state: 'different-installation' })
  });
  try {
    for (const route of ['/api/status', '/api/activity', '/api/activation', '/api/schedule', '/api/resume']) {
      const result = await request(dashboard.url + route, { method: ['/api/status', '/api/activity'].includes(route) ? 'GET' : 'POST' });
      assert.equal(result.status, 409);
      assert.match(result.data.error, /different installation/);
    }
    assert.equal((await readJson(configFile)).enabled, false);
  } finally { await dashboard.close(); }
}));

test('dashboard preserves a browser-close hold until the browser exit can be confirmed', async () => fixture(async ({ root, directory }) => {
  const batch = await readBatch(directory);
  batch.hold = { reason: 'browser-close-unconfirmed', at: start };
  await writeBatch(directory, batch);
  let closed = false;
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null, browsersClosed: async () => closed });
  try {
    const { data } = await request(dashboard.url + '/api/status');
    const resume = () => request(dashboard.url + '/api/resume', {
      method: 'POST', headers: { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.token },
      body: JSON.stringify({ confirmed: true, holdAt: start })
    });
    assert.equal((await resume()).status, 409);
    assert.deepEqual((await readBatch(directory)).hold, batch.hold);
    closed = true;
    assert.equal((await resume()).status, 200);
    assert.equal((await readBatch(directory)).hold, null);
  } finally { await dashboard.close(); }
}));

test('dashboard rejects mutations when Windows task ownership is unknown', { skip: process.platform !== 'win32' }, async () => fixture(async ({ root, directory, configFile }) => {
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus: async () => ({ state: 'unknown' }), accessKey: null });
  try {
    const { data } = await request(dashboard.url + '/api/status');
    const result = await request(dashboard.url + '/api/activation', {
      method: 'POST', headers: { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': data.token },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(result.status, 409);
    assert.equal((await readJson(configFile)).enabled, false);
  } finally { await dashboard.close(); }
}));

test('dashboard protects Host, Origin and CSRF, validates payloads, and keeps private values out of status', async () => fixture(async ({ root, directory, saveConfig, configFile }) => {
  await saveConfig({ privateValue: 'do-not-display', enabled: true });
  await writeJson(path.join(directory, 'pending-cycle.json'), createCycle('Private Name'));
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  try {
    assert.equal(dashboard.server.address().address, '127.0.0.1');
    const status = await request(`${dashboard.url}/api/status`);
    assert.equal(status.status, 200);
    assert.equal(status.data.restorationRequired, true);
    assert.ok(!JSON.stringify(status.data).includes('Private Name'));
    assert.ok(!JSON.stringify(status.data).includes('do-not-display'));
    assert.equal(status.data.scheduler.state, 'not-installed');
    assert.equal((await request(`${dashboard.url}/api/status`, { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(`${dashboard.url}/api/status`, { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request(`${dashboard.url}/api/status`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    const headers = { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': status.data.token };
    const post = (body, extra = {}) => request(`${dashboard.url}/api/activation`, { method: 'POST', headers: { ...headers, ...extra }, body });
    assert.equal((await post('{"enabled":false}', { 'X-CSRF-Token': 'bad' })).status, 403);
    assert.equal((await post('{"enabled":false}', { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('{"enabled":"false"}')).status, 400);
    assert.equal((await post('{"enabled":false,"permissionConfirmed":true}')).status, 400);
    assert.equal((await post('{"enabled":true,"unattendedConfirmed":false}')).status, 400);
    assert.equal((await post('x'.repeat(5000))).status, 413);
    const release = await acquireLock(directory);
    try { assert.equal((await post('{"enabled":false}')).status, 200); }
    finally { await release(); }
    const saved = await readJson(configFile);
    assert.equal(saved.enabled, false);
    assert.equal(saved.privateValue, 'do-not-display');
    assert.ok((await request(dashboard.url)).headers['content-security-policy'].includes("frame-ancestors 'none'"));
  } finally { await dashboard.close(); }
}));

test('On is gated, persists without resetting budget, and corrupt history shows unavailable counts', async () => fixture(async ({ root, directory, saveConfig }) => {
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  try {
    const status = (await request(`${dashboard.url}/api/status`)).data;
    const activate = () => request(`${dashboard.url}/api/activation`, { method: 'POST', headers: { Origin: dashboard.url, 'Content-Type': 'application/json', 'X-CSRF-Token': status.token }, body: '{"enabled":true}' });
    await saveConfig({ permissionConfirmed: false });
    assert.equal((await activate()).status, 409);
    await saveConfig({ permissionConfirmed: true });
    assert.equal((await activate()).status, 200);
    assert.equal(await readJson(path.join(directory, 'budget.json'), null), null);
    await fs.writeFile(path.join(directory, 'history.jsonl'), '{secret-corrupt-history');
    const corrupt = (await request(`${dashboard.url}/api/status`)).data;
    assert.equal(corrupt.localStateValid, false);
    assert.equal(corrupt.completedTotal, undefined);
    assert.ok(!JSON.stringify(corrupt).includes('secret-corrupt-history'));
    assert.equal((await activate()).status, 409);
  } finally { await dashboard.close(); }
}));

function activityFixture(count) {
  return Array.from({ length: count }, (_, index) => ({
    version: 1, eventId: `event-${index}`, cycleId: `cycle-${index}`,
    at: new Date(start + index * 60000).toISOString(), outcome: 'cycle-completed',
    privateField: 'Private Name ✓'.repeat(28)
  })).map(row => JSON.stringify(row)).join('\n') + '\n';
}

test('activity returns bounded pages and keeps the next cursor stable across appends', async () => fixture(async ({ root, directory }) => {
  const journal = path.join(directory, 'history.jsonl');
  await fs.writeFile(journal, activityFixture(45));
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  try {
    const status = await request(`${dashboard.url}/api/status`);
    assert.equal(status.data.completedTotal, 45);
    assert.equal(status.data.activity, undefined);
    const activity = async cursor => {
      const query = cursor === undefined ? '' : `?before=${cursor}`;
      const result = await request(`${dashboard.url}/api/activity${query}`);
      assert.equal(result.status, 200);
      assert.ok(!JSON.stringify(result.data).includes('Private Name'));
      return result.data;
    };
    const first = await activity();
    assert.equal(first.records.length, 20);
    assert.equal(first.records[0].at, new Date(start + 44 * 60000).toISOString());
    await fs.appendFile(journal, activityFixture(46).trimEnd().split('\n').at(-1) + '\n');
    const second = await activity(first.next);
    assert.equal(second.records.length, 20);
    assert.equal(second.records[0].at, new Date(start + 24 * 60000).toISOString());
    const last = await activity(second.next);
    assert.equal(last.records.length, 5);
    assert.equal(last.next, null);
    assert.equal((await request(`${dashboard.url}/api/status`)).data.completedTotal, 46);
    assert.equal((await request(`${dashboard.url}/api/activity?before=1`)).status, 400);
  } finally { await dashboard.close(); }
}));

test('dashboard refresh catches a history revision received during an activity load', async () => fixture(async ({ root, directory }) => {
  const journal = path.join(directory, 'history.jsonl');
  await fs.writeFile(journal, activityFixture(1));
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  let browser;
  let releaseFirst;
  const resumeFirst = new Promise(resolve => { releaseFirst = resolve; });
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage();
    await page.clock.install();
    let captured;
    const firstSnapshot = new Promise(resolve => { captured = resolve; });
    await page.route('**/api/activity', async route => {
      const response = await request(dashboard.url + '/api/activity');
      captured(response);
      await resumeFirst;
      await route.fulfill({ status: response.status, json: response.data });
    }, { times: 1 });
    await page.goto(dashboard.url);
    const snapshot = await firstSnapshot;
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.data.records.length, 1);
    await fs.writeFile(journal, activityFixture(2));
    const changed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/status');
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await changed;
    await page.waitForFunction(() => document.querySelector('#completed-total').textContent.trim() === '2');
    releaseFirst();
    await page.waitForFunction(() => !document.querySelector('#account-select').disabled);
    await page.clock.runFor(15000);
    await page.waitForFunction(() => document.querySelectorAll('#activity tr').length === 2);
  } finally {
    releaseFirst();
    await browser?.close();
    await dashboard.close();
  }
}));

test('dashboard browser renders offline, persists On/Off, and fits desktop and mobile', async () => fixture(async ({ root, directory, configFile, saveConfig }) => {
  await saveConfig({ unattendedConfirmed: false });
  await fs.writeFile(path.join(directory, 'history.jsonl'), activityFixture(21));
  const dashboard = await startDashboard({ root, directory, port: 0, taskStatus, accessKey: null });
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const activityRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/activity') activityRequests.push(request.url());
    });
    assert.equal((await page.goto(dashboard.url)).status(), 200);
    await page.getByRole('heading', { name: 'Your workflow is Off' }).waitFor();
    await page.getByRole('navigation', { name: 'Activity pages' }).waitFor();
    assert.equal(await page.locator('#activity tr').count(), 20);
    assert.deepEqual(activityRequests, [`${dashboard.url}/api/activity`]);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText('Page 2', { exact: true }).waitFor();
    assert.equal(await page.locator('#activity tr').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Next', exact: true }).isDisabled(), true);
    assert.match(activityRequests[1], /\?before=\d+$/);
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    await page.getByText('Page 1', { exact: true }).waitFor();
    assert.equal(await page.locator('#activity tr').count(), 20);
    const toggle = page.getByRole('switch', { name: 'Enable profile workflow' });
    assert.equal(await toggle.isDisabled(), false);
    assert.equal(await page.locator('#last-outcome').innerText(), 'No runs yet');
    assert.equal(await page.locator('#scheduler').innerText(), 'Not installed');
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('#activation').getAttribute('aria-checked') === 'true');
    assert.equal((await readJson(configFile)).enabled, true);
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('#activation').getAttribute('aria-checked') === 'false');
    assert.equal((await readJson(configFile)).enabled, false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await dashboard.close(); }
}));
