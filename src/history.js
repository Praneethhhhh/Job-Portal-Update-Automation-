import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const outcomes = new Set(['attempt-started', 'cycle-failed', 'recovery-failed', 'cycle-completed', 'recovery-restored']);
const pageSize = 20;
const historyCache = new Map();
const maxCachedHistoryBytes = 4 * 1024 * 1024;
const sameFile = (left, right) => !!left && !!right && left.dev === right.dev && left.ino === right.ino;
const sameVersion = (left, right) => sameFile(left, right) && left.size === right.size &&
  left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;

function rememberHistory(file, stat, rows) {
  historyCache.delete(file);
  if (stat.size > maxCachedHistoryBytes) return;
  if (historyCache.size >= 2) historyCache.delete(historyCache.keys().next().value);
  historyCache.set(file, { stat, rows });
}

function parseEvent(line) {
  const row = JSON.parse(line);
  if (row.version !== 1 || typeof row.eventId !== 'string' || typeof row.cycleId !== 'string' ||
      !outcomes.has(row.outcome) || !Number.isFinite(Date.parse(row.at))) {
    throw new Error('History is corrupt; manual repair required');
  }
  return row;
}

// Repair is only enabled by the cycle coordinator while holding the account lock.
export async function readHistory(directory, { repairInterruptedTail = false } = {}) {
  const file = path.join(directory, 'history.jsonl');
  let handle;
  try { handle = await fs.open(file, repairInterruptedTail ? 'r+' : 'r'); }
  catch (error) {
    historyCache.delete(file);
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const stat = await handle.stat();
    const cached = historyCache.get(file);
    if (sameVersion(cached?.stat, stat)) return cached.rows.slice();
    historyCache.delete(file);
    const raw = await handle.readFile();
    let rows;
    try {
      if (repairInterruptedTail && raw.length && raw.at(-1) !== 10) {
        const boundary = raw.lastIndexOf(10) + 1;
        const prefix = raw.subarray(0, boundary);
        const tail = raw.subarray(boundary);
        rows = prefix.toString('utf8').split('\n').filter(Boolean).map(parseEvent);
        let complete = true;
        try { JSON.parse(tail.toString('utf8')); } catch { complete = false; }
        if (complete) {
          rows.push(parseEvent(tail.toString('utf8')));
          await handle.write(Buffer.from('\n'), 0, 1, raw.length);
        } else {
          // Preserve the interrupted fragment before removing it from the log.
          await fs.writeFile(`${file}.interrupted-${randomUUID()}`, tail, { flag: 'wx', mode: 0o600, flush: true });
          await handle.truncate(boundary);
        }
        await handle.sync();
        rememberHistory(file, await handle.stat(), rows);
        return rows.slice();
      }
      rows = raw.toString('utf8').split('\n').filter(Boolean).map(parseEvent);
    }
    catch { throw new Error('History is corrupt; manual repair required'); }
    if ((!raw.length || raw.at(-1) === 10) && sameVersion(stat, await handle.stat())) rememberHistory(file, stat, rows);
    return rows.slice();
  } finally { await handle.close(); }
}

// Byte offsets anchor older pages even when new events are appended.
export async function readHistoryPage(directory, before) {
  let handle;
  try { handle = await fs.open(path.join(directory, 'history.jsonl'), 'r'); }
  catch (error) {
    if (error.code === 'ENOENT' && before === undefined) return { rows: [], next: null };
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (before !== undefined) {
      if (!Number.isSafeInteger(before) || before < 1 || before > size) throw new RangeError('Invalid history cursor');
      const boundary = Buffer.alloc(1);
      await handle.read(boundary, 0, 1, before - 1);
      if (boundary[0] !== 10) throw new RangeError('Invalid history cursor');
    }
    let position = before ?? size;
    let suffix = [];
    const rows = [];
    let next = null;
    function take(line, start) {
      if (!line.length) return false;
      if (rows.length === pageSize) return true;
      rows.push(parseEvent(line.toString('utf8')));
      next = start;
      return false;
    }
    while (position > 0) {
      const length = Math.min(position, 8192);
      position -= length;
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (bytesRead !== length) throw new RangeError('History changed; refresh the activity list');
      let end = chunk.length;
      for (let index = end - 1; index >= 0; index--) {
        if (chunk[index] !== 10) continue;
        const head = chunk.subarray(index + 1, end);
        const line = suffix.length ? Buffer.concat([head, ...suffix.reverse()]) : head;
        if (take(line, position + index + 1)) return { rows, next };
        suffix = [];
        end = index;
      }
      if (end) suffix.push(chunk.subarray(0, end));
    }
    return { rows, next: take(Buffer.concat(suffix.reverse()), 0) ? next : null };

  } finally { await handle.close(); }
}

// Dashboard polls reuse counters while the journal and local date are unchanged.
export function cachedHistorySummary(directory) {
  let cached;
  let revision = 0;
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Calcutta', dateStyle: 'short' });
  return async now => {
    const stat = await fs.stat(path.join(directory, 'history.jsonl')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const key = [stat?.ino, stat?.size, stat?.mtimeMs, stat?.ctimeMs, date.format(now)].join(':');
    if (key !== cached?.key || (cached.retryAt !== undefined && Date.now() >= cached.retryAt)) {
      const activityRevision = ++revision;
      const summary = streamHistorySummary(directory, stat?.size ?? 0, now)
        .then(metrics => ({ ...metrics, activityRevision }));
      const entry = { key, summary };
      cached = entry;
      // A damaged journal should not trigger a full rescan on every dashboard
      // poll. A changed file still invalidates the failed entry immediately.
      entry.summary.catch(() => { entry.retryAt = Date.now() + 30000; });
    }
    return cached.summary;
  };
}

async function streamHistorySummary(directory, size, now) {
  const counters = historyCounters();
  if (size > 0) {
    const stream = createReadStream(path.join(directory, 'history.jsonl'), { encoding: 'utf8', end: size - 1 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) if (line) counters.add(parseEvent(line));
    } finally {
      lines.close();
      stream.destroy();
    }
  }
  return counters.summary(now, 'Asia/Calcutta');
}

// Caller holds the shared run lock. Stable event IDs make finalization replay safe.
export async function recordHistory(directory, event, knownIds) {
  if (knownIds ? knownIds.has(event.eventId) : (await readHistory(directory)).some(row => row.eventId === event.eventId)) return;
  const file = path.join(directory, 'history.jsonl');
  const row = { version: 1, ...event };
  const line = JSON.stringify(row) + '\n';
  const handle = await fs.open(file, 'a', 0o600);
  const cached = historyCache.get(file);
  historyCache.delete(file);
  try {
    const before = cached ? await handle.stat() : null;
    await handle.writeFile(line);
    await handle.sync();
    if (sameVersion(cached?.stat, before)) {
      const after = await handle.stat();
      if (sameFile(before, after) && after.size === before.size + Buffer.byteLength(line)) {
        cached.rows.push(row);
        rememberHistory(file, after, cached.rows);
      }
    }
  } finally { await handle.close(); }
  knownIds?.add(event.eventId);
}

function historyCounters() {
  const counted = new Map();
  return {
    add(row) {
      if (row.outcome === 'cycle-completed' || row.outcome === 'cycle-failed' || row.outcome === 'recovery-failed') {
        counted.set(row.eventId, { at: row.at, cycleId: row.cycleId, outcome: row.outcome });
      } else {
        counted.delete(row.eventId);
      }
    },
    summary(now, timezone) {
      const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
      const today = formatter.format(now);
      const todayProximity = 2 * 86400000;
      // Only nearby timestamps can share today's local date. Avoid formatting
      // every older record, while keeping timezone and daylight-saving rules.
      const isToday = timestamp => Math.abs(timestamp - Number(now)) < todayProximity &&
        formatter.format(timestamp) === today;
      const completed = new Map();
      let failedTotal = 0, failedToday = 0, completedToday = 0, lastCompletedAt = null, lastCompletedTime = -Infinity;
      for (const row of counted.values()) {
        if (row.outcome === 'cycle-completed') completed.set(row.cycleId, row.at);
        else {
          failedTotal++;
          if (isToday(Date.parse(row.at))) failedToday++;
        }
      }
      for (const at of completed.values()) {
        const timestamp = Date.parse(at);
        if (isToday(timestamp)) completedToday++;
        if (timestamp > lastCompletedTime) {
          lastCompletedAt = at;
          lastCompletedTime = timestamp;
        }
      }
      return { completedToday, completedTotal: completed.size, failedToday, failedTotal, lastCompletedAt, timezone };
    }
  };
}

export function summarizeHistory(history, now = Date.now(), timezone = 'Asia/Calcutta') {
  const counters = historyCounters();
  for (const row of history) counters.add(row);
  return counters.summary(now, timezone);
}
