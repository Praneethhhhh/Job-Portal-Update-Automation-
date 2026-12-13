# Phase 3: supervised validation

Validation for a bound slot is tied to that account identity. After upgrading from validation records that lack an account identity, or after deliberately binding a replacement account, repeat the configured-mode dry run and supervised save before enabling the slot. Resolve pending recovery against the original account before changing the binding. If a bound account has an older pending journal without an identity fingerprint, confirm and restore the original name manually before resuming.

## V2 supervised onboarding and reconnect

Use the commands below for V2 onboarding. The numbered guide farther down documents v1.

1. Turn shared scheduling Off for first-time dual-account setup. Verify that any reserved attempt has finished. Keep the primary login in its existing browser directory. Set `accounts.sister.enabled` to `true` to make the slot available to the commands below while the global switch stays Off. Inspect both slots for pending recovery, then have your sister open `npm run login -- --account sister` on the scheduled laptop and complete sign-in herself.
2. Use read-only inspection to confirm a stable, authenticated account identifier that distinguishes the two accounts. During a targeted login, have each owner confirm the account displayed in the browser before saving that slot's first private binding. Verify that a missing, duplicate, or mismatched identity causes the targeted check to fail. If the live UI does not expose a suitable identifier, leave dual-account mode disabled and record the blocker for review.

   Set `selectors.identity` in the selected slot's local settings to one visible element whose text is the stable identifier. It must remain readable on the profile page while Basic details is open. Use `npm run login -- --account primary --bind-identity` or the same command with `sister`. Resume the inspector after confirming the account. The binding stores a fingerprint locally and refuses to overwrite a different binding or reuse the other slot's identity.
3. Run `npm run check-setup -- --account primary` and `npm run check-setup -- --account sister`. Run the read-only `verify` command for each slot using its configured browser mode, including `--background` only for a configured headless mode. Confirm exact editor, expected account, and scope. Confirm site permission for the two-save workflow before either supervised write.
4. Run `npm run verify-save -- --account primary` and `npm run verify-save -- --account sister` separately while shared scheduling remains Off. Each is an explicit supervised attempt. Verify exact restoration, unchanged other fields, and a successful per-account validation result. A cooldown or a pending journal must be resolved under the existing policy before validating a fresh cycle.
5. For reconnect, target the affected slot with `login` and sign in as its bound owner. Recheck the identity and run the appropriate read-only verification before clearing that account's login hold. Browser mode, selector, or binding changes require fresh validation before unattended operation. Resolve pending recovery under the original verified identity before any deliberate rebind. Use [operation](OPERATION.md) for cutover and rollback.

The validation commands are implemented. Actual Naukri login, selectors, permission and live behavior still require the account owner. Scheduling remains inactive until those checks and Phase 4 are complete.

## 1. Inspect setup without opening a browser

Run `npm run check-setup`. This reads local configuration, journal, budget, lock and history and reports fixed, non-sensitive checks. It never edits configuration, launches a browser, resets state or makes network requests. Node.js 22+, configured selectors and an installed supported browser are needed. Browser installation and authentication are tested when you run the browser checks; a session directory alone proves neither.

If configuration is absent, copy `config.example.json` to `config.local.json`. Keep `enabled` false during setup. Use `npm run login` to authenticate manually and `npm run inspect` to inspect the actual controls. Configure the required selectors described in the README. Confirm the exact Basic details heading and the top identity-card Edit control. Do not infer selector correctness from a URL or screenshot.

If a journal or lock exists, inspect `npm run status` and the recorded lock PID. Reconcile recovery within the existing budget. Never remove journals or budgets to make validation eligible.

## 2. Verify the selected browser mode

Run `npm run verify`, observe the dedicated visible browser, and confirm the correct dialog opened. It reads the Name field and locates Save without filling or submitting. For a configuration using headless mode, use `npm run verify -- --background` instead. These commands work while Off, share the browser lock, and do not consume workflow budget.

Each command records passed/failed evidence and exits nonzero on failure. Raw errors and Name values are not written to evidence. Fix a failed check before proceeding. A browser that closes unexpectedly or encounters authentication requires manual inspection; the verification command does not retry it.

## 3. Supervise one full cycle

Establish permission for the actual two-edit workflow separately. Set `permissionConfirmed` and `enabled` to the JSON boolean `true`, then run `npm run verify-save`. This command makes real edits in the configured browser mode. It requires the passing read-only check for the configured mode and executes exactly one attempt. Changing `headless` requires a fresh supervised cycle in that mode. Older supervised results without a recorded mode also require a fresh cycle.

Observe the temporary full stop, both submissions and exact restoration. A successful new cycle records `supervisedCycle: passed`. Lost confirmations, conflicts or recovery-only work cannot establish fresh-cycle validation. A cooldown skip preserves prior evidence but does not claim a new successful check. If a failure leaves pending recovery, inspect status and use the existing recovery command when eligible; this verifier will not automatically retry. Turn `enabled` false after supervised testing.

## 4. Review evidence and remaining manual checks

Run `npm run check-setup` again. `.local/validation.json` stores only check names, timestamps, statuses and a SHA-256 hash of the relevant configuration. Selector ordering and activation toggles do not invalidate evidence. Changes to URL, selectors, browser, timeout or interval do. Rerunning the read-only check for the previously supervised browser mode clears prior supervised-cycle evidence so the new sequence needs a fresh live check. Treat the evidence as local operational records, not tamper-proof certification.

Before marking Phase 3 complete, separately observe background live execution while using another application, exact preservation of other fields, expired-session handling and recovery after an interrupted save. Verify permission manually. The `liveChecksPassed` flag records that the configured browser mode passed its read-only check and supervised cycle. Phase 4 implements and validates scheduling and the local dashboard.
