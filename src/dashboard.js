import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { acquireLock, readJson, writeJson, validScheduleTarget } from './core.js';
import { activityDisplay, activationReadiness, operationStatus, windowsTaskStatus, taskAllowsLocalWrites, dedicatedBrowsersClosed } from './operation.js';
import { cachedHistorySummary, readHistoryPage } from './history.js';
import { accountContext, acquireBrowserLock } from './accounts.js';
import { readBatch, releaseBatchHold, writeBatch } from './batch.js';
import { readWorkerStatus } from './worker-status.js';

const displayLabel = (value, fallback) => typeof value === 'string' && value.trim()
  ? value.trim().slice(0, 40) : fallback;

export async function startDashboard({ root, directory = path.join(root, '.local'), port = 4317,
  taskStatus = windowsTaskStatus, browsersClosed = dedicatedBrowsersClosed, accessKey = randomBytes(32).toString('hex') }) {
  await fs.mkdir(directory, { recursive: true });
  const token = randomBytes(32).toString('hex');
  const historySummary = cachedHistorySummary(directory);
  const sisterSummary = cachedHistorySummary(path.join(directory, 'accounts', 'sister'));
  const configFile = path.join(root, 'config.local.json');
  let taskSnapshot, taskSnapshotAt = 0;
  function displayTaskStatus(workspace) {
    if (!taskSnapshot || Date.now() - taskSnapshotAt >= 30000) {
      taskSnapshotAt = Date.now();
      taskSnapshot = Promise.resolve().then(() => taskStatus(workspace)).catch(() => ({ state: 'unknown' }));
    }
    return taskSnapshot;
  }
  const assets = new Map(await Promise.all([
    ['/', 'dashboard.html', 'text/html'], ['/dashboard.css', 'dashboard.css', 'text/css'], ['/dashboard.js', 'dashboard.js', 'text/javascript']
  ].map(async ([url, file, type]) => [url, { body: await fs.readFile(path.join(root, 'web', file)), type }])));
  let origin;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.host !== new URL(origin).host ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
      req.resume(); return json(403, { error: 'Local requests only.' });
    }
    try {
      if (req.method === 'GET' && assets.has(req.url)) {
        const asset = assets.get(req.url);
        res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8` }); return res.end(asset.body);
      }
      if (req.url.startsWith('/api/') && accessKey !== null) {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${accessKey}`);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          req.resume();
          return json(401, { error: 'Open the private dashboard link printed by npm run dashboard.' });
        }
      }
      if (req.url.startsWith('/api/') && (await displayTaskStatus(root)).state === 'different-installation') {
        req.resume();
        return json(409, { error: 'Windows is running the scheduler from a different installation. Open the dashboard from the installed folder for live activity.' });
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        const config = await readJson(configFile, {});
        const primary = await operationStatus({ root, directory, taskStatus: displayTaskStatus, historySummary, config });
        const batch = await readBatch(directory);
        const accounts = { primary };
        if (config.accounts?.sister?.enabled === true) {
          try {
            const sister = accountContext(directory, config, 'sister');
            accounts.sister = await operationStatus({ root, directory: sister.directory, config: sister.config,
              taskStatus: async () => primary.scheduler, historySummary: sisterSummary });
          } catch {
            accounts.sister = { localStateValid: false, readiness: { ready: false, reason: 'Sister account configuration is invalid.' } };
          }
        }
        const batchStates = Object.fromEntries(Object.entries(batch.window?.members ?? {}).map(([slot, member]) => [slot, member.state]));
        const hold = batch.hold && { reason: batch.hold.reason, at: batch.hold.at, retryAt: batch.hold.retryAt };
        const accountLabels = {
          primary: displayLabel(config.accountLabel, 'Primary'),
          sister: displayLabel(config.accounts?.sister?.label, 'Sister')
        };
        const worker = await readWorkerStatus(directory).catch(() => null);
        return json(200, { ...primary, accounts, accountLabels, batchStates, hold, worker, scheduleTargetMinutes: config.scheduleTargetMinutes ?? 30,
          lastBatchCompletedAt: batch.lastBatchCompletedAt === undefined ? null : new Date(batch.lastBatchCompletedAt).toISOString(),
          batchStartedAt: batch.window ? new Date(batch.window.startedAt).toISOString() : null,
          nextBatchAt: batch.window ? new Date(batch.window.nextAt).toISOString() : null, token });
      }
      if (req.method === 'GET' && /^\/api\/activity(?:\?|$)/.test(req.url)) {
        const params = new URL(req.url, origin).searchParams;
        const explicit = params.has('account');
        const slot = params.get('account') ?? 'primary';
        if (!['primary', 'sister'].includes(slot)) return json(400, { error: 'Invalid activity account.' });
        const config = explicit ? await readJson(configFile, {}) : {};
        if (slot === 'sister' && config.accounts?.sister?.enabled !== true) return json(400, { error: 'Account is disabled.' });
        const historyDirectory = slot === 'primary' ? directory : path.join(directory, 'accounts', slot);
        let cursor = params.get('before');
        if (cursor !== null && explicit) {
          if (!cursor.startsWith(`${slot}:`)) return json(400, { error: 'Activity cursor belongs to another account.' });
          cursor = cursor.slice(slot.length + 1);
        }
        if (cursor !== null && !/^\d+$/.test(cursor)) return json(400, { error: 'Invalid activity cursor.' });
        try {
          const page = await readHistoryPage(historyDirectory, cursor === null ? undefined : Number(cursor));
          return json(200, { records: page.rows.map(activityDisplay), next: explicit && page.next !== null ? `${slot}:${page.next}` : page.next });
        } catch (error) {
          if (error instanceof RangeError) return json(400, { error: 'Activity changed. Refresh to return to the newest page.' });
          throw error;
        }
      }
      if (req.method !== 'POST' || !['/api/activation', '/api/resume', '/api/schedule'].includes(req.url)) return json(404, { error: 'Not found.' });
      const received = Buffer.from(typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '');
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' ||
          received.length !== token.length || !timingSafeEqual(received, Buffer.from(token))) {
        req.resume(); return json(403, { error: 'Invalid local control request. Refresh this page.' });
      }
      const ownership = await Promise.resolve().then(() => taskStatus(root)).catch(() => ({ state: 'unknown' }));
      if (!taskAllowsLocalWrites(ownership)) {
        req.resume();
        return json(409, { error: 'Windows could not confirm this installation owns the scheduler.' });
      }
      let body = '', size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size <= 4096) body += chunk;
      }
      if (size > 4096) return json(413, { error: 'Request too large.' });
      let change;
      try { change = JSON.parse(body); } catch { return json(400, { error: 'Invalid activation request.' }); }
      if (req.url === '/api/schedule') {
        if (!validScheduleTarget(change?.minutes) || Object.keys(change).length !== 1) {
          return json(400, { error: 'Choose a whole number from 5 to 120 minutes.' });
        }
        const release = await acquireLock(path.join(directory, 'control'));
        try {
          const config = await readJson(configFile, {});
          if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid configuration');
          await writeJson(configFile, { ...config, scheduleTargetMinutes: change.minutes });
          return json(200, { scheduleTargetMinutes: change.minutes });
        } finally { await release(); }
      }
      if (req.url === '/api/resume') {
        if (!Number.isSafeInteger(change?.holdAt) || change.confirmed !== true ||
            Object.keys(change).some(key => !['holdAt', 'confirmed'].includes(key))) return json(400, { error: 'Confirm the current hold before resuming.' });
        const release = await acquireLock(path.join(directory, 'control'));
        try {
          const releaseBrowser = await acquireBrowserLock(directory);
          try {
            const batch = await readBatch(directory);
            if (!batch.hold || batch.hold.at !== change.holdAt) return json(409, { error: 'The hold changed. Refresh and check it again.' });
            if (batch.hold.retryAt > Date.now()) return json(409, { error: 'The site retry deadline has not elapsed.' });
            if ((batch.hold.reason === 'browser-close-unconfirmed' || batch.hold.browserExitRequired) && !await browsersClosed(directory)) {
              return json(409, { error: 'The dedicated browser may still be running. Close it and check again.' });
            }
            await writeBatch(directory, releaseBatchHold(batch));
          }
          finally { await releaseBrowser(); }
          return json(200, { resumed: true });
        } finally { await release(); }
      }
      if (!change || typeof change.enabled !== 'boolean' || Object.keys(change).some(key => !['enabled', 'unattendedConfirmed'].includes(key)) ||
          ('unattendedConfirmed' in change && (change.unattendedConfirmed !== true || change.enabled !== true))) return json(400, { error: 'Expected an On/Off value and optional explicit unattended confirmation.' });
      // Separate from run.lock: Off must be writable during a reserved cycle.
      const release = await acquireLock(path.join(directory, 'control'));
      try {
        const config = await readJson(configFile);
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
        if (change.enabled) {
          const readiness = await activationReadiness(directory, { ...config, ...(change.unattendedConfirmed === true ? { unattendedConfirmed: true } : {}) });
          if (!readiness.ready) return json(409, { error: readiness.reason });
          // Corrupt state must not be reactivated by a healthy config alone.
          if (!(await operationStatus({ root, directory, taskStatus: displayTaskStatus, historySummary })).localStateValid) return json(409, { error: 'Inspect local state before enabling.' });
          if (config.accounts?.sister?.enabled === true) {
            const sister = accountContext(directory, config, 'sister');
            const status = await operationStatus({ root, directory: sister.directory, config: sister.config,
              taskStatus: async () => ({ state: 'unknown' }), historySummary: sisterSummary });
            if (!status.localStateValid || !status.readiness.ready) return json(409, { error: 'Complete sister account validation and inspect its local state before enabling.' });
          }
        }
        await writeJson(configFile, { ...config, enabled: change.enabled, ...(change.unattendedConfirmed === true ? { unattendedConfirmed: true } : {}) });
        return json(200, { enabled: change.enabled });
      } finally { await release(); }
    } catch (error) {
      json(error.code === 'EEXIST' ? 409 : 503, { error: 'Local state is unavailable or busy. Check setup and try again.' });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await fs.mkdir(path.join(directory, 'control'), { recursive: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, url: origin, privateUrl: accessKey === null ? origin : `${origin}/#${accessKey}`, close: () => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections();
  }) };
}
