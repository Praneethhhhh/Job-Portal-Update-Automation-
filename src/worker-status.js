import path from 'node:path';
import { readJson, writeJson } from './core.js';

const messages = {
  'workflow-off': 'Workflow is Off.',
  'migration-cooldown': 'Waiting for the earlier account cooldowns to finish.',
  'attempt-spacing': 'Waiting at least 60 seconds between attempts.',
  'batch-waiting': 'Waiting for the next shared window.',
  'account-attention': 'An account requires attention before another update.',
  'account-identity-recovery-mismatch': 'Pending recovery belongs to a different account binding.',
  'workflow-unavailable': 'The scheduler could not confirm that this installation may run.',
  'batch-expired': 'The previous window ended. Checking the next window.',
  'browser-busy': 'A dedicated browser session is already open.',
  'already-running': 'Another local operation is holding a scheduler lock.',
  'validation-required': 'Configured browser validation has not passed.',
  'invalid-schedule-target': 'The saved timer target is invalid.',
  'shared-hold': 'A shared hold is blocking both accounts.',
  'maintenance-wait': 'The site is temporarily unavailable. Waiting for its retry deadline.',
  'task-unavailable': 'Windows Task Scheduler could not confirm the task is enabled.',
  'tick-failed': 'The worker could not read or update local state.',
  restored: 'The latest attempt finished and the original name was verified.',
  failed: 'The latest attempt failed. Check its account activity.'
};

export function workerStatusWriter(directory, now = Date.now) {
  let previous, previousDeadline, writtenAt = -Infinity;
  return async result => {
    const code = result.outcome === 'skipped' ? result.reason : result.outcome;
    const safeCode = Object.hasOwn(messages, code) ? code : 'batch-waiting';
    const at = now();
    const deadline = Date.parse(result.nextEligibleAt);
    const nextAt = Number.isFinite(deadline) && deadline > at ? deadline : undefined;
    if (safeCode === previous && nextAt === previousDeadline && at - writtenAt < 60000) return;
    await writeJson(path.join(directory, 'worker-status.json'), { at, code: safeCode, nextAt });
    previous = safeCode;
    previousDeadline = nextAt;
    writtenAt = at;
  };
}

export async function readWorkerStatus(directory) {
  const row = await readJson(path.join(directory, 'worker-status.json'), null);
  if (!Number.isSafeInteger(row?.at) || row.at < 0 || row.at > 8640000000000000 ||
      typeof row.code !== 'string' || !Object.hasOwn(messages, row.code)) return null;
  const nextAt = Number.isSafeInteger(row.nextAt) && row.nextAt > row.at && row.nextAt <= 8640000000000000
    ? new Date(row.nextAt).toISOString() : null;
  return { at: new Date(row.at).toISOString(), message: messages[row.code], nextAt };
}
