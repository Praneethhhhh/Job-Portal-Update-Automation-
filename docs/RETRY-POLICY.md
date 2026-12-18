# Strict hourly retry policy

## V2 account budgets and shared holds

This section specifies V2. The policy below records the original hourly and manual workflow. The current 25–35 minute scheduled cadence is documented in [dashboard and scheduling](DASHBOARD-AND-SCHEDULING.md).

| Condition | Effect in V2 |
| --- | --- |
| Transient first failure | Persist the failure and make one retry eligible at least 60 seconds after failure. Finish the account's eligible attempts before handing off to the other account. Use the existing budget and journal to decide between recovery and a fresh attempt. |
| Second failure or expired retry window | Preserve the journal and close that account's attempts for the current window. Reconsider pending restoration at the next eligible shared batch. |
| Login, OTP, or CAPTCHA required, wrong identity, conflicting edit, failed validation, or invalid account state | Put that account in manual attention. The other account remains eligible. A fresh timer or wake signal cannot clear the underlying condition. |
| Site access restriction or rate limit | Persist a shared hold and stop new attempts on both slots. Honor a supplied `Retry-After`. Reconstruct the hold from recorded attempt failures if the shared hold write was interrupted. Require an explicit operator resume after the restriction clears, and record which attempts were acknowledged. A browser-close recovery cannot override an unresolved restriction. |
| HTTP 503 with Retry-After | Persist a shared maintenance hold, honor the deadline even if a shared hold write was interrupted, and automatically reconsider eligibility afterward. The expired hold can clear while the workflow is Off or during a supervised check. A simultaneous access restriction takes precedence. |
| Browser closure unconfirmed | Hold both slots until the dedicated browser session is proven closed and the shared lock is available. The worker automatically rechecks current-format holds. Older holds require operator confirmation. |
| Browser security state or account identity temporarily unavailable | Do not retry in the same window. A later window may open a fresh session and verify security and the bound identity before writing. Confirmed challenges and identity mismatches remain manual attention. |
| Unexpected shutdown during history append | Preserve an interrupted final fragment separately and reconcile from the durable attempt and recovery journal. Fully written corrupt records still require manual repair. |

A manual save, recovery, or supervised live check uses the selected account's existing budget and cannot bypass an active hold or pending recovery. Preserve the 60-minute minimum for ordinary manual windows, the scheduled interval for scheduled windows, and the existing post-test guard. A skipped slot due to setup, a lock, or elapsed eligibility does not consume an attempt. Interrupted reservations retain their slot and use the persisted failure time or the detection time if the failure time is unknown.

## Authority and implementation status

This requirement takes precedence over earlier no-retry language and recovery exemptions. The persisted budget, bounded CLI retry and local tests are now implemented in Phase 2. Live compatibility and unattended scheduling remain unverified; scheduling stays inactive until Phases 3–4.

## Budget and timing

The owner explicitly requested a temporary one-minute live test. `npm run test-minute` is a separate bounded mode: two visible cycles only, a 60-second wait after the first completed cycle, the existing five-second waits after Save, and no automatic retry. It uses a separate test budget and a five-minute session deadline, retains shared recovery/history/locking, and leaves the normal workflow Off. It does not rewrite the normal 60-minute budget. Normal activity is blocked during the test and for the configured normal interval after its last attempt. The rules below continue to govern ordinary scheduling and manual save/recovery commands.

- Each hourly window permits at most two workflow attempts: the initial attempt and one retry only if the first fails for a retryable reason. A successful initial attempt ends the window immediately.
- A window begins when its first attempt is reserved and lasts 60 elapsed minutes; it is not a wall-clock hour bucket. For example, an initial attempt at 10:20 and a retry at 10:21 permit no third attempt before 11:20.
- Wait 60 seconds **after the failure**, using a persisted `failedAt` timestamp, before the single retry. An attempt that runs for 90 seconds must still wait another 60 seconds. This is a local operational default, not a claim that Naukri approves this frequency. If the delay extends beyond the window, do not replay its retry; enter the next eligible window once, no sooner than the end of the failure delay. The hourly window remains anchored to the original attempt start.
- Wait at least 60 seconds after successful completion as well, including when Windows signals a new sign-in or wake before the previous attempt's completion cooldown has elapsed.
- For interrupted processes or legacy failed records with unknown failure time, persist detection time as `failedAt` and wait 60 seconds from that point. Restarting again must not reset that timestamp.
- Both normal edits and restoration use the same budget. After the second failure, stop all workflow attempts for the remainder of that window, including recovery. Retain the journal and show unresolved restoration on the dashboard.
- A complete two-save sequence is one workflow attempt, not two attempts. The retry must reconcile the original attempt before deciding whether further writes are needed; it must not blindly repeat both saves.
- Persist the window start, attempt count, attempt IDs and next eligible time before browser interaction. Crashes consume the reserved attempt. Restarting the worker or running a manual command keeps the current budget. A new Windows sign-in or wake signal can open a fresh window once, including after retryable failures. Pending restoration takes priority. A sign-in or wake does not clear a manual-attention block.
- Use the exclusive lock around reservation and execution. Overlapping or budget-blocked invocations are skips, not additional failed attempts. Do not enable Task Scheduler automatic restart-on-failure or nested browser retries.

## Retry eligibility and reconciliation

Transient navigation or network failures, ambiguous submission confirmations, and a detected editor change before Save can use the one retry. If the app stopped before the first Save, it can start the cycle again in a fresh editor. If submission may have occurred, it must freshly observe the persisted Name first:

| Observed state | Retry behavior |
|---|---|
| No pending journal, first attempt failed before mutation | Start the same scheduled cycle within remaining budget |
| Original Name, no verified temporary change | End and reconcile the interrupted cycle without making another temporary change |
| Recorded temporary Name | Restore the exact original and verify; do not append another period |
| Original Name after restore | Finalize once, without another submission |
| Unexpected Name or corrupt journal | Stop for manual reconciliation; do not retry edits |

Login/OTP/CAPTCHA, access denial or rate limiting, profile validation rejection, wrong/ambiguous editor and missing permission/configuration stop immediately; they do not require using the second attempt. A rate-limit signal must not be bypassed with the generic retry delay. Security challenges require manual attention before later execution.

Restoration has priority over starting new updates when a budget slot is available, but it cannot exceed two attempts in the window. This means a temporary period can remain visible until the next window or manual correction on Naukri if both attempts fail. Do not promise immediate restoration after that limit.

## Dashboard and history

Show attempt `1/2` or `2/2`, retry pending, budget exhausted/waiting until a timestamp, and pending restoration. Store each failed attempt separately. Show completed updates separately from failed attempts: one cycle can contain a failed attempt and later finish successfully. Count completed cycles once by stable cycle ID; both saves together remain one update. Keep recovery activity identifiable and never include names in logs or dashboard output.

## Required tests

- First success: one attempt, no retry.
- Transient first failure then success: exactly two attempts.
- Two failures: no third read, navigation or save before the next window.
- Interrupted window survives restart, repeated sign-in, resume and manual commands.
- Ambiguous first save: retry observes current Name and restores rather than appending twice.
- Both recovery attempts fail: retain pending journal, stop and defer to next window.
- Security challenges and conflicts do not trigger automatic retries.
- Test 10:20/10:21 failures and a 11:00 trigger: blocked until 11:20.
- Budget exhaustion and subsequent successful recovery do not duplicate dashboard counts.
