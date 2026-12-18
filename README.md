# Naukri Profile Scheduler

> **V2 rollout.** The single-account setup below remains the default. The optional second account uses its own saved browser login and history, with the same Windows worker and one shared schedule. Complete supervised validation for both accounts before enabling it.

## V2 engineering handoff

- [Product requirements](docs/PRD.md) defines the approved behavior, including what happens when one account cannot run.
- [Implementation checkpoints](docs/IMPLEMENTATION-PHASES.md) assigns engineering work, review checkpoints, and rollout responsibilities.
- [Validation and release checklist](docs/VALIDATION.md) defines the evidence required to approve the implementation and enable both accounts.

A local Windows app that runs a verified update on your own Naukri profile and tracks the result in a dashboard. Each cycle opens **Basic details**, adds a period to the **Name** field, saves, then restores and verifies the exact original name. The two saves count as one completed update.

Setup is required on each computer. The repository supplies the application and installer. You supply your own browser login, page selectors, and validation results.

## How it works

| Component | Job |
| --- | --- |
| **Windows Task Scheduler** | Starts the Node.js worker in your signed-in Windows session. A companion task records sign-in and wake events. A five-minute backup trigger starts the worker if needed. |
| **Node.js worker** | Checks the On/Off setting, validation, and saved attempt limits before opening a browser. It records results and prioritizes restoring the original name if a cycle is interrupted. |
| **Playwright + Chrome or Edge** | Uses a dedicated browser session to open the profile editor, perform the two saves, and verify the restored value. |
| **Local dashboard** | Shows worker status, update totals, failures, and pending recovery. The worker can run after you close the dashboard. |

Windows launches the worker, and Node.js decides when a profile update is eligible. Your browser session, settings, and run history stay in the project on your computer.

### Optional second account

Keep the workflow Off during setup. In `config.local.json`, the primary account keeps the top-level browser settings. Add an `accounts.sister` object with `enabled: true`, the sister account's browser settings if different, and its own `permissionConfirmed` after confirming site permission. Each owner signs in manually to their dedicated browser.

Follow the [two-account validation steps](docs/SUPERVISED-VALIDATION.md) to configure a stable identity selector for each account, bind each login, and verify the scheduled browser mode. Use `--account sister` after `--` in npm commands to target the second account. The dashboard shows both account summaries together, and the account picker selects the detailed history. The On/Off switch controls both accounts.

Choose a shared timer target from 5 to 120 minutes. Each batch draws an interval within five minutes of the target, with a minimum interval of five minutes. A target of 30 means 25–35 minutes, and a target of 5 means 5–10 minutes. Saving a new target preserves the current batch and retry budgets. Set `accountLabel` and `accounts.sister.label` in local config to customize the dashboard names.

## 1. Install on Windows

You need **Windows**, **PowerShell**, **Node.js 22 or newer** with npm, and **Google Chrome or Microsoft Edge**. Download the repository ZIP from GitHub and extract it to a folder you own, or clone it with Git. Open PowerShell in the project folder, where `package.json` is located.

```powershell
npm ci
if (-not (Test-Path config.local.json)) {
    Copy-Item config.example.json config.local.json
}
```

Keep the checkout at a stable path once you install the Windows tasks. Their actions point to this folder.

## 2. Connect your browser and configure the editor

On Windows, run `.\scripts\protect-project.ps1` before signing in so the saved browser profile inherits private permissions.

Open `config.local.json`. Set `enabled` to `false` during setup, choose `chrome` or `msedge` for `browserChannel`, and choose a browser mode. With `headless: false`, the browser window can appear during a run. With `headless: true`, it runs without a window.

```powershell
npm run login
npm run inspect
```

Sign in manually in the dedicated browser. Click **Resume** in Playwright Inspector when finished. Use the inspector to identify the selectors on your own authenticated profile. The example leaves these blank because they need to match the actual page.

| Setting | What it identifies |
| --- | --- |
| `edit` | The Edit control in the top profile card |
| `editor` | The dialog container for **Basic details** |
| `name`, `close`, `save` | The Name input, close control, and Save button inside that dialog. Use a CSS selector for `name`. |
| `heading` | Optional selector inside the dialog when **Basic details** is plain text rather than an accessible heading |
| `success` | The fresh success message, required in the default `toast-and-editor` confirmation mode |
| `challenge`, `validationError` | Optional page selectors for authentication challenges and validation errors |

For a redacted list of controls, use `npm run inspect -- --report`. If saves do not display a repeat confirmation message, the `persisted-editor` confirmation mode verifies the value by reopening the profile. See the [setup guide](docs/SUPERVISED-VALIDATION.md) for details.

## 3. Verify before scheduling

Run `npm run check-setup`, then choose **one** read-only check for the mode in your config.

```powershell
npm run verify                 # headless: false
npm run verify -- --background # headless: true
```

The read-only check opens the editor without saving. In live testing, Naukri returned HTTP 403 for headless Chrome while the visible check passed. If your chosen mode fails, resolve it before continuing. If you switch modes, validate the mode you intend to run.

Once the read-only check passes and you have confirmed Naukri permits the workflow, set `permissionConfirmed` to `true` for the selected account. Keep the workflow Off for a supervised check. With two accounts, use the appropriate `--account primary` or `--account sister` flag on each verification command.

```powershell
npm run verify-save
npm run status
```

This makes real profile edits in the configured browser mode. Confirm the original name is restored and that `npm run check-setup` reports `liveChecksPassed: true`. If the attempt fails or restoration is pending, resolve it before enabling the schedule. Set `enabled` back to `false` until you are ready to turn on scheduled updates.

## 4. Install and confirm the schedule

From the project folder, run the permissions script and installer as the Windows user who will run the workflow. The permissions script restricts access to the checkout and its browser session. Clone into a folder under your own Windows user profile. The task installer rejects checkouts that another Windows user could replace through a writable parent folder.

```powershell
.\scripts\protect-project.ps1
.\scripts\install-task.ps1
Get-ScheduledTask -TaskName 'NaukriProfileScheduler*'
npm run dashboard
```

Expect two Windows tasks, **NaukriProfileScheduler** and **NaukriProfileScheduler-Session**. Run `npm run dashboard` from the same folder used by the Windows tasks. Open the private link printed by that command, check that the worker is active, and turn the workflow **On**. If the Windows tasks use the protected `NaukriProfileScheduler` folder under your Windows user profile, start the live dashboard there or use its Windows shortcut. Use the next eligible time and recent activity to check the first scheduled result. The worker runs in your signed-in Windows session while the computer is awake.

The five-minute backup trigger checks whether the worker needs to start. It is separate from the profile update schedule. During normal scheduled operation, the worker selects the next 25–35 minute interval and stores it locally. An already saved interval remains in effect until that cycle finishes. Sign-in or wake can signal a fresh cycle when the saved state allows it. The worker checks pending restoration and retry limits first.

## Daily use and troubleshooting

| If you want to… | Do this |
| --- | --- |
| Stop future updates | Turn **Off** in the dashboard. A cycle already in progress may finish restoring the name. |
| Check a failure or pending restoration | Check the dashboard's account activity, or run `npm run status -- --account primary` (use `sister` for the second account). A pending restoration is retried automatically when eligible. |
| Wi-Fi disconnected, site temporarily unavailable, or editor timeout | Leave the workflow On. The worker observes its existing retry budget and resumes at an eligible window. A maintenance `Retry-After` deadline pauses both accounts until it expires, even after an interrupted state write. Expired maintenance holds also clear when the workflow is Off. |
| Laptop shuts down, sleeps, or the worker unexpectedly exits | Sign in again. Windows starts the worker and the five-minute watchdog restarts it if necessary. The saved attempt budget and recovery journal survive the interruption. |
| Local storage unavailable | Restore access or free disk space. The worker will retry when it can safely persist and read the recovery state. |
| Refresh an expired login | Turn Off, run `npm run login -- --account primary` (or `sister`), and complete verification yourself. If a restoration is pending, run `npm run recover -- --account primary` (or `sister`) when eligible, then follow the browser verification steps in section 3 before turning On. |
| Shared access-restriction hold | Wait for the displayed deadline, if present, and confirm the restriction has cleared before using Resume. |
| Change the browser, mode, or selectors | Run the matching read-only check and supervised validation again. |
| Pause or remove the Windows tasks | Use `.\scripts\install-task.ps1 -Pause` to pause the worker, `-Resume` to resume, or `-Remove` to uninstall the tasks. |

A transient failure can receive one retry after at least 60 seconds. Security challenges, access restrictions, and conflicting profile changes stop automatic retries. If a run is interrupted between saves, the period can remain visible until restoration succeeds.

The dashboard may show failures even while the worker is recovering. A successful recovery counts once when the temporary edit was verified and the original name was restored. If a browser exit could not be confirmed, the worker checks for its dedicated browser processes and resumes automatically once they are confirmed gone. Older holds and genuine security restrictions can require manual confirmation. Keep the original account session and local recovery files intact. The scheduler never needs an AI subscription to run, retry, restore, or show its dashboard.

If an account requires manual sign-in, turn Off in the dashboard, let an active attempt finish, and run these commands from the installed folder. Replace `primary` with `sister` for the other account.

```powershell
npm run login -- --account primary
npm run status -- --account primary
# Only if restoration is pending and the budget is eligible:
npm run recover -- --account primary
# Once restored, at the next eligible time:
npm run verify -- --account primary
npm run verify-save -- --account primary
```

Add `--background` to `verify` if the selected account uses `headless: true`. Turn the workflow On after the supervised check passes. If the site rejects a name or its editor changes, complete the necessary manual correction and repeat the checks. A genuinely damaged recovery journal requires reviewing the original name before further writes.

Keep `config.local.json` and `.local/` private. Each computer needs its own login and validation. Use one active computer per account because run limits are stored locally.

[Detailed operation and uninstall guide](docs/OPERATION.md) · [System architecture](docs/ARCHITECTURE.md) · [Retry and recovery rules](docs/RETRY-POLICY.md)
