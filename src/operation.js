import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readJson, validate, windowsPowerShellPath } from './core.js';
import { configurationId, currentVerificationStatus, readVerification } from './verification.js';
import { publicCycleStatus } from './cycle.js';
import { budgetStatus } from './budget.js';
import { readHistory, summarizeHistory } from './history.js';
import { validateTestSession } from './test-session.js';
import { accountContext, dualBindingsReady } from './accounts.js';
import { canRecheckNextWindow, isRecoverableFailure } from './errors.js';

const execute = promisify(execFile);
export function taskAllowsLocalWrites(task) {
  return ['enabled', 'paused', 'not-installed'].includes(task.state) ||
    (process.platform !== 'win32' && task.state === 'unknown');
}

export async function dedicatedBrowsersClosed(directory) {
  if (process.platform !== 'win32') return false;
  const roots = [path.join(directory, 'browser'), path.join(directory, 'accounts', 'sister', 'browser')];
  try {
    const query = `
      $ErrorActionPreference = 'Stop'
      $roots = $env:PROFILE_SCHEDULER_BROWSER_ROOTS.Split([char]10)
      $browsers = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe'"
      foreach ($browser in $browsers) {
        if (!$browser.CommandLine) { 'unconfirmed'; exit }
        $line = $browser.CommandLine.Replace('/', [char]92)
        foreach ($root in $roots) {
          if ($line.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0) { 'unconfirmed'; exit }
        }
      }
      'closed'
    `;
    const { stdout } = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', query], {
      windowsHide: true, timeout: 8000, maxBuffer: 8192,
      env: { ...process.env, PROFILE_SCHEDULER_BROWSER_ROOTS: roots.map(root => path.resolve(root)).join('\n') }
    });
    return stdout.trim() === 'closed';
  } catch { return false; }
}

export async function windowsTaskStatus(root, { includeWorkspace = false } = {}) {
  if (process.platform !== 'win32') return { state: 'unknown' };
  try {
    const query = `
      $ErrorActionPreference = 'Stop'
      $service = New-Object -ComObject 'Schedule.Service'
      $service.Connect()
      $tasks = $service.GetFolder('\\').GetTasks(0)
      $task = $tasks | Where-Object Name -eq 'NaukriProfileScheduler' | Select-Object -First 1
      $marker = $tasks | Where-Object Name -eq 'NaukriProfileScheduler-Session' | Select-Object -First 1
      if (!$task) { @{ state = 'not-installed' } | ConvertTo-Json -Compress }
      else {
        $state = if ($task.Enabled) { 'enabled' } else { 'paused' }
        $workspace = $task.Definition.Actions.Item(1).WorkingDirectory
        function Resolve-TaskSid([string]$identity) {
          if (!$identity) { return '' }
          if ($identity.StartsWith('S-1-')) { return $identity }
          return ([System.Security.Principal.NTAccount]::new($identity)).Translate([System.Security.Principal.SecurityIdentifier]).Value
        }
        $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $wakeSubscription = "<QueryList><Query Id='0' Path='System'><Select Path='System'>*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>"
        $markerArgs = '//B //NoLogo "' + (Join-Path $workspace 'scripts\\run-scheduler-hidden.vbs') +
          '" "' + (Join-Path $workspace '.local\\scheduled-runtime\\node.exe') +
          '" "' + (Join-Path $workspace 'src\\windows-session-cli.js') + '"'
        $markerState = if (!$marker) { 'missing' } elseif (!$marker.Enabled) { 'disabled' }
          elseif ($marker.Definition.Actions.Count -ne 1 -or
            $marker.Definition.Actions.Item(1).WorkingDirectory -ne $workspace -or
            $marker.Definition.Actions.Item(1).Path -ne (Join-Path $env:SystemRoot 'System32\\wscript.exe') -or
            $marker.Definition.Actions.Item(1).Arguments -ne $markerArgs -or
            (Resolve-TaskSid $marker.Definition.Principal.UserId) -ne $owner -or
            [int]$marker.Definition.Principal.LogonType -ne 3 -or
            [int]$marker.Definition.Principal.RunLevel -ne 0 -or
            @($marker.Definition.Triggers | Where-Object { $_.Type -eq 0 -and $_.Subscription -cne $wakeSubscription }).Count -gt 0 -or
            @($marker.Definition.Triggers | Where-Object { $_.Type -eq 9 -and (Resolve-TaskSid $_.UserId) -ne $owner }).Count -gt 0 -or
            ((@($marker.Definition.Triggers | Where-Object Enabled | ForEach-Object { [int]$_.Type } | Sort-Object) -join ',') -ne '0,9')) { 'invalid' }
          else { 'enabled' }
        @{ state = $state; marker = $markerState; running = ($task.State -eq 4); workspace = $task.Definition.Actions.Item(1).WorkingDirectory } | ConvertTo-Json -Compress
      }
    `;
    const { stdout } = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true, timeout: 8000, maxBuffer: 8192 });
    const result = JSON.parse(stdout.trim());
    if (!['enabled', 'paused', 'not-installed', 'unknown'].includes(result.state)) throw new Error();
    if (['enabled', 'paused'].includes(result.state) &&
        (typeof result.workspace !== 'string' || !path.isAbsolute(result.workspace))) return { state: 'unknown' };
    if (result.workspace && path.resolve(result.workspace).toLowerCase() !== path.resolve(root).toLowerCase()) {
      return { state: 'different-installation', ...(includeWorkspace ? { workspace: result.workspace } : {}) };
    }
    return { state: result.state, running: result.running === true, marker: result.marker };
  } catch { return { state: 'unknown' }; }
}

export async function automationReadiness(directory, config) {
  try { validate(config); } catch { return { ready: false, reason: 'Complete local configuration first.' }; }
  if (config.permissionConfirmed !== true) return { ready: false, reason: 'Confirm site permission before enabling automation.' };
  if (!(await currentVerificationStatus(directory, config)).liveChecksPassed) {
    return { ready: false, reason: 'Complete supervised validation in the configured browser mode.' };
  }
  return { ready: true, configurationId: configurationId(config) };
}

export async function activationReadiness(directory, config) {
  const primary = await automationReadiness(directory, config);
  if (!primary.ready || config.accounts?.sister?.enabled !== true) return primary;
  const sister = accountContext(directory, config, 'sister');
  if (typeof config.selectors?.identity !== 'string' || !config.selectors.identity.trim() ||
      typeof sister.config.selectors?.identity !== 'string' || !sister.config.selectors.identity.trim() ||
      !await dualBindingsReady(directory)) {
    return { ready: false, reason: 'Bind distinct identities for both accounts before enabling.' };
  }
  const readiness = await automationReadiness(sister.directory, sister.config);
  return readiness.ready ? primary : { ready: false, reason: 'Complete sister account validation before enabling.' };
}

const outcomes = { 'attempt-started': 'Attempt started', 'cycle-completed': 'Update completed', 'cycle-failed': 'Update failed', 'recovery-failed': 'Recovery failed', 'recovery-restored': 'Original name restored' };
const reasons = {
  'browser-minimize-failed': 'Chrome could not be minimized. The attempt stopped before opening the profile.',
  'other-fields-changed': 'Another editor field changed before Save. No save was sent.',
  'editor-changed-before-save': 'The editor changed before Save. No save was sent.',
  'editor-unavailable': 'The profile editor did not become available. Recovery can retry in an eligible window.',
  'unexpected-editor': 'The opened editor could not be verified as Basic details.',
  'network-unavailable': 'Network connection unavailable. The scheduler will retry when eligible.',
  'site-maintenance': 'Site maintenance response received. Waiting for the retry deadline.',
  'local-storage-unavailable': 'Local storage was unavailable. Recovery will be retried when eligible.',
  'unexpected-profile-origin': 'Browser left the configured profile site; update stopped',
  'authentication-required': 'Manual login or security check required', 'access-restricted': 'Access restricted; manual attention required',
  'name-conflict': 'Profile changed; manual reconciliation required', 'name-validation-rejected': 'Site rejected the temporary value',
  'save-unconfirmed': 'Save confirmation missing; reconcile before another write', 'process-interrupted': 'Previous process was interrupted',
  'browser-operation-failed': 'Browser operation failed', 'browser-launch-failed': 'Browser could not start',
  'site-unavailable': 'Site temporarily unavailable', 'security-state-unavailable': 'Security state could not be checked'
};

export function activityDisplay(row) {
  return {
    at: new Date(row.at).toISOString(), action: row.mode === 'minute-test' ? 'Test cycle' : row.action === 'recovery' ? 'Recovery' : 'New cycle',
    outcome: outcomes[row.outcome], explanation: row.reason ? reasons[row.reason] ?? 'Stopped; inspect local setup and recovery status' : outcomes[row.outcome]
  };
}

export async function operationStatus({ root, directory, now = Date.now(), taskStatus = windowsTaskStatus, historySummary, config: selectedConfig }) {
  const config = selectedConfig ?? await readJson(path.join(root, 'config.local.json'), {});
  let readiness;
  try { readiness = await automationReadiness(directory, config); }
  catch { readiness = { ready: false, reason: 'Validation evidence is unreadable. Inspect local setup.' }; }
  const scheduler = await taskStatus(root);
  const channel = config.browserChannel ?? 'msedge';
  let sessionSaved = false;
  if (['chrome', 'msedge'].includes(channel)) {
    try { await fs.access(path.join(directory, 'browser', channel)); sessionSaved = true; } catch { /* No session yet. */ }
  }
  const account = { sessionSaved, browser: channel === 'chrome' ? 'Chrome' : 'Edge' };
  let setup;
  try { setup = await currentVerificationStatus(directory, config); } catch { setup = { liveChecksPassed: false }; }
  try {
    const state = await readJson(path.join(directory, 'state.json'), {});
    const pending = publicCycleStatus(await readJson(path.join(directory, 'pending-cycle.json'), null));
    const savedBudget = await readJson(path.join(directory, 'budget.json'), null);
    const budget = budgetStatus(savedBudget, now);
    const failure = savedBudget?.attempts.at(-1);
    const automaticRetry = failure?.outcome === 'failed' && (!savedBudget.blocked ||
      isRecoverableFailure(failure.reason) || canRecheckNextWindow(failure.reason));
    const manualAttention = savedBudget?.blocked && !automaticRetry &&
      !(Date.parse((await readVerification(directory)).checks.supervisedCycle?.at) > Date.parse(failure.failedAt));
    const lastFailure = {
      'unexpected-profile-origin': 'The profile redirected away from the expected site. Check the dedicated login and run supervised validation.',
      'authentication-required': 'The dedicated browser needs sign-in or security verification.',
      'access-restricted': 'The site restricted access. Check the shared hold and retry deadline.'
    }[failure?.reason];
    const testSession = await readJson(path.join(directory, 'minute-test.json'), null);
    if (testSession) validateTestSession(testSession);
    if (!pending.pendingCycle && testSession?.lastAttemptAt) {
      const next = Date.parse(testSession.lastAttemptAt) + config.minimumIntervalMinutes * 60000;
      if (next > now && next > (Date.parse(budget.nextEligibleAt) || 0)) {
        budget.nextEligibleAt = new Date(next).toISOString();
        budget.budgetState = 'completed';
      }
    }
    const metrics = historySummary ? await historySummary(now) : summarizeHistory(await readHistory(directory), now);
    return { enabled: config.enabled === true, readiness, scheduler, account, setup, localStateValid: true,
      lastOutcome: ['running', 'success', 'failed'].includes(state.status) ? state.status : 'never-run',
      automaticRetry: automaticRetry === true,
      manualAttention: manualAttention === true,
      ...(failure?.outcome === 'failed' && lastFailure ? { lastFailure } : {}),
      pendingCycle: pending.pendingCycle, restorationRequired: pending.restorationRequired,
      ...budget, ...metrics };
  } catch {
    return { enabled: config.enabled === true, readiness: { ready: false, reason: 'Local state is unreadable; inspect recovery and history.' },
      scheduler, account, setup, localStateValid: false };
  }
}
