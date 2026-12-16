import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const URLS_PATH = path.join(__dirname, 'adp_urls.json');

/**
 * Inspect visible interactive elements, headings, and iframes on the current page.
 */
async function inspectPageDom(page) {
  return page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]'))
      .filter(isVisible)
      .map((el) => norm(el.textContent))
      .filter(Boolean)
      .slice(0, 12);

    const buttons = Array.from(document.querySelectorAll('button, a[role="button"], input[type="submit"], input[type="button"], a'))
      .filter(isVisible)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: norm(el.textContent || el.value || el.getAttribute('aria-label')),
        id: el.id || '',
        href: el.tagName === 'A' ? (el.getAttribute('href') || '') : '',
      }))
      .filter((b) => b.text && b.text.length <= 80)
      .slice(0, 35);

    const fields = Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="combobox"], [role="listbox"]'))
      .filter(isVisible)
      .map((el) => {
        let labelText = '';
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) labelText = norm(lbl.textContent);
        }
        if (!labelText) {
          const parentLbl = el.closest('label');
          if (parentLbl) labelText = norm(parentLbl.textContent);
        }
        return {
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || el.getAttribute('role') || '',
          id: el.id || '',
          name: el.getAttribute('name') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          placeholder: el.getAttribute('placeholder') || '',
          labelText,
          required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
        };
      })
      .slice(0, 40);

    const iframes = Array.from(document.querySelectorAll('iframe'))
      .map((f) => ({ id: f.id || '', name: f.name || '', src: f.src || '' }));

    const bodySnippet = norm(document.body?.innerText || '').slice(0, 500);
    return { title: document.title, url: location.href, headings, buttons, fields, iframes, bodySnippet };
  });
}

/**
 * Probe one ADP URL in headed Chromium, click Apply if open, and print the form DOM.
 */
async function probeSingleAdpUrl(context, label, url) {
  console.log(`\n============================================================`);
  console.log(`🔍 [${label}] Opening: ${url}`);
  const page = await context.newPage();

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForFunction(
      () => (document.body?.innerText || '').trim().length > 80 || document.querySelectorAll('button, h1, h2, iframe').length > 0,
      null,
      { timeout: 15000 }
    ).catch(() => {});
    await page.waitForTimeout(2000);

    const landing = await inspectPageDom(page);
    console.log(`📄 Landing Title: ${landing.title}`);
    console.log(`🔗 Landing URL:   ${landing.url}`);
    console.log(`📰 Headings:      ${JSON.stringify(landing.headings)}`);
    if (landing.iframes.length) console.log(`🖼️ Iframes:       ${JSON.stringify(landing.iframes)}`);

    const expiredMatch = /(no longer accepting|position has been filled|job.*closed|not available|expired|page not found)/i.test(landing.bodySnippet);
    if (expiredMatch) {
      console.log(`⚠️ Looks EXPIRED/CLOSED. Snippet: ${landing.bodySnippet.slice(0, 220)}`);
      return { label, url, status: 'expired_or_closed' };
    }

    const applyLocator = page.locator('button, a, input[type="button"], input[type="submit"]')
      .filter({ hasText: /^\s*(apply|apply now|start application|easy apply|continue to apply)\s*$/i })
      .first();

    const fallbackApply = page.locator('button, a').filter({ hasText: /apply/i }).first();
    const targetBtn = (await applyLocator.isVisible({ timeout: 2000 }).catch(() => false))
      ? applyLocator
      : fallbackApply;

    if (!(await targetBtn.isVisible({ timeout: 2000 }).catch(() => false))) {
      console.log(`⚠️ No visible Apply button found. Snippet: ${landing.bodySnippet.slice(0, 300)}`);
      console.log(`⚠️ Buttons: ${JSON.stringify(landing.buttons.slice(0, 12))}`);
      return { label, url, status: 'no_apply_button' };
    }

    const btnText = (await targetBtn.innerText().catch(() => 'Apply')).trim();
    console.log(`🖱️ Clicking Apply button: "${btnText}"...`);

    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 4000 }).catch(() => null),
      targetBtn.click({ force: true }),
    ]);

    const activePage = popup || page;
    await activePage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await activePage.waitForTimeout(4500);

    const afterApply = await inspectPageDom(activePage);
    console.log(`\n📋 [After Apply] URL: ${afterApply.url}`);
    console.log(`📋 Headings: ${JSON.stringify(afterApply.headings)}`);
    console.log(`📋 Buttons (${afterApply.buttons.length}):`);
    for (const b of afterApply.buttons.slice(0, 15)) {
      console.log(`   - [${b.tag}] "${b.text}" (id="${b.id}")`);
    }
    console.log(`📋 Form Fields (${afterApply.fields.length}):`);
    for (const f of afterApply.fields) {
      console.log(`   - [${f.tag}:${f.type}] label="${f.labelText || f.ariaLabel || f.placeholder}" name="${f.name}" id="${f.id}" req=${f.required}`);
    }
    if (afterApply.iframes.length) {
      console.log(`🖼️ Iframes after Apply: ${JSON.stringify(afterApply.iframes)}`);
    }

    return { label, url, status: 'probed', fieldsCount: afterApply.fields.length, afterUrl: afterApply.url };
  } catch (err) {
    console.error(`❌ [${label}] Error: ${err.message}`);
    return { label, url, status: 'error', error: err.message };
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  const data = JSON.parse(fs.readFileSync(URLS_PATH, 'utf8'));
  const wfIdx = Number(process.argv.find((a) => a.startsWith('--wf-idx='))?.split('=')[1] ?? 0);
  const recIdx = Number(process.argv.find((a) => a.startsWith('--rec-idx='))?.split('=')[1] ?? 0);

  const wfUrl = data.byHost.workforcenow[wfIdx];
  const recUrl = data.byHost.recruiting[recIdx];

  const browser = await chromium.launch({
    headless: false,
    args: ['--start-maximized'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const results = [];
    if (wfUrl) results.push(await probeSingleAdpUrl(context, `workforcenow[${wfIdx}]`, wfUrl));
    if (recUrl) results.push(await probeSingleAdpUrl(context, `recruiting[${recIdx}]`, recUrl));
    console.log(`\n✅ Probe summary:`, JSON.stringify(results, null, 2));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
