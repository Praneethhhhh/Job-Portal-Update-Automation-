import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBatch } from '../src/batch.js';
import { accountContext, acquireBrowserLock, verifyAccountIdentity } from '../src/accounts.js';
import { launchAccountBrowser, lazyBrowserAdapter } from '../src/browser.js';
import { runCycle } from '../src/cycle.js';
import { readJson } from '../src/core.js';

test('account paths preserve primary and isolate an explicitly enabled sister', () => {
  const local = path.resolve('.local');
  const config = {
    enabled: true, permissionConfirmed: true, browserChannel: 'chrome',
    accounts: { sister: { enabled: true, browserChannel: 'msedge' } }
  };
  const primary = accountContext(local, config);
  const sister = accountContext(local, config, 'sister');
  assert.equal(primary.directory, local);
  assert.equal(primary.browserDirectory, path.join(local, 'browser', 'chrome'));
  assert.equal(sister.browserDirectory, path.join(local, 'accounts', 'sister', 'browser', 'msedge'));
  assert.equal(sister.config.permissionConfirmed, false);
  assert.equal(sister.included, true);
  assert.equal(accountContext(local, {}, 'sister').included, false);
  assert.throws(() => accountContext(local, config, '../primary'), /Unknown account/);
});

test('serialized binding rejects missing, duplicate and mismatched identities', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-accounts-'));
  const primary = accountContext(local, {});
  const sister = accountContext(local, {}, 'sister');
  const release = await acquireBrowserLock(local);
  t.after(async () => {
    await release();
    await fs.rm(local, { recursive: true });
  });
  await assert.rejects(acquireBrowserLock(local), { code: 'EEXIST' });
  await assert.rejects(verifyAccountIdentity(primary, 'account-one'), /account-identity-unbound/);
  await verifyAccountIdentity(primary, 'account-one', { bind: true });
  await assert.rejects(verifyAccountIdentity(sister, 'account-one', { bind: true }), /account-identity-duplicate/);
  await verifyAccountIdentity(sister, 'account-two', { bind: true });
  await assert.rejects(verifyAccountIdentity(primary, 'account-three', { bind: true }), /account-identity-mismatch/);
  await assert.rejects(verifyAccountIdentity(primary, ''), /account-identity-unavailable/);
  await verifyAccountIdentity(primary, 'account-one');
  assert.doesNotMatch(await fs.readFile(path.join(local, 'identity.json'), 'utf8'), /account-one/);
  const sisterFile = path.join(sister.directory, 'identity.json');
  for (const invalid of ['{', '{"version":1}']) {
    await fs.writeFile(sisterFile, invalid);
    await verifyAccountIdentity(primary, 'account-one');
    await assert.rejects(verifyAccountIdentity(sister, 'account-two'), /account-identity-invalid/);
    await assert.rejects(verifyAccountIdentity(primary, 'account-one', { bind: true }), /account-identity-invalid/);
  }
});

test('browser launches share one lock across slots and release it on launch failure', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-browser-'));
  t.after(() => fs.rm(local, { recursive: true }));
  const primary = accountContext(local, {});
  const sister = accountContext(local, { accounts: { sister: { enabled: true } } }, 'sister');
  const launch = async directory => ({ directory, close: async () => {} });
  const session = await launchAccountBrowser(primary, {}, launch);
  try {
    assert.equal(session.context.directory, primary.browserDirectory);
    await assert.rejects(launchAccountBrowser(sister, {}, launch), { code: 'EEXIST' });
  } finally {
    await session.close();
  }
  await assert.rejects(launchAccountBrowser(sister, {}, async () => { throw new Error('launch failed'); }), /launch failed/);
  const next = await launchAccountBrowser(sister, {}, launch);
  try {
    assert.equal(next.context.directory, sister.browserDirectory);
  } finally {
    await next.close();
  }
});

test('a hung browser close persists a hold and keeps the browser lock', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-browser-hung-'));
  t.after(() => fs.rm(local, { recursive: true, force: true }));
  const primary = accountContext(local, {});
  const session = await launchAccountBrowser(primary, { closeTimeoutMs: 20 }, async () => ({
    close: () => new Promise(() => {})
  }));
  await assert.rejects(session.close(), { code: 'browser-close-unconfirmed' });
  assert.equal((await readBatch(local)).hold.reason, 'browser-close-unconfirmed');
  await assert.rejects(acquireBrowserLock(local), { code: 'EEXIST' });
});

test('a busy browser in the other slot does not consume an attempt', async t => {
  const local = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduler-browser-busy-'));
  t.after(() => fs.rm(local, { recursive: true }));
  const config = { accounts: { sister: { enabled: true } } };
  const sister = accountContext(local, config, 'sister');
  const release = await acquireBrowserLock(local);
  try {
    const adapter = lazyBrowserAdapter(local, sister.config, { account: sister });
    assert.deepEqual(await runCycle({ directory: sister.directory, shared: local, adapter, closeAdapter: true }),
      { outcome: 'skipped', reason: 'browser-busy' });
    assert.equal(await readJson(path.join(sister.directory, 'budget.json'), null), null);
  } finally {
    await release();
  }
});
