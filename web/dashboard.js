const $ = id => document.getElementById(id);
const accessKey = location.hash.slice(1);
function request(url, options = {}) {
  const headers = new Headers(options.headers);
  if (accessKey) headers.set('Authorization', `Bearer ${accessKey}`);
  return fetch(url, { signal: AbortSignal.timeout(12000), ...options, headers });
}
const time = value => value ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Calcutta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(value)) : 'No record yet';
const budgetLabels = { ready: 'Ready for an eligible attempt', completed: 'Window completed', 'retry-wait': 'Waiting before the single retry', 'retry-ready': 'Single retry eligible', exhausted: 'Two attempts used · waiting for next window', 'manual-attention': 'Stopped · manual attention required' };
function budgetLabel(account) {
  return account.automaticRetry && account.budgetState === 'manual-attention' ? 'Waiting for next window' : budgetLabels[account.budgetState];
}
let state, busy = false, loading = false;
let activityLoading = false, pageIndex = 0, nextCursor = null;
let cursors = [null];
let selectedAccount = 'primary';
let activityGeneration = 0;
let displayedActivityRevision;
function showError(message) { $('error').textContent = message; $('error').hidden = !message; }
function renderScheduleRange() {
  const input = $('schedule-minutes');
  const minutes = input.valueAsNumber;
  $('schedule-range').textContent = input.validity.valid
    ? `${Math.max(5, minutes - 5)}–${minutes + 5} minutes. Applies to the next window.`
    : 'Choose a whole number from 5 to 120 minutes.';
  $('save-schedule').disabled = busy || !state || !input.validity.valid || minutes === state.scheduleTargetMinutes;
}
function accountNeedsAttention(status, slot, account) {
  if (!account.readiness.ready || account.manualAttention) return true;
  if (account.automaticRetry && (!status.hold || status.hold.reason === 'site-maintenance')) return false;
  if (account.restorationRequired) return true;
  if (status.batchStates?.[slot] !== 'attention') return false;
  const verifiedSinceBatchOpened = account.lastOutcome === 'success' &&
    Date.parse(account.lastCompletedAt) > Date.parse(status.batchStartedAt);
  return !verifiedSinceBatchOpened;
}
function renderAccounts(status) {
  const overview = $('account-overview');
  overview.hidden = !status.accounts?.sister;
  if (overview.hidden) return;
  const cards = Object.entries(status.accounts).map(([slot, account]) => {
    const card = Object.assign(document.createElement('article'), { className: 'account-card' });
    const title = Object.assign(document.createElement('h3'), { textContent: `${status.accountLabels[slot]}’s dashboard` });
    const attention = accountNeedsAttention(status, slot, account);
    const readiness = attention ? 'Needs attention' : account.automaticRetry
      ? account.restorationRequired ? 'Recovery scheduled' : 'Retry scheduled' : 'Ready';
    const result = { running: 'Attempt in progress', success: 'Original name restored', failed: 'Last attempt failed' }[account.lastOutcome];
    const badge = Object.assign(document.createElement('span'), { className: `account-badge${attention ? '' : ' ready'}`, textContent: readiness });
    const heading = Object.assign(document.createElement('div'), { className: 'account-heading' });
    heading.append(title, badge);
    const metrics = Object.assign(document.createElement('dl'), { className: 'account-metrics' });
    for (const [label, key, style] of [
      ['Completed today', 'completedToday', ' completed'], ['Completed all time', 'completedTotal', ''],
      ['Failed attempts today', 'failedToday', ''], ['Failed attempts all time', 'failedTotal', '']
    ]) {
      const metric = document.createElement('div');
      metric.append(Object.assign(document.createElement('dt'), { textContent: label }),
        Object.assign(document.createElement('dd'), { className: style.trim(), textContent: account[key] ?? '—' }));
      metrics.append(metric);
    }
    const footer = Object.assign(document.createElement('div'), { className: 'account-footer' });
    footer.append(...[
      account.restorationRequired ? 'Original name restoration pending' : result ?? 'No recorded outcome',
      `Account last updated: ${time(account.lastCompletedAt)}`,
      `${account.attemptsUsed ?? '—'} / 2 attempts · ${budgetLabel(account) ?? 'Budget unavailable'}`
    ].map(textContent => Object.assign(document.createElement('p'), { textContent })));
    card.append(heading, metrics, footer);
    return card;
  });
  overview.replaceChildren(...cards);
}
function render(status) {
  if (!state || $('schedule-minutes').valueAsNumber === state.scheduleTargetMinutes) {
    $('schedule-minutes').value = status.scheduleTargetMinutes;
  }
  state = status;
  renderAccounts(status);
  renderScheduleRange();
  if (!status.accounts?.sister && selectedAccount !== 'primary') {
    selectedAccount = 'primary';
    resetActivity();
  }
  $('account-picker').hidden = !status.accounts?.sister;
  $('selected-totals').hidden = Boolean(status.accounts?.sister);
  for (const option of $('account-select').options) option.textContent = status.accountLabels[option.value];
  $('account-select').value = selectedAccount;
  const selected = status.accounts?.[selectedAccount] ?? status;
  const data = { ...selected, enabled: status.enabled, scheduler: status.scheduler };
  const accounts = Object.entries(status.accounts ?? { primary: status });
  const needsAttention = accounts.some(([slot, account]) => accountNeedsAttention(status, slot, account));
  const ready = accounts.some(([slot, account]) => !accountNeedsAttention(status, slot, account));
  const selectedNeedsAttention = accountNeedsAttention(status, selectedAccount, selected);
  $('account-batch-state').textContent = ({
    pending: 'Waiting for its turn', reserved: 'Attempt reserved', completed: 'Batch update completed', failed: 'Batch attempt failed',
    attention: selectedNeedsAttention ? 'Needs attention' : selected.automaticRetry ? 'Recheck in next window' : 'Account revalidated after this batch', skipped: 'Skipped in this batch', 'restored-only': 'Recovery checked; no completed update'
  })[status.batchStates?.[selectedAccount]] ?? '';
  $('shared-hold').hidden = !status.hold;
  $('hold-details').textContent = status.hold?.reason === 'site-maintenance'
    ? `Site temporarily unavailable. Automatic retry after ${time(status.hold.retryAt)}.`
    : status.hold?.reason === 'browser-close-unconfirmed'
    ? 'Confirm the dedicated browser has exited before resuming.'
    : status.hold?.retryAt ? `Check that the site restriction has cleared. Retry deadline: ${time(status.hold.retryAt)}.`
      : 'Check that the site restriction has cleared before resuming.';
  $('resume').disabled = busy || (status.hold?.retryAt ?? 0) > Date.now();
  $('resume').hidden = status.hold?.reason === 'site-maintenance' && status.hold.retryAt > Date.now();
  $('activation').setAttribute('aria-checked', String(data.enabled));
  $('activation').disabled = busy;
  $('activation-label').textContent = data.enabled ? 'On' : 'Off';
  $('workflow-title').textContent = data.enabled ? needsAttention ? 'Workflow needs attention' : 'Your workflow is On' : 'Your workflow is Off';
  $('workflow-description').textContent = !data.readiness.ready ? data.readiness.reason : selectedNeedsAttention ? (data.lastFailure ?? 'This account needs review before its next attempt.') : data.enabled ? 'Eligible attempts can run while this computer is awake and signed in.' : 'Ready when you are. Turn On to allow eligible scheduled attempts.';
  $('last-outcome').textContent = { running: 'Attempt in progress', success: 'Original name verified restored', failed: 'Attempt failed · inspect recovery and recent activity', 'never-run': 'No runs yet' }[data.lastOutcome] ?? 'Unavailable';
  $('account-session').textContent = data.account?.sessionSaved ? `Saved ${data.account.browser} session found` : 'Not connected · run npm run login';
  const requiredCheck = data.setup?.requiredDryRun;
  const mode = requiredCheck === 'backgroundDryRun' ? 'Hidden browser' : 'Visible browser';
  $('page-checks').textContent = data.setup?.[requiredCheck] === 'passed' ? `${mode} check passed` : `${mode} check required`;
  $('live-check').textContent = data.setup?.supervisedCycle === 'passed' ? 'Original name verified restored' : 'Not verified yet';
  $('recovery').hidden = !data.restorationRequired;
  $('recovery').querySelector('strong').textContent = data.automaticRetry ? 'Automatic restoration pending' : 'Restoration needs attention';
  for (const [id, key] of [['completed-today','completedToday'],['completed-total','completedTotal'],['failed-today','failedToday'],['failed-total','failedTotal']]) $(id).textContent = data[key] ?? '—';
  $('attempts').replaceChildren(document.createTextNode(data.attemptsUsed ?? '—'), Object.assign(document.createElement('small'), { textContent: ' / 2 attempts' }));
  $('budget-state').textContent = budgetLabel(data) ?? 'Local state unavailable';
  const heartbeatAge = Date.now() - Date.parse(status.worker?.at);
  const staleHeartbeat = data.scheduler.running && heartbeatAge > 180000;
  $('scheduler').textContent = { enabled: data.scheduler.running ? 'Enabled · runner active' : 'Enabled · runner stopped', paused: 'Paused in Windows', 'not-installed': 'Not installed', unknown: 'Unknown' }[data.scheduler.state] ?? 'Unknown';
  $('scheduler-note').textContent = data.scheduler.state === 'not-installed' ? 'Install after completing supervised validation.' :
    data.scheduler.marker && data.scheduler.marker !== 'enabled' ? 'Sign-in and wake task needs attention.' :
    data.scheduler.state === 'unknown' ? 'Windows scheduler status could not be read.' :
    staleHeartbeat ? `The worker has not checked in since ${time(status.worker.at)}. Check for a long-running browser attempt or a stalled worker.` :
    data.scheduler.running && status.worker ? `${status.worker.message} Last check: ${time(status.worker.at)}.` :
      'Independent of this dashboard page.';
  const workerNext = heartbeatAge < 120000 &&
    Date.parse(status.worker?.nextAt) > Date.now() ? status.worker.nextAt : null;
  const nextBatch = Date.parse(status.nextBatchAt) > Date.now() ? status.nextBatchAt : null;
  $('next-label').textContent = !workerNext && nextBatch ? 'Next scheduled batch' : 'Next eligible attempt';
  $('next-eligible').textContent = status.hold ? 'Paused by shared hold' : !data.enabled ? 'Paused by workflow switch' :
    !ready ? 'Waiting for account checks' :
    data.scheduler.state !== 'enabled' || !data.scheduler.running ? 'Waiting for Windows scheduler' :
    workerNext ? time(workerNext) : nextBatch ? time(nextBatch) : status.nextBatchAt ? 'Checking next window' :
      data.nextEligibleAt && Date.parse(data.nextEligibleAt) > Date.now() ? time(data.nextEligibleAt) : 'Eligible now';
  $('last-completed-label').textContent = status.accounts?.sister ? 'Last completed shared batch' : 'Last completed update';
  $('last-completed-note').textContent = status.accounts?.sister
    ? 'Both accounts finished this batch. Each card shows its own update time.'
    : 'A verified temporary change and restoration count as one update, even across attempts.';
  $('last-completed').textContent = time(status.accounts?.sister ? status.lastBatchCompletedAt : data.lastCompletedAt);
  $('last-refreshed').textContent = `Updated ${time(Date.now())}`;
  if (!data.localStateValid) showError('Local state is unreadable. Counts are unavailable; inspect setup and recovery before continuing.');
}
function renderActivity(records) {
  $('activity').replaceChildren();
  for (const row of records) {
    const tr = document.createElement('tr');
    for (const text of [time(row.at), row.action, row.outcome, row.explanation]) {
      const td = document.createElement('td'); td.textContent = text; tr.append(td);
    }
    const badge = document.createElement('span');
    badge.className = `result${/completed|restored/.test(row.outcome) ? ' success' : /failed/.test(row.outcome) ? ' failure' : ''}`;
    badge.textContent = row.outcome; tr.children[2].replaceChildren(badge);
    $('activity').append(tr);
  }
  $('empty').hidden = records.length > 0;
  $('activity-pages').hidden = pageIndex === 0 && nextCursor === null;
  $('activity-page').textContent = `Page ${pageIndex + 1}`;
}
function resetActivity() {
  activityGeneration++;
  displayedActivityRevision = undefined;
  activityLoading = false;
  pageIndex = 0;
  nextCursor = null;
  cursors = [null];
  $('activity').replaceChildren();
  $('empty').hidden = true;
  $('activity-pages').hidden = true;
  $('activity-error').hidden = true;
}
async function loadActivity(cursor, index) {
  if (activityLoading) return;
  const generation = activityGeneration;
  const revision = state?.accounts?.[selectedAccount]?.activityRevision;
  activityLoading = true;
  $('account-select').disabled = true;
  $('activity-error').hidden = true;
  $('activity-previous').disabled = $('activity-next').disabled = true;
  try {
    const query = new URLSearchParams(state?.accounts?.sister ? { account: selectedAccount } : {});
    if (cursor !== null) query.set('before', cursor);
    const response = await request(query.size ? `/api/activity?${query}` : '/api/activity', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const { records, next } = await response.json();
    if (generation !== activityGeneration) return;
    if (index === 0 && cursor === null) {
      cursors = [null];
      displayedActivityRevision = revision;
    }
    cursors[index] = cursor;
    pageIndex = index;
    nextCursor = next;
    renderActivity(records);
  } catch {
    if (generation !== activityGeneration) return;
    $('empty').hidden = true;
    $('activity-error').textContent = 'Activity could not load. Use Refresh to return to the newest page.';
    $('activity-error').hidden = false;
  } finally {
    if (generation === activityGeneration) {
      activityLoading = false;
      $('account-select').disabled = false;
      $('activity-previous').disabled = pageIndex === 0;
      $('activity-next').disabled = nextCursor === null;
    }
  }
}
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const response = await request('/api/status', { cache: 'no-store' });
    if ([401, 409].includes(response.status)) {
      const { error } = await response.json();
      state = null;
      resetActivity();
      $('account-overview').hidden = true;
      $('selected-totals').hidden = true;
      $('activation').disabled = $('save-schedule').disabled = $('resume').disabled = true;
      $('workflow-title').textContent = 'Live dashboard unavailable';
      $('workflow-description').textContent = error;
      $('last-refreshed').textContent = 'Live data unavailable';
      showError(error);
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    const firstLoad = !state;
    showError(''); render(data);
    const revision = data.accounts?.[selectedAccount]?.activityRevision;
    if (pageIndex === 0 && (firstLoad || displayedActivityRevision !== revision)) void loadActivity(null, 0);
  } catch {
    showError('Cannot reach the local dashboard. Check that npm run dashboard is running, then refresh.');
    $('activation').disabled = true;
    $('last-refreshed').textContent = 'Connection unavailable · displayed values may be stale';
  } finally { loading = false; }
}
$('refresh').addEventListener('click', () => { void loadActivity(null, 0); void refresh(); });
$('schedule-minutes').addEventListener('input', renderScheduleRange);
$('save-schedule').addEventListener('click', async () => {
  if (busy || !state || !$('schedule-minutes').validity.valid) return;
  busy = true;
  renderScheduleRange();
  try {
    const response = await request('/api/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.token },
      body: JSON.stringify({ minutes: $('schedule-minutes').valueAsNumber }) });
    const result = await response.json();
    if (!response.ok) showError(result.error);
    else { showError(''); render({ ...state, ...result }); }
  } catch { showError('Timer change could not be confirmed. Refresh to check the saved value.'); }
  finally { busy = false; $('activation').disabled = false; renderScheduleRange(); }
});
$('account-select').addEventListener('change', () => {
  selectedAccount = $('account-select').value;
  resetActivity();
  showError('');
  render(state);
  void loadActivity(null, 0);
});
$('resume').addEventListener('click', async () => {
  if (busy || !state?.hold || !window.confirm('Confirm the restriction has cleared or the browser has exited. Resume the existing schedule?')) return;
  busy = true;
  $('resume').disabled = true;
  try {
    const response = await request('/api/resume', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.token },
      body: JSON.stringify({ confirmed: true, holdAt: state.hold.at }) });
    if (!response.ok) showError((await response.json()).error);
    else { busy = false; await refresh(); }
  } catch { showError('Resume could not be confirmed. Refresh to check the hold.'); }
  finally { busy = false; $('resume').disabled = (state?.hold?.retryAt ?? 0) > Date.now(); }
});
$('activity-previous').addEventListener('click', () => {
  if (pageIndex > 0) void loadActivity(cursors[pageIndex - 1], pageIndex - 1);
});
$('activity-next').addEventListener('click', () => {
  if (nextCursor !== null) void loadActivity(nextCursor, pageIndex + 1);
});
$('activation').addEventListener('click', async () => {
  if (busy || !state) return;
  busy = true; $('activation').disabled = true;
  try {
    const change = { enabled: !state.enabled };
    const response = await request('/api/activation', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.token }, body: JSON.stringify(change) });
    const result = await response.json();
    if (!response.ok) { showError(result.error); return; }
    render({ ...state, enabled: result.enabled });
  } catch { showError('The change could not be confirmed. Refresh to check the saved On/Off state.'); }
  finally { busy = false; if (state) $('activation').disabled = false; }
});
refresh();
setInterval(refresh, 15000);
