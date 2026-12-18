import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { createBrowserAdapter, minimizeBrowserWindow } from '../src/browser.js';
import { readBatch } from '../src/batch.js';
import { runCycle } from '../src/cycle.js';
import { readHistory, summarizeHistory } from '../src/history.js';
import { accountContext, verifyAccountIdentity } from '../src/accounts.js';

const config = {
  profileUrl: 'https://profile.test/profile?action=modalOpen', timeoutMs: 1500,
  selectors: { edit: '#basic-edit', editor: '#editor', name: '#name', close: '.close', save: '.save', success: '#success', challenge: '#challenge', validationError: '#validation' }
};

async function fixture(options, fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-cycle-'));
  const browser = await chromium.launch({ channel: options.minimized ? 'chrome' : 'msedge', headless: !options.minimized });
  const page = await browser.newPage();
  const model = { name: 'Original Name', saves: [], requests: 0, ...options };
  await page.route('https://profile.test/**', async route => {
    const request = route.request();
    model.requests++;
    if (request.method() === 'POST') {
      if (model.rateLimited) return route.fulfill({ status: 429, json: { ok: false } });
      const body = request.postDataJSON();
      model.saves.push(body);
      model.name = body.name;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
      <span id="account-identity">fixture-account</span>
      <button id="basic-edit">Edit Basic details</button>
      <button id="headline-edit">Edit headline</button>
      <div id="editor" role="dialog" hidden>
        <h2></h2><button class="close">Close</button>
        <input id="name" type="text" required aria-label="Name">
        <input id="salary" type="text" value="0" aria-label="Salary">
        <textarea id="headline" hidden>Keep this headline</textarea>
        <button class="save">Save</button>
      </div>
      <div id="success" hidden>Profile successfully updated</div>
      <div id="challenge" ${model.challenge ? '' : 'hidden'}>CAPTCHA</div>
      <div id="validation" hidden>Invalid name</div>
      <script>
        const baseline = ${JSON.stringify(model.name)};
        const editor = document.querySelector('#editor');
        const nameInput = document.querySelector('#name');
        const salary = document.querySelector('#salary');
        const save = document.querySelector('.save');
        function open(kind) {
          editor.hidden = false;
          editor.querySelector('h2').textContent = kind;
          nameInput.value = baseline;
          nameInput.hidden = kind !== 'Basic details';
          document.querySelector('#headline').hidden = kind !== 'Resume headline';
          save.disabled = true;
        }
        document.querySelector('#basic-edit').onclick = () => open(${JSON.stringify(model.wrongEdit ? 'Resume headline' : 'Basic details')});
        document.querySelector('#headline-edit').onclick = () => open('Resume headline');
        document.querySelector('.close').onclick = () => editor.hidden = true;
        nameInput.oninput = () => {
          save.disabled = nameInput.value === baseline;
          ${model.mutateOther ? "salary.value = '999';" : ''}
        };
        save.onclick = async () => {
          ${model.reject ? "document.querySelector('#validation').hidden = false; return;" : ''}
          await fetch('/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nameInput.value, salary: salary.value, editor: editor.querySelector('h2').textContent }) });
          editor.hidden = true;
          ${model.noConfirmation ? '' : "document.querySelector('#success').hidden = false;"}
        };
        ${model.initialHeadline ? "open('Resume headline');" : ''}
      </script></body></html>` });
  });
  const browserConfig = options.minimized ? { ...config, timeoutMs: 30000 } : config;
  try { await fn({ directory, page, model, adapter: createBrowserAdapter(page, browserConfig, { pause: async () => {} }) }); }
  finally { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); }
}

test('account identity must match before opening the editor and immediately before Save', async () => fixture({}, async ({ directory, page, model }) => {
  const settings = { ...config, selectors: { ...config.selectors, identity: '#account-identity' } };
  const account = accountContext(directory, settings);
  const adapter = createBrowserAdapter(page, settings, { account, pause: async () => {} });
  await assert.rejects(adapter.readName(), { code: 'account-identity-unbound', retryable: false });
  assert.equal(await page.locator('#editor').isVisible(), false);
  await verifyAccountIdentity(account, 'fixture-account', { bind: true });
  assert.equal(await adapter.readName(), 'Original Name');
  await page.evaluate(() => document.querySelector('#name').addEventListener('input', () => {
    document.querySelector('#account-identity').textContent = 'other-account';
  }));
  await assert.rejects(adapter.saveName('Original Name', 'Original Name.'), {
    code: 'account-identity-mismatch', retryable: false
  });
  assert.deepEqual(model.saves, []);
}));

for (const confirmationMode of ['persisted-editor', 'toast-and-editor']) {
  test(`a field changed during the final identity check blocks Save in ${confirmationMode} mode`, async () => fixture({}, async ({ directory, page, model }) => {
    const settings = { ...config, confirmationMode, selectors: { ...config.selectors, identity: '#account-identity' } };
    const account = accountContext(directory, settings);
    await verifyAccountIdentity(account, 'fixture-account', { bind: true });
    const adapter = createBrowserAdapter(page, settings, { account, pause: async () => {} });
    await adapter.readName();
    const locator = page.locator.bind(page);
    page.locator = selector => {
      const result = locator(selector);
      if (selector === settings.selectors.identity) {
        const innerText = result.innerText.bind(result);
        result.innerText = async () => {
          await page.evaluate(() => {
            if (document.querySelector('#name').value.endsWith('.')) document.querySelector('#salary').value = '900';
          });
          return innerText();
        };
      }
      return result;
    };
    await assert.rejects(adapter.saveName('Original Name', 'Original Name.'), { code: 'editor-changed-before-save' });
    assert.deepEqual(model.saves, []);
  }));
}

test('a rate limit takes precedence over a concurrent retryable document failure', async () => fixture({}, async ({ directory, page }) => {
  const account = accountContext(directory, config);
  const adapter = createBrowserAdapter(page, config, { account });
  const navigate = page.goto.bind(page);
  await navigate(config.profileUrl);
  await page.route('https://profile.test/rate-limit', route => route.fulfill({ status: 429, headers: { 'Retry-After': '600' } }));
  await page.route('https://profile.test/unavailable', route => route.fulfill({ status: 503, headers: { 'Retry-After': '1200' } }));
  page.goto = async () => {
    await page.evaluate(() => fetch('/rate-limit'));
    return navigate('https://profile.test/unavailable');
  };
  const before = Date.now();
  await assert.rejects(adapter.readName(), { code: 'access-restricted', retryable: false });
  const { hold } = await readBatch(directory);
  assert.equal(hold.reason, 'access-restricted');
  assert.ok(hold.retryAt >= before + 1200000);
}));

test('service unavailable with Retry-After holds both accounts', async () => fixture({}, async ({ directory, page }) => {
  const account = accountContext(directory, config);
  const adapter = createBrowserAdapter(page, config, { account });
  await page.route(config.profileUrl, route => route.fulfill({ status: 503, headers: { 'Retry-After': '120' } }));
  const start = Date.now();
  await assert.rejects(adapter.readName(), { code: 'site-maintenance', retryable: true });
  const { hold } = await readBatch(directory);
  assert.equal(hold.reason, 'site-maintenance');
  assert.ok(hold.retryAt >= start + 120000);
}));

test('offline navigation is retryable and does not submit anything', async () => fixture({}, async ({ directory, page, adapter, model }) => {
  await page.route(config.profileUrl, route => route.abort('internetdisconnected'));
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'network-unavailable');
  assert.equal(result.retryable, true);
  assert.deepEqual(model.saves, []);
}));

test('real browser closes wrong same-URL dialog and completes only Basic details saves', async () => fixture({ initialHeadline: true }, async ({ directory, adapter, model }) => {
  assert.equal((await adapter.dryRun()).outcome, 'dry-run-passed');
  assert.equal(model.saves.length, 0);
  assert.equal((await runCycle({ directory, adapter })).outcome, 'restored');
  assert.deepEqual(model.saves, [
    { name: 'Original Name.', salary: '0', editor: 'Basic details' },
    { name: 'Original Name', salary: '0', editor: 'Basic details' }
  ]);
  assert.equal(model.name, 'Original Name');
  assert.equal(summarizeHistory(await readHistory(directory)).completedTotal, 1);
}));

test('visible Chrome can complete both mock saves while minimized', { skip: process.platform !== 'win32' }, async () => fixture({ minimized: true }, async ({ directory, adapter, model, page }) => {
  await minimizeBrowserWindow(page);
  const session = await page.context().newCDPSession(page);
  try {
    assert.equal((await session.send('Browser.getWindowForTarget')).bounds.windowState, 'minimized');
    const result = await runCycle({ directory, adapter });
    assert.equal(result.outcome, 'restored', JSON.stringify(result));
    assert.deepEqual(model.saves.map(row => row.name), ['Original Name.', 'Original Name']);
  } finally { await session.detach(); }
}));

test('a navigation timeout on a fresh blank tab is retryable without writing', async () => fixture({}, async ({ page, directory, adapter, model }) => {
  page.goto = async () => { throw Object.assign(new Error('Navigation did not commit'), { name: 'TimeoutError' }); };
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'profile-navigation-timeout');
  assert.equal(result.retryable, true);
  assert.deepEqual(model.saves, []);
}));

test('Save cancels if another field changes as the click starts', async () => fixture({}, async ({ page, directory, adapter, model }) => {
  await page.addInitScript(() => document.addEventListener('mousedown', event => {
    if (event.target.closest('.save')) document.querySelector('#salary').value = '900';
  }, { capture: true }));
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'editor-changed-before-save');
  assert.deepEqual(model.saves, []);
}));

test('redirect to another origin stops before reading or saving the profile', async () => fixture({}, async ({ directory, adapter, model, page }) => {
  await page.route(config.profileUrl, route => route.fulfill({ status: 302, headers: { location: 'https://other.test/profile' } }));
  await page.route('https://other.test/**', route => route.fulfill({ body: 'Other page' }));
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'unexpected-profile-origin');
  assert.equal(result.retryable, false);
  assert.deepEqual(model.saves, []);
}));

test('a failed foreign redirect during the edit click takes precedence over a network error', async () => {
  // Simulate Chromium reporting the redirect request before committing its
  // own network error document. No subsequent locator access is needed.
  const page = new EventEmitter();
  const frame = {};
  let currentUrl = config.profileUrl;
  page.url = () => currentUrl;
  page.mainFrame = () => frame;
  page.setDefaultTimeout = () => {};
  page.goto = async () => ({ status: () => 200 });
  page.getByText = () => ({ filter: () => ({ count: async () => 0 }) });
  page.locator = () => ({
    filter: () => ({ count: async () => 0 }), count: async () => 1, waitFor: async () => {},
    async click() {
      page.emit('request', { isNavigationRequest: () => true, redirectedFrom: () => ({}), frame: () => frame, url: () => 'https://foreign.test/login' });
      currentUrl = 'chrome-error://chromewebdata/';
      throw new Error('net::ERR_NAME_NOT_RESOLVED');
    }
  });
  await assert.rejects(createBrowserAdapter(page, config).readName(), { code: 'unexpected-profile-origin', retryable: false });
});

test('a visible security challenge during a maintenance response remains an access restriction', async () => fixture({}, async ({ directory, page, model }) => {
  const account = accountContext(directory, config);
  const adapter = createBrowserAdapter(page, config, { account });
  const originalLocator = page.locator.bind(page);
  page.locator = selector => {
    const locator = originalLocator(selector);
    if (selector === '#basic-edit') locator.click = async () => {
      await page.route('https://profile.test/maintenance', route => route.fulfill({ status: 503, headers: { 'Retry-After': '120' } }));
      await page.evaluate(() => fetch('/maintenance'));
      await page.evaluate(() => document.querySelector('#challenge').hidden = false);
      throw new Error('Click interrupted');
    };
    return locator;
  };
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'access-restricted');
  assert.equal(result.retryable, false);
  assert.equal((await readBatch(directory)).hold.reason, 'access-restricted');
  assert.deepEqual(model.saves, []);
}));

test('a 503 response without Retry-After cannot hide a visible security challenge', async () => fixture({}, async ({ directory, adapter, page, model }) => {
  await page.route(config.profileUrl, route => route.fulfill({ status: 503, contentType: 'text/html', body: '<p>Verify you are human</p>' }));
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'authentication-required');
  assert.equal(result.retryable, false);
  assert.deepEqual(model.saves, []);
}));

test('wrong edit target cannot submit Resume headline', async () => fixture({ wrongEdit: true }, async ({ directory, adapter, model }) => {
  const result = await runCycle({ directory, adapter });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.reason, 'unexpected-editor');
  assert.equal(result.retryable, false);
  assert.equal(model.saves.length, 0);
}));

test('other field changing during Name edit blocks submission', async () => fixture({ mutateOther: true }, async ({ directory, adapter, model }) => {
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'other-fields-changed');
  assert.equal(model.saves.length, 0);
  await assert.rejects(fs.access(path.join(directory, 'pending-cycle.json')), { code: 'ENOENT' });
}));

test('challenge stops with no submission or automatic retry', async () => fixture({ challenge: true }, async ({ directory, adapter, model }) => {
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'authentication-required');
  assert.equal(result.retryable, false);
  assert.equal(model.saves.length, 0);
}));

test('lost save confirmation reconciles temporary Name on single retry and restores', async () => fixture({ noConfirmation: true }, async ({ directory, adapter, model }) => {
  const now = Date.now();
  const first = await runCycle({ directory, adapter, now });
  assert.equal(first.reason, 'save-unconfirmed');
  assert.equal(model.name, 'Original Name.');
  model.noConfirmation = false;
  const second = await runCycle({ directory, adapter, now: Date.parse(first.nextEligibleAt) });
  assert.equal(second.outcome, 'restored');
  assert.equal(model.name, 'Original Name');
  assert.equal(model.saves.length, 2);
  // Recovery verified the temporary value persisted before restoring it.
  const summary = summarizeHistory(await readHistory(directory));
  assert.equal(summary.completedTotal, 1);
  assert.equal(summary.failedTotal, 1);
}));

test('validation error stops rather than repeatedly changing the name', async () => fixture({ reject: true }, async ({ directory, adapter, model }) => {
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'name-validation-rejected');
  assert.equal(result.retryable, false);
  assert.equal(model.saves.length, 0);
}));

test('rate limiting during Save stops retries', async () => fixture({ rateLimited: true }, async ({ directory, adapter, model }) => {
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'access-restricted');
  assert.equal(result.retryable, false);
  assert.equal(model.name, 'Original Name');
}));

for (const interruption of ['login', 'captcha', 'restricted', 'uninspectable']) {
  test(`generic click failure interrupted by ${interruption} is not retryable`, async () => fixture({}, async ({ directory, adapter, model, page }) => {
    // Let normal browser navigation/editor checks complete, then interrupt the
    // actual Edit click. The generic exception must go through guarded().
    const originalLocator = page.locator.bind(page);
    page.locator = selector => {
      const locator = originalLocator(selector);
      if (selector === '#basic-edit') locator.click = async () => {
        if (interruption === 'login') await page.goto('https://profile.test/login');
        if (interruption === 'captcha') await page.evaluate(() => document.querySelector('#challenge').hidden = false);
        if (interruption === 'restricted') {
          await page.route('https://profile.test/denied', route => route.fulfill({ status: 403, body: 'Denied' }));
          await page.evaluate(() => fetch('/denied'));
        }
        if (interruption === 'uninspectable') await page.close();
        throw new Error('Click interrupted');
      };
      return locator;
    };
    const first = await runCycle({ directory, adapter });
    assert.equal(first.retryable, false);
    assert.equal(first.reason, interruption === 'restricted' ? 'access-restricted' : interruption === 'uninspectable' ? 'security-state-unavailable' : 'authentication-required');
    const requests = model.requests;
    const second = await runCycle({ directory, adapter, now: Date.now() + 61000 });
    assert.equal(second.reason, interruption === 'restricted' ? 'shared-hold' : 'manual-attention');
    assert.equal(model.requests, requests);
    assert.equal(model.saves.length, 0);
  }));
}

test('login-interrupted navigation is not retryable', async () => fixture({}, async ({ directory, adapter, page }) => {
  const goto = page.goto.bind(page);
  page.goto = async () => {
    await goto('https://profile.test/login');
    throw new Error('Navigation interrupted');
  };
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'authentication-required');
  assert.equal(result.retryable, false);
}));

test('editor visibility timeout without a challenge remains retryable', async () => fixture({}, async ({ directory, adapter, page, model }) => {
  const originalLocator = page.locator.bind(page);
  page.locator = selector => {
    const locator = originalLocator(selector);
    if (selector === '#basic-edit') locator.waitFor = async () => { throw new Error('Editor unavailable'); };
    return locator;
  };
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'editor-unavailable');
  assert.equal(result.retryable, true);
  assert.equal(model.saves.length, 0);
}));

test('generic click failure without a challenge remains eligible for one retry', async () => fixture({}, async ({ directory, adapter, page }) => {
  const originalLocator = page.locator.bind(page);
  page.locator = selector => {
    const locator = originalLocator(selector);
    if (selector === '#basic-edit') locator.click = async () => { throw new Error('Transient click failure'); };
    return locator;
  };
  const result = await runCycle({ directory, adapter });
  assert.equal(result.reason, 'browser-operation-failed');
  assert.equal(result.retryable, true);
  assert.equal(result.budgetState, 'retry-wait');
}));
