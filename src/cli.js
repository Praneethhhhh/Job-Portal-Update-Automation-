import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountContext, parseAccountFlag } from './accounts.js';
import { acquireControlLock, acquireLock, readJson, validate } from './core.js';
import { configurationId } from './verification.js';
import { publicCycleStatus, runCycle } from './cycle.js';
import { readBatch } from './batch.js';
import { budgetStatus } from './budget.js';
import { readHistory, summarizeHistory } from './history.js';
import { createBrowserAdapter, launchAccountBrowser, lazyBrowserAdapter } from './browser.js';
import { operationStatus, taskAllowsLocalWrites, windowsTaskStatus } from './operation.js';
import { inspectControls } from './inspection.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const shared = path.join(root, '.local');
const command = process.argv[2] ?? 'status';
let release, context, adapter, session;
try {
  const { slot, flags } = parseAccountFlag(process.argv.slice(3));
  const readConfig = () => readJson(path.join(root, 'config.local.json'), command === 'status' ? {} : undefined);
  const account = accountContext(shared, await readConfig(), slot);
  if (!account.included) throw new Error('Account is disabled');
  if (flags.includes('--bind-identity') && command !== 'login') throw new Error('Binding requires interactive login');
  const local = account.directory;
  await fs.mkdir(local, { recursive: true });
  if (command === 'status') {
    const state = await readJson(path.join(local, 'state.json'), { status: 'never-run' });
    const operation = await operationStatus({ root, directory: shared });
    const budget = budgetStatus(await readJson(path.join(local, 'budget.json'), null));
    console.log(JSON.stringify({ ...state,
      ...publicCycleStatus(await readJson(path.join(local, 'pending-cycle.json'), null)),
      ...budget,
      ...summarizeHistory(await readHistory(local)), account: slot, enabled: operation.enabled, scheduler: operation.scheduler,
      ...(slot === 'primary' ? { nextEligibleAt: operation.nextEligibleAt, budgetState: operation.budgetState } : {})
    }, null, 2));
  } else {
    if (!['login', 'inspect', 'dry-run', 'save', 'recover'].includes(command)) throw new Error('Unknown command');
    const config = account.config;
    if (['login', 'inspect'].includes(command)) {
      if (flags.includes('--open-editor')) throw new Error('Open the editor manually in the inspector');
      if (command === 'inspect' && (await readBatch(shared)).hold) throw new Error('The shared hold is active');
      if (new URL(config.profileUrl).origin !== 'https://www.naukri.com') throw new Error('Invalid profile origin');
      if (!['chrome', 'msedge'].includes(config.browserChannel ?? 'msedge')) throw new Error('Invalid browser');
      release = await acquireLock(local);
      session = await launchAccountBrowser(account, { headless: false });
      context = session.context;
      // Let diagnostic windows close gracefully on Ctrl+C so the shared lock
      // is released by finally instead of being stranded by process exit.
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void context?.close().catch(() => {}); });
      const page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(config.timeoutMs ?? 30000);
      await page.goto(config.profileUrl, { waitUntil: 'domcontentloaded' });
      if (command === 'inspect' && new URL(page.url()).origin !== new URL(config.profileUrl).origin) {
        throw new Error('Unexpected profile origin');
      }
      if (command === 'inspect' && flags.includes('--report')) {
        // Hydrated profile controls may arrive after the initial document.
        await page.locator('button, [class*="edit" i]').first().waitFor({ state: 'visible', timeout: config.timeoutMs });
        console.log(JSON.stringify(await inspectControls(page), null, 2));
        if (flags.includes('--keep-open')) {
          console.log('Read-only inspection complete. This Chrome window will stay open until you close it. No profile fields have been changed.');
          await new Promise(resolve => context.once('close', resolve));
        }
      } else {
        console.log('Log in or inspect controls in this dedicated browser. Click Resume in Playwright Inspector when finished.');
        console.log('Resume closes this browser. It does not discover selectors or enable the workflow.');
        await page.pause();
        if (command === 'login' && flags.includes('--bind-identity')) {
          await createBrowserAdapter(page, config, { account }).bindIdentity();
        }
        console.log(JSON.stringify({ outcome: 'session-saved', next: 'Run npm run check-setup. Page selectors and validation must still be configured before On becomes available.' }));
      }
    } else {
      const writing = command !== 'dry-run';
      const maintenanceRecovery = account.dualEnabled && command === 'recover' && config.enabled === false;
      if (writing && account.dualEnabled && !maintenanceRecovery) {
        console.error(JSON.stringify({ outcome: 'skipped', reason: 'For two accounts, turn the workflow Off and use verify-save for a supervised update or recover for restoration.' }));
        process.exitCode = 1;
      } else {
        validate(maintenanceRecovery ? { ...config, enabled: true } : config, writing, { readOnly: !writing });
        adapter = lazyBrowserAdapter(shared, config, { account });
        if (command === 'dry-run') {
          release = await acquireLock(local);
          console.log(JSON.stringify(await adapter.dryRun()));
        } else {
          const authorize = async () => {
            if (!taskAllowsLocalWrites(await windowsTaskStatus(root))) return false;
            const latest = accountContext(shared, await readConfig(), slot);
            return latest.included && latest.identityRequired === account.identityRequired &&
              latest.dualEnabled === account.dualEnabled &&
              latest.config.enabled === (maintenanceRecovery ? false : true) && latest.config.permissionConfirmed === true &&
              configurationId(latest.config) === configurationId(config) && (latest.config.headless === true) === (config.headless === true);
          };
          const attempt = () => runCycle({ directory: local, shared, adapter, minimumIntervalMinutes: config.minimumIntervalMinutes,
            recoverOnly: command === 'recover', authorize, closeAdapter: true, lockReservation: () => acquireControlLock(shared) });
          let result = await attempt();
          console.log(JSON.stringify(result));
          if (result.outcome === 'failed' && result.retryable && ['retry-wait', 'retry-ready'].includes(result.budgetState)) {
            const delay = Math.max(0, Date.parse(result.nextEligibleAt) - Date.now());
            console.log(JSON.stringify({ outcome: 'retry-scheduled', at: result.nextEligibleAt }));
            await new Promise(resolve => setTimeout(resolve, delay));
            // Re-read activation so turning Off also cancels a waiting retry.
            result = await attempt();
            console.log(JSON.stringify(result));
          }
          if (result.outcome === 'failed') process.exitCode = 1;
        }
      }
    }
  }
} catch {
  console.error(JSON.stringify({ outcome: 'failed', reason: 'Command could not complete; check configuration, local state and active lock' }));
  process.exitCode = 1;
} finally {
  try { await adapter?.close(); await session?.close(); } finally { await release?.(); }
}
