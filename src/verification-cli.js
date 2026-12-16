import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './core.js';
import { accountContext, parseAccountFlag } from './accounts.js';
import { taskAllowsLocalWrites, windowsTaskStatus } from './operation.js';
import { lazyBrowserAdapter } from './browser.js';
import { checkSetup, verifyDryRun, verifyCycle } from './verification.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const shared = path.join(root, '.local');
const [command, ...args] = process.argv.slice(2);
let adapter;
try {
  const { slot, flags } = parseAccountFlag(args);
  if (!['check-setup', 'verify', 'verify-save'].includes(command) ||
      flags.some(flag => flag !== '--background') || (flags.length && command !== 'verify')) throw new Error('Invalid verification command');
  const readAccount = async () => {
    const account = accountContext(shared, await readJson(path.join(root, 'config.local.json')), slot);
    if (!account.included) throw new Error('Account is disabled');
    return account;
  };
  const readConfig = async () => (await readAccount()).config;
  if (command === 'check-setup') {
    const directory = slot === 'primary' ? shared : (await readAccount()).directory;
    console.log(JSON.stringify({ account: slot, ...await checkSetup({ root, directory, readConfig }) }, null, 2));
  } else {
    if (command === 'verify-save' && !taskAllowsLocalWrites(await windowsTaskStatus(root))) {
      throw Object.assign(new Error('Windows scheduler ownership could not be confirmed'), { code: 'INSTALLATION_REQUIRED' });
    }
    const account = await readAccount();
    const { config, directory } = account;
    if (command === 'verify-save' && account.dualEnabled && config.enabled !== false) {
      throw Object.assign(new Error('Turn the workflow Off for supervised testing'), { code: 'MAINTENANCE_REQUIRED' });
    }
    if (command === 'verify-save' && config.permissionConfirmed !== true) {
      throw Object.assign(new Error('Site permission not confirmed'), { code: 'SITE_PERMISSION_REQUIRED' });
    }
    await fs.mkdir(directory, { recursive: true });
    const background = command === 'verify-save' ? config.headless === true : flags.includes('--background');
    adapter = lazyBrowserAdapter(shared, { ...config, headless: background }, { account });
    if (command === 'verify-save') console.log('Supervised live check: real Name edits, followed by exact restoration. One attempt; no automatic retry.');
    const options = { directory, shared, config, adapter, background,
      readConfig: async () => {
        if (command === 'verify-save' && !taskAllowsLocalWrites(await windowsTaskStatus(root))) {
          throw Object.assign(new Error('Windows scheduler ownership could not be confirmed'), { code: 'INSTALLATION_REQUIRED' });
        }
        const latest = await readAccount();
        if (command === 'verify-save' && latest.dualEnabled && latest.config.enabled !== false) return { ...latest.config, enabled: undefined };
        return latest.config;
      }, allowOff: true };
    const result = await (command === 'verify-save' ? verifyCycle(options) : verifyDryRun(options));
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== 'passed') process.exitCode = 1;
  }
} catch (error) {
  const reason = error.code === 'INSTALLATION_REQUIRED'
    ? 'Run supervised validation from the active installation after Windows scheduler status is available.'
    : error.code === 'EEXIST'
    ? 'Another scheduler or verification command held the run lock. Wait for it to finish, then retry.'
    : error.code === 'EPERM' || error.code === 'EACCES'
      ? 'Windows denied access to a local file or lock. Check project folder access.'
      : error.code === 'SITE_PERMISSION_REQUIRED'
        ? 'Site permission for automated profile edits is not confirmed for this account. No save was attempted.'
        : error.code === 'MAINTENANCE_REQUIRED'
          ? 'Turn scheduling Off before running a supervised update with two accounts.'
        : 'Validation stopped unexpectedly. Check local setup and recovery status.';
  console.error(JSON.stringify({ outcome: 'failed', reason }));
  process.exitCode = 1;
} finally { await adapter?.close(); }
