import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, readJson, writeJson } from './core.js';
import { WorkflowError } from './errors.js';

const slots = ['primary', 'sister'];
const validBinding = record => record?.version === 1 && typeof record.fingerprint === 'string' &&
  /^[a-f0-9]{64}$/.test(record.fingerprint);

export function requirePrimaryOnly(config) {
  if (config.accounts?.sister?.enabled === true) throw new Error('This tool requires primary-only operation');
}

export function parseAccountFlag(args) {
  const index = args.indexOf('--account');
  if (index < 0) return { slot: 'primary', flags: args };
  const slot = args[index + 1];
  const flags = [...args.slice(0, index), ...args.slice(index + 2)];
  if (!slots.includes(slot) || flags.includes('--account')) throw new Error('Invalid account selection');
  return { slot, flags };
}

export function accountContext(local, config, slot = 'primary') {
  if (!slots.includes(slot)) throw new Error('Unknown account slot');
  const directory = slot === 'primary' ? local : path.join(local, 'accounts', slot);
  const { accounts, ...primary } = config;
  const sister = accounts?.sister;
  const settings = slot === 'primary' ? primary : {
    ...primary,
    ...sister,
    enabled: primary.enabled,
    permissionConfirmed: sister?.permissionConfirmed === true,
    unattendedConfirmed: sister?.unattendedConfirmed === true
  };
  const channel = settings.browserChannel ?? 'msedge';
  if (!['chrome', 'msedge'].includes(channel)) throw new Error('Invalid account browser channel');
  return {
    slot, local, directory, config: settings,
    dualEnabled: sister?.enabled === true,
    included: slot === 'primary' || sister?.enabled === true,
    identityRequired: slot === 'sister' || sister?.enabled === true || settings.selectors?.identity !== undefined,
    browserDirectory: path.join(directory, 'browser', channel)
  };
}

export async function acquireBrowserLock(local) {
  const directory = path.join(local, 'browser-control');
  await fs.mkdir(directory, { recursive: true });
  return acquireLock(directory);
}

export async function hasAccountBinding(account) {
  try {
    await fs.access(path.join(account.directory, 'identity.json'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function readBindingFingerprint(directory) {
  const missing = Symbol('missing binding');
  const record = await readJson(path.join(directory, 'identity.json'), missing);
  if (record === missing) return null;
  if (!validBinding(record)) throw new WorkflowError('account-identity-invalid');
  return record.fingerprint;
}

export async function dualBindingsReady(local) {
  const records = await Promise.all([
    readJson(path.join(local, 'identity.json'), null),
    readJson(path.join(local, 'accounts', 'sister', 'identity.json'), null)
  ]);
  return records.every(validBinding) && records[0].fingerprint !== records[1].fingerprint;
}

// Caller holds the shared browser lock and supplies the unique identity read from the site.
export async function verifyAccountIdentity(account, identifier, { bind = false } = {}) {
  if (typeof identifier !== 'string' || !identifier.trim()) throw new WorkflowError('account-identity-unavailable');
  const fingerprint = createHash('sha256').update(identifier).digest('hex');
  const fileFor = slot => path.join(
    slot === 'primary' ? account.local : path.join(account.local, 'accounts', slot),
    'identity.json'
  );
  const missing = Symbol('missing binding');
  let bound = false;
  for (const slot of slots) {
    const own = slot === account.slot;
    let record;
    try { record = await readJson(fileFor(slot), missing); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (!own && !bind) continue;
      throw new WorkflowError('account-identity-invalid');
    }
    if (record === missing) continue;
    if (!validBinding(record)) {
      if (!own && !bind) continue;
      throw new WorkflowError('account-identity-invalid');
    }
    if (!own && record.fingerprint === fingerprint) throw new WorkflowError('account-identity-duplicate');
    if (own && record.fingerprint !== fingerprint) throw new WorkflowError('account-identity-mismatch');
    if (own) bound = true;
  }
  if (bound) return;
  if (!bind) throw new WorkflowError('account-identity-unbound');
  if (await readJson(path.join(account.directory, 'pending-cycle.json'), null)) {
    throw new WorkflowError('account-identity-recovery-pending');
  }
  await fs.mkdir(account.directory, { recursive: true });
  await writeJson(fileFor(account.slot), { version: 1, fingerprint });
}
