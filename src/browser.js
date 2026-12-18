import { chromium } from 'playwright';
import { WorkflowError } from './errors.js';
import { accountContext, acquireBrowserLock, hasAccountBinding, verifyAccountIdentity } from './accounts.js';
import { holdBatch, readBatch } from './batch.js';
import { setTimeout as pauseFor } from 'node:timers/promises';

const networkFailure = error => /net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|CONNECTION_(?:RESET|REFUSED|CLOSED|TIMED_OUT)|TIMED_OUT|ADDRESS_UNREACHABLE)\b/.test(error?.message ?? '');

export function createBrowserAdapter(page, config, { account, discoverSuccess = false, pause = pauseFor } = {}) {
  const s = config.selectors;
  const postSaveDelayMs = config.postSaveDelayMs ?? 5000;
  if (!Number.isFinite(postSaveDelayMs) || postSaveDelayMs < 5000 || postSaveDelayMs > 120000) throw new WorkflowError('invalid-post-save-delay');
  page.setDefaultTimeout(config.timeoutMs);
  let verifiedName = null;
  let restricted = false;
  let retryAt;
  let maintenanceUntil;
  let navigationRedirect;
  page.on('request', request => {
    if (!request.isNavigationRequest() || !request.redirectedFrom()) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
      const destination = new URL(request.url());
      if (destination.origin !== new URL(config.profileUrl).origin) navigationRedirect = 'unexpected-profile-origin';
      else if (/login|registration/i.test(destination.pathname)) navigationRedirect = 'authentication-required';
    } catch { /* The response and committed page are checked independently. */ }
  });
  page.on('response', response => {
    const status = response.status();
    const request = response.request();
    if (new URL(response.url()).origin !== new URL(config.profileUrl).origin) return;
    if (status >= 300 && status < 400 && response.headers().location && request.isNavigationRequest()) {
      // A redirect can be observed before Chromium commits the destination.
      // This prevents a timeout on about:blank from masking a security redirect.
      try {
        if (request.frame() === page.mainFrame()) {
          const destination = new URL(response.headers().location, response.url());
          if (destination.origin !== new URL(config.profileUrl).origin) navigationRedirect = 'unexpected-profile-origin';
          else if (/login|registration/i.test(destination.pathname)) navigationRedirect = 'authentication-required';
        }
      } catch { /* The committed page is independently checked below. */ }
    }
    if (![403, 429, 503].includes(status)) return;
    const value = response.headers()['retry-after']?.trim();
    if (status === 503 && !value) return;
    if (!['document', 'fetch', 'xhr'].includes(request.resourceType())) return;
    const deadline = /^\d+$/.test(value ?? '') ? Date.now() + Number(value) * 1000 : Date.parse(value ?? '');
    const valid = Number.isSafeInteger(deadline) && Number.isFinite(new Date(deadline).getTime());
    if (status === 503) {
      maintenanceUntil = Math.max(maintenanceUntil ?? 0, Date.now() + 60000, valid ? deadline : 0);
    } else {
      restricted = true;
      if (valid) retryAt = Math.max(retryAt ?? 0, deadline);
    }
  });
  async function rejectRestriction() {
    const error = new WorkflowError('access-restricted');
    error.retryAt = Math.max(retryAt ?? 0, maintenanceUntil ?? 0) || undefined;
    try { if (account) await holdBatch(account.local, error.code, error.retryAt); }
    finally { throw error; }
  }
  async function checkSecurity() {
    if (restricted) await rejectRestriction();
    if (navigationRedirect) throw new WorkflowError(navigationRedirect);
    const current = new URL(page.url());
    if (current.protocol !== 'https:' || current.origin !== new URL(config.profileUrl).origin) {
      throw new WorkflowError('unexpected-profile-origin');
    }
    if (/login|registration/i.test(new URL(page.url()).pathname) ||
        await page.locator(s.challenge || 'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [data-sitekey]').filter({ visible: true }).count() ||
        await page.getByText(/^(?:verify you are human|complete the captcha|security verification|enter (?:the )?otp)$/i).filter({ visible: true }).count()) throw new WorkflowError('authentication-required');
  }
  async function challenge() {
    await checkSecurity();
    if (maintenanceUntil) await rejectMaintenance();
  }
  async function rejectMaintenance() {
    const error = new WorkflowError('site-maintenance', true);
    error.retryAt = maintenanceUntil;
    try { if (account) await holdBatch(account.local, error.code, maintenanceUntil); }
    finally { throw error; }
  }
  async function unique(locator, unavailableCode = 'editor-unavailable') {
    if (await locator.count() > 1) throw new WorkflowError('ambiguous-editor');
    try { await locator.waitFor({ state: 'visible' }); }
    catch {
      await challenge();
      throw new WorkflowError(unavailableCode, unavailableCode === 'editor-unavailable');
    }
    if (await locator.count() !== 1) throw new WorkflowError('ambiguous-editor');
    return locator;
  }
  async function guarded(operation) {
    try { return await operation(); }
    catch (error) {
      if (restricted) {
        if (error?.code !== 'access-restricted') await rejectRestriction();
        throw error;
      }
      if (navigationRedirect) error = new WorkflowError(navigationRedirect);
      if (maintenanceUntil && ['authentication-required', 'unexpected-profile-origin'].includes(error?.code)) {
        restricted = true;
        await rejectRestriction();
      }
      if (maintenanceUntil && error?.code !== 'site-maintenance') {
        try { await checkSecurity(); }
        catch (checkError) {
          if (checkError?.code === 'access-restricted') throw checkError;
          if (['authentication-required', 'unexpected-profile-origin'].includes(checkError?.code)) {
            restricted = true;
            await rejectRestriction();
          }
        }
        await rejectMaintenance();
      }
      if (error instanceof WorkflowError) throw error;
      if (networkFailure(error) && page.url() === 'chrome-error://chromewebdata/') throw new WorkflowError('network-unavailable', true);
      // Navigation and clicks can fail because authentication changed underneath
      // them. Never turn those interruptions into transient automatic retries.
      try { await challenge(); }
      catch (checkError) {
        if (checkError instanceof WorkflowError) throw checkError;
        // A closed/uninspectable page cannot establish that retrying is safe.
        throw new WorkflowError('security-state-unavailable');
      }
      throw new WorkflowError('browser-operation-failed', true);
    }
  }
  async function navigate() {
    let response;
    const initialUrl = page.url();
    try {
      response = await page.goto(config.profileUrl, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (restricted) await rejectRestriction();
      if (navigationRedirect) throw new WorkflowError(navigationRedirect);
      if (maintenanceUntil) await rejectMaintenance();
      // Chromium may commit its own error document during an offline request.
      // Only recognized transport failures on the configured navigation qualify.
      if (networkFailure(error) &&
          (page.url() === initialUrl || page.url() === 'chrome-error://chromewebdata/' || page.url() === config.profileUrl)) {
        throw new WorkflowError('network-unavailable', true);
      }
      // A timeout on a fresh blank tab has no committed foreign document.
      if (error?.name === 'TimeoutError' && initialUrl === 'about:blank' && page.url() === initialUrl) {
        throw new WorkflowError('profile-navigation-timeout', true);
      }
      throw error;
    }
    if (restricted || [403, 429].includes(response?.status())) await rejectRestriction();
    if (navigationRedirect) throw new WorkflowError(navigationRedirect);
    if (maintenanceUntil) await challenge();
    if (response?.status() >= 500) {
      await checkSecurity();
      throw new WorkflowError('site-unavailable', true);
    }
  }
  async function checkIdentity(bind = false) {
    if (!bind && (!account || (!account.identityRequired && !await hasAccountBinding(account)))) return;
    if (!account || typeof s.identity !== 'string' || !s.identity.trim()) throw new WorkflowError('account-identity-unavailable');
    await challenge();
    let identifier;
    try {
      const candidate = page.locator(s.identity);
      await candidate.waitFor({ state: 'visible' });
      identifier = (await candidate.innerText()).trim();
      if (await candidate.count() !== 1 || !await candidate.isVisible()) throw new Error();
    } catch {
      await challenge();
      throw new WorkflowError('account-identity-unavailable');
    }
    await challenge();
    await verifyAccountIdentity(account, identifier, { bind });
  }
  async function editor(reopen) {
    if (reopen) await navigate();
    await challenge();
    await checkIdentity();
    let modal = page.locator(s.editor);
    if (await modal.filter({ visible: true }).count()) {
      if (await title(modal).count() !== 1) {
        await (await unique(modal.locator(s.close))).click();
        await modal.waitFor({ state: 'hidden' });
      }
    }
    if (!(await modal.filter({ visible: true }).count())) await (await unique(page.locator(s.edit))).click();
    modal = await unique(page.locator(s.editor));
    await unique(title(modal), 'unexpected-editor');
    const name = await unique(modal.locator(s.name));
    if (!(await name.evaluate(e => e.tagName === 'INPUT' && ['text', ''].includes(e.getAttribute('type') ?? '')))) throw new WorkflowError('unsupported-name-field');
    await challenge();
    return { modal, name };
  }
  function title(modal) {
    return s.heading ? modal.locator(s.heading).filter({ hasText: /^\s*Basic details\s*$/ }) : modal.getByRole('heading', { name: 'Basic details', exact: true });
  }
  // First supervised setup can discover the actual generic success message from
  // rendered DOM. Only allowlisted messages qualify; profile text never leaves
  // the page. A message already visible before the click is not fresh evidence.
  const successPhrases = ['profile updated successfully', 'profile successfully updated', 'basic details updated successfully',
    'details updated successfully', 'your profile has been updated successfully', 'changes saved successfully', 'profile saved successfully'];
  const visibleSuccess = ({ phrases, before = [] }) => {
    const nodes = [...document.querySelectorAll('body *')];
    return nodes.filter(e => e.children.length === 0 && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden')
      .map(e => e.textContent.trim()).filter(text => phrases.includes(text.toLowerCase().replace(/[.!]+$/, '').trim()) && !before.includes(text));
  };
  async function otherFields(modal) {
    return modal.locator('input, textarea, select, [contenteditable="true"]').evaluateAll((elements, selector) =>
      elements.filter(e => !e.matches(selector)).map(e => ({
        tag: e.tagName, id: e.id, name: e.getAttribute('name'), type: e.getAttribute('type'),
        value: e.isContentEditable ? e.textContent : e.value, checked: e.checked,
        selected: e.tagName === 'SELECT' ? Array.from(e.selectedOptions).map(o => o.value) : undefined
      })), s.name);
  }
  async function clickVerifiedSave(modal, save, before, next) {
    const editorElement = await modal.elementHandle();
    try {
      const button = await save.elementHandle();
      try {
        // Validate on the trusted click itself. Playwright can wait for the
        // button to become actionable after the last asynchronous check.
        const guard = await button.evaluateHandle((target, { editorElement, nameSelector, before, next }) => {
          let result = 'unobserved';
          const verify = event => {
            if (!event.composedPath().includes(target)) return;
            const names = editorElement.querySelectorAll(nameSelector);
            const fields = [...editorElement.querySelectorAll('input, textarea, select, [contenteditable="true"]')]
              .filter(e => !e.matches(nameSelector)).map(e => ({
                tag: e.tagName, id: e.id, name: e.getAttribute('name'), type: e.getAttribute('type'),
                value: e.isContentEditable ? e.textContent : e.value, checked: e.checked,
                selected: e.tagName === 'SELECT' ? Array.from(e.selectedOptions).map(o => o.value) : undefined
              }));
            result = editorElement.isConnected && editorElement.contains(target) && names.length === 1 &&
              names[0].value === next && names[0].checkValidity() && JSON.stringify(fields) === before
              ? 'allowed' : 'blocked';
            if (result === 'blocked') {
              event.preventDefault();
              event.stopImmediatePropagation();
            }
          };
          window.addEventListener('click', verify, true);
          return { result: () => result, remove: () => window.removeEventListener('click', verify, true) };
        }, { editorElement, nameSelector: s.name, before, next });
        try {
          await button.click();
          const result = await guard.evaluate(g => g.result());
          if (result === 'blocked') throw new WorkflowError('editor-changed-before-save');
          if (result !== 'allowed') throw new WorkflowError('save-unconfirmed', true);
        } finally {
          // The click may navigate away and destroy this execution context.
          await guard.evaluate(g => g.remove()).catch(() => {});
          await guard.dispose();
        }
      } finally {
        await button.dispose();
      }
    } finally {
      await editorElement.dispose();
    }
  }
  return {
    async bindIdentity() {
      return guarded(async () => {
        await navigate();
        await checkIdentity(true);
      });
    },
    async readName() {
      // Reuse the independent server read just performed by saveName exactly
      // once. The coordinator need not reload the same profile a second time.
      if (verifiedName !== null) { const value = verifiedName; verifiedName = null; return value; }
      return guarded(async () => (await editor(true)).name.inputValue());
    },
    async dryRun() {
      return guarded(async () => {
        verifiedName = null;
        const { modal, name } = await editor(true);
        if (!(await name.inputValue()).trim()) throw new WorkflowError('empty-name');
        await unique(modal.locator(s.save));
        return { outcome: 'dry-run-passed' };
      });
    },
    async saveName(expected, next) {
      return guarded(async () => {
        verifiedName = null;
        const { modal, name } = await editor(false);
        if (await name.inputValue() !== expected) throw new WorkflowError('name-conflict');
        const before = JSON.stringify(await otherFields(modal));
        await challenge();
        await name.fill(next);
        if (await name.inputValue() !== next || !(await name.evaluate(e => e.checkValidity()))) throw new WorkflowError('name-validation-rejected');
        if (JSON.stringify(await otherFields(modal)) !== before) throw new WorkflowError('other-fields-changed');
        await challenge();
        const save = await unique(modal.locator(s.save));
        if (!(await save.isEnabled())) throw new WorkflowError('save-disabled');
        if (config.confirmationMode === 'persisted-editor') {
          // Naukri may omit the second toast. Closing alone is never success:
          // navigate afresh and verify the server-persisted Name before returning.
          await checkIdentity();
          await unique(title(modal));
          if (await name.inputValue() !== next || JSON.stringify(await otherFields(modal)) !== before) throw new WorkflowError('editor-changed-before-save');
          await challenge();
          await clickVerifiedSave(modal, save, before, next);
          await pause(postSaveDelayMs);
          await modal.waitFor({ state: 'hidden' });
          await challenge();
          const persisted = await editor(true);
          if (await persisted.name.inputValue() !== next) throw new WorkflowError('save-unconfirmed', true);
          verifiedName = next;
          return;
        }
        const beforeSuccess = discoverSuccess && !s.success ? await page.evaluate(visibleSuccess, { phrases: successPhrases }) : [];
        if (s.success) await page.locator(s.success).waitFor({ state: 'hidden' });
        await challenge();
        await checkIdentity();
        await unique(title(modal));
        if (await name.inputValue() !== next || JSON.stringify(await otherFields(modal)) !== before) throw new WorkflowError('editor-changed-before-save');
        const submittedAt = Date.now();
        await challenge();
        await clickVerifiedSave(modal, save, before, next);
        try {
          if (s.success) await page.locator(s.success).waitFor({ state: 'visible' });
          else if (discoverSuccess) {
            const signal = await page.waitForFunction(({ phrases, before }) => {
              for (const e of document.querySelectorAll('body *')) {
                if (e.children.length || !e.getClientRects().length || getComputedStyle(e).visibility === 'hidden') continue;
                const text = e.textContent.trim();
                if (phrases.includes(text.toLowerCase().replace(/[.!]+$/, '').trim()) && !before.includes(text)) return text;
              }
              return false;
            }, { phrases: successPhrases, before: beforeSuccess });
            const message = await signal.jsonValue();
            s.success = `text=${JSON.stringify(message)}`;
            await signal.dispose();
          } else throw new WorkflowError('success-selector-required');
        }
        catch {
          await challenge();
          if (await page.locator(s.validationError || 'input[aria-invalid="true"], input:invalid').filter({ visible: true }).count()) throw new WorkflowError('name-validation-rejected');
          throw new WorkflowError('save-unconfirmed', true);
        } finally {
          await pause(Math.max(0, postSaveDelayMs - (Date.now() - submittedAt)));
        }
        await challenge();
      });
    }
  };
}

export async function minimizeBrowserWindow(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  } finally {
    await session.detach();
  }
}

const launchPersistent = (...args) => chromium.launchPersistentContext(...args);

export async function launchAccountBrowser(account, options, launch = launchPersistent) {
  return launchLockedBrowser(account, options, launch, await acquireBrowserLock(account.local));
}

async function launchLockedBrowser(account, { closeTimeoutMs = 30000, ...options }, launch, release) {
  let context;
  try {
    if ((await readBatch(account.local)).hold?.reason === 'browser-close-unconfirmed') {
      throw new WorkflowError('browser-close-unconfirmed');
    }
    context = await launch(account.browserDirectory, { ...options, channel: account.config.browserChannel ?? 'msedge', chromiumSandbox: true });
  } catch (error) {
    await release();
    throw error;
  }
  let closing;
  return { context, close: () => closing ??= (async () => {
    const timer = new AbortController();
    try {
      await Promise.race([
        context.close(),
        pauseFor(closeTimeoutMs, undefined, { signal: timer.signal }).then(() => {
          throw new WorkflowError('browser-close-unconfirmed');
        })
      ]);
    } catch {
      try { await holdBatch(account.local, 'browser-close-unconfirmed'); }
      finally { throw new WorkflowError('browser-close-unconfirmed'); }
    } finally { timer.abort(); }
    await release();
  })() };
}

export function lazyBrowserAdapter(local, config, options) {
  const account = options?.account ?? accountContext(local, config);
  let session, adapter, unlockBrowser;
  async function reserveBrowser() {
    if (!session && !unlockBrowser) unlockBrowser = await acquireBrowserLock(account.local);
  }
  async function get() {
    if (!session) {
      try {
        await reserveBrowser();
        const release = unlockBrowser;
        unlockBrowser = null;
        session = await launchLockedBrowser(account, {
          headless: config.headless, viewport: { width: 1280, height: 900 }
        }, launchPersistent, release);
      } catch (error) {
        if (error.code === 'EEXIST') throw new WorkflowError('browser-busy', true);
        throw new WorkflowError('browser-launch-failed', true);
      }
      const { context } = session;
      const page = context.pages()[0] ?? await context.newPage();
      if (options?.minimize && config.headless !== true) {
        try { await minimizeBrowserWindow(page); }
        catch {
          try {
            await session.close();
            session = null;
          } catch {
            // Leave the context available for the caller's cleanup.
          }
          throw new WorkflowError('browser-minimize-failed');
        }
      }
      adapter = createBrowserAdapter(page, config, { ...options, account });
    }
    return adapter;
  }
  return {
    reserveBrowser,
    readName: async () => (await get()).readName(),
    saveName: async (...args) => {
      if ((await readBatch(account.local)).hold) throw new WorkflowError('shared-hold');
      return (await get()).saveName(...args);
    },
    dryRun: async () => {
      await reserveBrowser();
      if ((await readBatch(account.local)).hold) throw new WorkflowError('shared-hold');
      return (await get()).dryRun();
    },
    close: async () => {
      await session?.close();
      await unlockBrowser?.();
      session = null;
      adapter = null;
      unlockBrowser = null;
    }
  };
}
