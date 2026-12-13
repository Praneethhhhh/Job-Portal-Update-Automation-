# Interfaces and data (Phase 2)

## V2 interface and storage requirements

The interface below is the V2 engineering contract. The remaining sections document v1 data and earlier implementation phases.

| Surface | V2 contract |
| --- | --- |
| Config | Keep global activation and existing top-level primary settings. Add an optional `accounts.sister` block for inclusion, label, browser mode/channel, selectors, and account-specific permission/validation inputs. Missing or disabled sister configuration means primary-only operation. Keep identity fingerprints in private local records. |
| Commands | Support `--account primary` and `--account sister` for `login`, `inspect`, `dry-run`, `verify`, `verify-save`, `check-setup`, `save`, `recover`, and `status`. An omitted selector targets primary. Reject an unknown slot before browser launch. All write commands use the selected account's budget, binding, and journal. The supervised `verify-save` flow allows one explicitly started attempt while scheduling is Off. Restrict the legacy setup and minute-test tools to primary-only operation and enforce the shared browser lock when they run. |
| Dashboard | Keep the loopback server and protected activation request. Status includes one shared next-batch time and redacted per-account results. Use an explicit account selector for activity pages, with each cursor scoped to its account. Add a protected `POST /api/resume` that acknowledges and clears the current shared hold under the control lock after its conditions are met. Resume preserves activation, the schedule, and budgets. Apply the existing host, origin, request size, and CSRF protections to writes. |
| Account data | Primary retains its existing `.local/` state and `.local/browser/<channel>/` session in place. Use `.local/accounts/sister/` as the sister's account root, including her own `browser/<channel>/`, budget, journal, state, validation, and JSONL history. Keep stable slot identifiers independent of display labels. |
| Shared data | Use a versioned file under `.local/` for the batch ID, next scheduled time, consumed Windows marker, membership and per-account reservation or terminal status, and any worker-wide hold. Keep private values in account-local storage. Use atomic writes, validate before reservation, and correlate per-account reservations with batch IDs. Read legacy primary records whose batch ID is absent. |

Maintain redaction across CLI, logs, history, and API responses. Retry, skipped-work, and recovery diagnostics may expose the account label, reason code, and applicable time. Keep credentials, session material, raw identity values, names, and selectors out of these outputs. The browser and account files remain Git-ignored and private to the scheduled Windows user.

No database or public HTTP API is needed. Local commands/files remain the data source. Phase 4 adds a private loopback dashboard with `GET /api/status` and protected `POST /api/activation`; it does not expose journals or browser state. Naukri is accessed through its web UI, not an undocumented API.

| Command | Behavior |
|---|---|
| `login` / `inspect` | Visible dedicated browser and Playwright Inspector; manual authentication |
| `dry-run` | Open verified Basic details; do not fill or submit |
| `save` | Full two-save cycle, or reconciliation of pending recovery; shared budget |
| `recover` | Restoration only; activation and shared budget still apply |
| `status` | Redacted last outcome, pending recovery, budget and history totals |
| `check-setup` | Offline read-only setup, recovery, budget and validation diagnostics |
| `dashboard` | Loopback On/Off control, counts, recovery, recent activity and Windows task state |
| `scheduler` | Independent polling worker using the existing durable hourly budget |
| `verify` / `verify --background` | Record visible/headless dry-run evidence without submitting |
| `verify-save` | One visible supervised two-save attempt, requiring both dry-run checks; no automatic retry |

Save/recover emit structured outcomes: `restored`, `failed`, `skipped`, `nothing-to-recover`. A transient first failure can emit `retry-scheduled` and one further result. Final failure exits 1, as do invalid state/config/lock errors; normal completion and skips exit 0. Generic CLI errors intentionally omit raw browser exception text. Status and dashboard probe Windows for enabled/paused/not-installed state and report unknown when access fails. The offline Phase 3 setup diagnostic does not probe Windows.

## Local config

`config.local.json` is ignored by Git; `config.example.json` is the template. Defaults: `enabled: false`, `permissionConfirmed: false`, `headless: true`, `browserChannel: chrome`, `minimumIntervalMinutes: 60`, `timeoutMs: 30000`. Old configs without browserChannel fall back to Edge. Allowed browser channels are chrome/msedge; timeout range is 1000–120000 ms, minimum interval at least 60 minutes.

`profileUrl` must use HTTPS and exact hostname www.naukri.com. Required nonempty selectors: `edit` (scoped top-card control), `editor` (modal), `name` (unique CSS input selector inside modal), `close` and `save` (inside modal), `success`, `challenge`, `validationError` (page-relative). The editor must expose exact accessible heading Basic details. No production selectors are guessed. Dry-run may pass with Save disabled before mutation.

## Persistence

| File under `.local/` | Contents |
|---|---|
| `browser/` | Sensitive browser session; never share or commit |
| `pending-cycle.json` | version, id, originalName, temporaryName, phase, startedAt, optional temporaryVerified |
| `budget.json` | version, window startedAt, intervalMs, cycleId, closed/blocked, attempts (id, startedAt, failedAt on failure, action, outcome, reason) |
| `state.json` | lastAttemptAt, lastSuccessAt, status, cycleId, generic lastError |
| `history.jsonl` | version, eventId, cycleId, attemptId, UTC at, action, outcome, optional phase/reason; no Name values |
| `run.lock` | PID and start time; exclusive handle prevents concurrent execution |
| `validation.json` | Phase 3 check names, statuses, timestamps and configuration hashes; no Name values or selectors |

Journal phases: prepared, temporary-submit-intent, temporary-verified, restore-submit-intent, restored. `temporaryVerified` survives later phases; restored alone does not establish a completed update. Completion event ID is stable per cycle, and failure IDs are stable per attempt. History rejects malformed records and deduplicates IDs. An interrupted history append may require manual repair; no silent truncation is performed.

Budget allows two attempts in one elapsed-time window. It is reserved before browser launch and cannot reset on CLI restart. Recovery shares that budget. Old prototype lastAttemptAt is respected during migration if no budget exists. `recover` with no pending journal is a no-op.

History outcomes: attempt-started, cycle-failed, recovery-failed, cycle-completed, recovery-restored. Failed attempts remain counted after recovery. Completed updates require a verified temporary milestone plus exact restoration; deduplicate by cycle ID. Daily metrics use Asia/Calcutta. No log retention/rotation or dashboard rendering exists yet.
