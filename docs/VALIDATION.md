# Validation and release checklist

## V2 reviewer acceptance checklist

Each check below is required before declaring V2 ready for the specific release stage. Mock both accounts in fixtures with separate sessions and state directories. Use a controlled clock and capture reservations, browser open/close, Save calls, and account labels.

| Check | Required evidence |
| --- | --- |
| V2-01. Shared schedule and browser | Both accounts succeed under the same batch ID with one next scheduled time. Primary closes before sister opens. Eligible restoration goes first. Manual login or verification cannot overlap any scheduled browser. Sign-in, wake, and restart do not replay batches. |
| V2-02. Account isolation | Wrong, missing, ambiguous, and duplicate identities prevent account writes, including recovery and identity changes between saves. History, state, validation, cursor, and cookies never cross slots. Test equal display names to ensure identity binding uses a different stable value. |
| V2-03. Failures and restart | Trigger a transient primary failure and verify that its single retry waits 60 seconds after failure. Verify sister starts at least 60 seconds after primary finishes its turn, then exercises the same retry rule. Cover expiry, CAPTCHA, conflict, corrupt state, response restrictions, rate limiting, browser-close failure, and Off between accounts. Interrupt after reservation, after temporary save, and after one account completes. Verify each result is counted once and active holds survive restart. |
| V2-04. Controls and redaction | The dashboard shows one global switch, one scheduled batch time, and independent status and activity. A failure reading one slot leaves the other visible. Check loopback protections, account-scoped cursors, explicit resumes, and redaction of private values in API, CLI, and history. |
| V2-05. Upgrade and rollback | Start with copied fixture files in the v1 layout, including an active cooldown and pending recovery. Enable and disable the sister slot and verify that both histories, current budgets, and pending journals remain usable. Confirm old unqualified commands target primary. |
| V2-06. Live release | In normal Windows, run the whole test suite. In the approved live setup, verify site permission, bind both accounts, complete read-only and supervised checks for each, and observe one shared scheduled batch. Record exact restoration, separate success entries, and one subsequent scheduled time. |

The pre-implementation test run in the planning workspace hit Windows sandbox hard-link errors and browser launch failures. Run the baseline and V2 suites in a normal Windows environment for review. The existing single-account workflow has been exercised by the owner in daily use. New installations require their own supervised validation for each enabled account.

### Windows evidence from the V2 worktree

| Check | Evidence |
| --- | --- |
| Shared cadence and retry | The Windows suite covers shared cutoff and membership, the full retry delay, a busy browser without a consumed attempt, wake while a slot is pending, and expiry during reservation. The dashboard timer test verifies that a new target applies only to the next batch and that a target of five minutes produces a five to ten minute interval. |
| Isolation and recovery | Local tests cover distinct bindings, identity changes before Save, recovery priority, sister login failure while primary continues, worker interruption after budget persistence, and preserving sister state on return to primary-only operation. |
| Dashboard and controls | Local tests cover activation readiness, independent account status, named summaries shown together, account-scoped cursors, and protected resume with the batch and activation preserved. |
| Installed Windows tasks | Both tasks are enabled, run as the signed-in user at least privilege, and use the pinned, signature-verified Node binary. The worker has sign-in, unlock, wake, and watchdog triggers. The marker task has sign-in and wake triggers. Both tasks started automatically after reboot. The installer verifies the parent directory chain, and both live tasks were moved to a protected installation. |
| Live cutover | Both accounts passed supervised saves and exact restoration in visible mode. The protected worker waited out the existing cooldown and completed both accounts in the same unattended batch. Exact restoration was verified for both and the second account started 61 seconds after the first finished. |

The local tests use fixtures or intercepted browser requests. The supervised and unattended results in the table were verified separately on the installed Windows worker.

The sections below record historical v1 validation and release work.

## Phase 2 results

The suite contains state/policy/history/control tests, Phase 3 verification tests and 13 real headless Edge tests against intercepted mock routes. These cover the full two-save cycle, same-URL wrong dialog, unchanged other fields, CAPTCHA, lost confirmation/restoration, validation rejection and rate limiting. Regression cases cover login-interrupted navigation/clicks, CAPTCHA/access-restriction interruptions, uninspectable pages, a normal transient click failure, a 90-second failure followed by a full 60-second delay, late-window failures and legacy timestamp migration. No production account or Naukri request is used. Live selectors, site permission, Chrome login and scheduling remain unverified. Dashboard On/Off UI is Phase 4; Phase 2 checks the persisted activation flag before attempts and retries.

## Phase 3 tooling

The verification tests cover redacted dry-run evidence, configuration changes, failed-check invalidation, strict activation, a complete fresh supervised cycle, cooldown preservation, no automatic retry, restoration-only results, locking and corrupt state. Run `npm run check-setup` for offline diagnostics and follow [the supervised validation guide](SUPERVISED-VALIDATION.md) for actual account checks. Tooling coverage does not complete live Phase 3 validation.

## Phase 4 tooling

Operational tests cover explicit unattended readiness, On/Off without budget resets, delayed retry/exhaustion, recovery priority, no missed-hour replay, runner/workflow locks, browser shutdown under the workflow lock, pause gating, Host/Origin/CSRF validation, malformed/oversized requests and redacted corrupt-state reporting. A real Edge browser verifies local dashboard rendering, persisted On/Off and desktop/mobile layouts. Task Scheduler accepted the generated task XML in preview mode, without registration. Actual task installation, Windows lifecycle behavior and the ten-hour pilot remain manual checks in [operation](OPERATION.md).

The updated release must also pass every [strict retry-policy test](RETRY-POLICY.md), the [two-save Name workflow](NAME-UPDATE-WORKFLOW.md) tests and [dashboard/scheduling acceptance checks](DASHBOARD-AND-SCHEDULING.md). The earlier prototype checks below are historical and do not alone establish readiness. In particular, verify there is no third workflow attempt, including recovery, after two failures in a 60-minute window.

## Automated local checks

`npm test` verifies permission/activation gates, host restrictions, required selectors, minimum interval, failed-attempt cooldown, lock exclusivity/release and state round trips. These tests do not validate Naukri or Windows task execution.

## Required supervised integration checks

- Establish permission for the two-save hourly Name cycle and its bounded retry with Naukri; no approval is assumed.
- Log in manually in the dedicated browser. Confirm normal browsing remains independent.
- Inspect the actual top profile editor and configure all selectors, including challenge indicators.
- Run dry-run visible first; confirm correct editor, no value changes and no Save submission.
- Test background dry-run while using another app. Confirm no focus or input interference.
- With activation enabled, perform one supervised save. Confirm fresh success message, unchanged profile content and correct local status.
- Re-run within an hour; verify skip with no browser launch.
- Test expired session and challenge handling without attempting to bypass security controls.
- Install task, inspect its hourly trigger and interactive principal, and observe a scheduled run.
- Sleep across a trigger, resume, and verify no catch-up burst or wake request.
- Test pause, resume and uninstall. Review a ten-hour pilot for failures.

## Known limitations

Actual site controls and anti-automation behavior are unverified. No live save, approved permission, login, task registration or scheduler pilot is implied by passing unit tests. Success verifies the configured UI signal only. No increase in recruiter views is promised. Desktop notifications, log rotation, automatic stale-lock recovery and GUI onboarding remain future work.
