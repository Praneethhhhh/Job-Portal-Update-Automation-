// A read-only DOM inventory for setup. Never return input values, account text,
// cookies, script contents, links, or a complete page dump.
export async function inspectControls(page) {
  await page.locator('body').waitFor({ state: 'visible' });
  return page.evaluate(() => {
    const visible = e => !!(e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    const safeAttribute = (value, allowed) => allowed.includes(value) ? value : undefined;
    const descriptor = e => ({
      tag: e.tagName.toLowerCase(),
      role: safeAttribute(e.getAttribute('role'), ['dialog', 'button', 'alert', 'status', 'textbox']),
      type: safeAttribute(e.getAttribute('type'), ['text', 'password', 'email', 'hidden', 'button', 'submit', 'checkbox', 'radio']),
      label: /^(edit|save|cancel|close|basic details|name)$/i.test(e.getAttribute('aria-label') ?? '') ? e.getAttribute('aria-label') : undefined,
      text: /^(edit|save|cancel|close|basic details|name)$/i.test(e.textContent.trim()) ? e.textContent.trim() : undefined,
      visible: visible(e)
    });
    return {
      loginPage: /login|registration/i.test(location.pathname),
      controls: [...document.querySelectorAll('button, input, textarea, select, [role="dialog"], [role="button"], [class*="edit" i], [class*="modal" i], [class*="toast" i], [class*="success" i], [class*="error" i], [class*="captcha" i], [id*="edit" i], h1, h2, h3')]
        .slice(0, 220).map(descriptor),
      labels: [...document.querySelectorAll('body *')].filter(e =>
        ['Basic details', 'Name'].includes(e.textContent.trim()) && ![...e.children].some(child => child.textContent.trim() === e.textContent.trim()))
        .map(e => ({ ...descriptor(e), parents: [e.parentElement, e.parentElement?.parentElement].filter(Boolean).map(parent => ({ tag: parent.tagName.toLowerCase(), role: safeAttribute(parent.getAttribute('role'), ['dialog', 'button']) })) })),
      statusRegions: [...document.querySelectorAll('[role="alert"], [role="status"], [aria-live], [class*="message" i], [class*="notify" i], [class*="toast" i], [class*="success" i], [class*="error" i], [class*="validation" i], [class*="captcha" i], iframe[title]')].slice(0, 80).map(descriptor)
    };
  });
}
