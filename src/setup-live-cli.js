import { taskAllowsLocalWrites, windowsTaskStatus } from './operation.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson, validate, acquireLock, acquireControlLock } from './core.js';
import { runCycle } from './cycle.js';
import { lazyBrowserAdapter } from './browser.js';
import { configurationId, readVerification, verifyDryRun } from './verification.js';
import { readHistory } from './history.js';
import { readBindingFingerprint, requirePrimaryOnly } from './accounts.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = path.join(root, '.local');
const configFile = path.join(root, 'config.local.json');
let adapter;
try {
  if (!taskAllowsLocalWrites(await windowsTaskStatus(root))) throw new Error('Windows scheduler ownership could not be confirmed');
  if (process.argv.slice(2).join(' ') !== '--confirmed') throw new Error('Explicit supervised confirmation required');
  const config = await readJson(configFile);
  requirePrimaryOnly(config);
  const fingerprint = await readBindingFingerprint(directory);
  if (config.permissionConfirmed !== true) throw new Error('Permission confirmation required');
  if (await readJson(path.join(directory, 'pending-cycle.json'), null)) throw new Error('Reconcile existing pending recovery first');
  const live = { ...config, enabled: true, selectors: { ...config.selectors } };
  validate(live, true, { discoverSuccess: true });
  adapter = lazyBrowserAdapter(directory, { ...live, headless: false }, { discoverSuccess: true });
  console.log('Starting one authorized supervised cycle in visible Chrome. No automatic retry. The browser closes after the cycle; login stays saved.');
  const startedAt = new Date().toISOString();
  const result = await runCycle({ directory, adapter, minimumIntervalMinutes: config.minimumIntervalMinutes, closeAdapter: true,
    lockReservation: () => acquireControlLock(directory),
    authorize: async () => {
      const current = await readJson(configFile);
      requirePrimaryOnly(current);
      return current.enabled === config.enabled && current.permissionConfirmed === true &&
        configurationId(current) === configurationId(config) && await readBindingFingerprint(directory) === fingerprint;
    }
  });
  console.log(JSON.stringify(result));
  const history = await readHistory(directory);
  const completed = history.find(row => row.outcome === 'cycle-completed' && row.cycleId === result.cycleId && row.action === 'cycle' && row.at >= startedAt);
  if (result.outcome !== 'restored' || !completed || !live.selectors.success) throw new Error('Supervised cycle not verified; inspect recovery status');
  // Only persist a success selector actually observed after this live save.
  let verified;
  const unlockControl = await acquireControlLock(directory);
  try {
    const current = await readJson(configFile);
    requirePrimaryOnly(current);
    if (configurationId(current) !== configurationId(config)) throw new Error('Configuration changed during supervised test');
    verified = { ...current, selectors: { ...current.selectors, success: live.selectors.success } };
    await writeJson(configFile, verified);
  } finally { await unlockControl(); }
  const readConfig = () => readJson(configFile);
  adapter = lazyBrowserAdapter(directory, { ...verified, headless: false });
  const check = await verifyDryRun({ directory, config: verified, adapter, readConfig });
  console.log(JSON.stringify(check));
  if (check.outcome !== 'passed') throw new Error('Read-only verification failed');
  const release = await acquireLock(directory);
  try {
    if (configurationId(await readConfig()) !== configurationId(verified) || await readBindingFingerprint(directory) !== fingerprint) {
      throw new Error('Configuration or account binding changed');
    }
    const report = await readVerification(directory);
    report.checks.supervisedCycle = { configurationId: configurationId(verified), status: 'passed', at: completed.at, headless: false, ...(fingerprint ? { fingerprint } : {}) };
    await writeJson(path.join(directory, 'validation.json'), report);
  } finally { await release(); }
  console.log(JSON.stringify({ outcome: 'setup-verified' }));
} catch {
  console.error('Supervised setup could not finish. Inspect npm run status for recovery; no automatic retry was started.');
  process.exitCode = 1;
} finally {
  await adapter?.close();
}
