import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

const execute = promisify(execFile);
let ownProcessIdentity;

export function windowsPowerShellPath() {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function windowsProcessIdentity(pid) {
  try {
    const { stdout } = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()`],
      { windowsHide: true, timeout: 4000, maxBuffer: 1024 });
    const identity = stdout.trim();
    return /^\d{1,19}$/.test(identity) ? identity : undefined;
  } catch { return undefined; }
}

async function lockOwnerExited(owner) {
  try { process.kill(owner.pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  if (process.platform !== 'win32' || owner.pid === process.pid ||
      typeof owner.processIdentity !== 'string' || !/^\d{1,19}$/.test(owner.processIdentity)) return false;
  const current = await windowsProcessIdentity(owner.pid);
  return current !== undefined && current !== owner.processIdentity;
}

export function validScheduleTarget(minutes) {
  return Number.isInteger(minutes) && minutes >= 5 && minutes <= 120;
}

export function validate(config, saving = false, { readOnly = false, discoverSuccess = false } = {}) {
  if (config.scheduleTargetMinutes !== undefined && !validScheduleTarget(config.scheduleTargetMinutes)) throw new Error('Schedule target must be 5–120 minutes');
  const url = new URL(config.profileUrl);
  if (url.origin !== 'https://www.naukri.com' || url.username || url.password || url.pathname !== '/mnjuser/profile') {
    throw new Error('Only https://www.naukri.com/mnjuser/profile is supported');
  }
  if (!Number.isFinite(config.minimumIntervalMinutes) || config.minimumIntervalMinutes < 60) throw new Error('Minimum interval must be at least 60 minutes');
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 120000) throw new Error('timeoutMs must be between 1000 and 120000');
  if (config.postSaveDelayMs !== undefined && (!Number.isFinite(config.postSaveDelayMs) || config.postSaveDelayMs < 5000 || config.postSaveDelayMs > 120000)) throw new Error('postSaveDelayMs must be between 5000 and 120000');
  if (!['chrome', 'msedge'].includes(config.browserChannel ?? 'msedge')) throw new Error('Browser must be chrome or msedge');
  if (config.confirmationMode !== undefined && !['toast-and-editor', 'persisted-editor'].includes(config.confirmationMode)) throw new Error('Invalid confirmation mode');
  for (const key of ['edit', 'editor', 'name', 'close', 'save', ...(!readOnly && !discoverSuccess && config.confirmationMode !== 'persisted-editor' ? ['success'] : [])]) {
    if (typeof config.selectors?.[key] !== 'string' || !config.selectors[key].trim()) throw new Error(`Configure selectors.${key} from the actual page first`);
  }
  if (saving && (config.enabled !== true || config.permissionConfirmed !== true)) throw new Error('Saving requires enabled and permissionConfirmed in config.local.json');
}

export function due(state, config, now = Date.now()) {
  return !state.lastAttemptAt || now - Date.parse(state.lastAttemptAt) >= config.minimumIntervalMinutes * 60000;
}

export async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

export async function writeJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value, null, 2));
    await handle.sync();
    await handle.close();
    handle = null;
    // Windows antivirus/indexing can temporarily deny an atomic replacement.
    // Keep the previous committed file until the replacement succeeds.
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temp, file); break; }
      catch (error) {
        if (attempt >= 4 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        await pause(100 * (attempt + 1));
      }
    }
  } finally {
    await handle?.close();
    await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function acquireControlLock(directory) {
  const control = path.join(directory, 'control');
  await fs.mkdir(control, { recursive: true });
  return acquireLock(control);
}

export async function acquireLock(directory) {
  const file = path.join(directory, 'run.lock');
  if (process.platform === 'win32') ownProcessIdentity ??= windowsProcessIdentity(process.pid);
  const processIdentity = await ownProcessIdentity;
  if (process.platform === 'win32' && processIdentity === undefined) {
    ownProcessIdentity = undefined;
    throw new Error('Windows process identity temporarily unavailable');
  }
  const publish = async () => {
    const temporary = path.join(directory, `run.lock.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), processIdentity }),
        { flag: 'wx', mode: 0o600, flush: true });
      // Publish complete ownership atomically and refuse to replace a lock.
      await fs.link(temporary, file);
    } finally {
      await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  };
  try { await publish(); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Serialize stale-lock removal with an OS-owned guard that dies with the
    // process. Ordinary acquisitions still use exclusive file creation.
    const canonicalDirectory = await fs.realpath(directory);
    const guard = net.createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        guard.once('error', reject);
        if (process.platform === 'win32') {
          const lockPath = canonicalDirectory.toLowerCase();
          const key = createHash('sha256').update(lockPath).digest('hex');
          guard.listen({ path: `\\\\.\\pipe\\naukri-scheduler-lock-${key}`, exclusive: true }, resolve);
        } else {
          guard.listen({ host: '127.0.0.1', port: 49381, exclusive: true }, resolve);
        }
      });
    } catch (guardError) {
      if (guardError.code === 'EADDRINUSE') throw error;
      throw guardError;
    }
    try {
      let owner;
      try { owner = await readJson(file); }
      catch (readError) { if (readError.code !== 'ENOENT') throw error; }
      if (owner !== undefined) {
        if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) throw error;
        if (!await lockOwnerExited(owner)) throw error;
        await fs.unlink(file);
      }
      await publish();
    } finally { await new Promise(resolve => guard.close(resolve)); }
  }
  return () => fs.unlink(file);
}
