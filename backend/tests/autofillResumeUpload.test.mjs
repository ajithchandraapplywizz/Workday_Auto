import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { handleAutofillWithResumeUpload } from '../lib/engine.mjs';

function buildAutofillHtml({ lazyInput = false } = {}) {
  return `<!DOCTYPE html>
<html>
<head><title>Software Engineer at Acme | Workday</title></head>
<body>
  <main>
    <h1>Autofill with Resume</h1>
    <p>* Indicates a required field</p>
    <p>Please upload your resume to import information into the job application.</p>
    <p>Upload either DOC, DOCX, HTML, PDF, or TXT file types (5MB max)</p>
    <div data-automation-id="file-upload-drop-zone">
      <span>Drop file here</span>
      <span>or</span>
      <button type="button" data-automation-id="select-files">Select file</button>
      ${lazyInput ? '' : '<input type="file" id="resume-input" accept=".pdf,.doc,.docx,.txt,.html" style="display:none" />'}
    </div>
    <div id="uploaded-chip" data-automation-id="file-upload-item" style="display:none"></div>
    <button type="button" id="delete-btn" data-automation-id="delete-file" style="display:none">Delete</button>
    <button type="button" data-automation-id="pageFooterNextButton">Continue</button>
  </main>
  <script>
    window.__continued = false;
    window.__uploadedName = '';
    function attachInput(inp) {
      inp.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        window.__uploadedName = file.name;
        const chip = document.getElementById('uploaded-chip');
        chip.textContent = file.name;
        chip.style.display = 'block';
        document.getElementById('delete-btn').style.display = 'inline-block';
      });
    }
    const existing = document.getElementById('resume-input');
    if (existing) attachInput(existing);
    document.querySelector('[data-automation-id="select-files"]').addEventListener('click', () => {
      if (!document.getElementById('resume-input')) {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.id = 'resume-input';
        document.body.appendChild(inp);
        attachInput(inp);
        inp.click();
      } else {
        document.getElementById('resume-input').click();
      }
    });
    document.querySelector('[data-automation-id="pageFooterNextButton"]').addEventListener('click', () => {
      window.__continued = true;
      const inp = document.createElement('input');
      inp.setAttribute('data-automation-id', 'legalNameSection_firstName');
      document.body.appendChild(inp);
    });
  </script>
</body>
</html>`;
}

test('handleAutofillWithResumeUpload uploads client resume with instructed name and clicks Continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-autofill-'));
  const resumePath = join(dir, 'AWL-9001.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n%Mock resume content\n');

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://acme.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildAutofillHtml({ lazyInput: false }) })
    );
    await page.goto('https://acme.wd1.myworkdayjobs.com/en-US/Careers/job/SWE/apply/autofillWithResume');

    const profile = {
      _applyWizzId: 'AWL-9001',
      _resumePath: resumePath,
      personal: { first_name: 'John', last_name: 'Doe' },
    };

    const ok = await handleAutofillWithResumeUpload(page, profile, {});
    const state = await page.evaluate(() => ({
      uploadedName: window.__uploadedName,
      continued: window.__continued,
    }));

    assert.equal(ok, true);
    assert.equal(state.uploadedName, 'Resume_John_Doe_SE.pdf');
    assert.equal(state.continued, true);
  } finally {
    await browser.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleAutofillWithResumeUpload handles lazy Select file chooser when input[type=file] is not initially mounted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-autofill-lazy-'));
  const resumePath = join(dir, 'AWL-9002.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n%Mock lazy resume content\n');

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://acme.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildAutofillHtml({ lazyInput: true }) })
    );
    await page.goto('https://acme.wd1.myworkdayjobs.com/en-US/Careers/job/SWE/apply/autofillWithResume');

    const profile = {
      _applyWizzId: 'AWL-9002',
      _resumePath: resumePath,
      personal: { first_name: 'Jane', last_name: 'Smith' },
    };

    const ok = await handleAutofillWithResumeUpload(page, profile, {});
    const state = await page.evaluate(() => ({
      uploadedName: window.__uploadedName,
      continued: window.__continued,
    }));

    assert.equal(ok, true);
    assert.equal(state.uploadedName, 'Resume_Jane_Smith_SE.pdf');
    assert.equal(state.continued, true);
  } finally {
    await browser.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleAutofillWithResumeUpload refuses to click Continue when no resume can be fetched', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://acme.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildAutofillHtml({ lazyInput: false }) })
    );
    await page.goto('https://acme.wd1.myworkdayjobs.com/en-US/Careers/job/SWE/apply/autofillWithResume');

    const profile = {
      _resumePath: join(tmpdir(), 'definitely-missing-resume-999999.pdf'),
      _skipDefaultResumeFallback: true,
      personal: { first_name: 'No', last_name: 'Resume' },
    };

    const ok = await handleAutofillWithResumeUpload(page, profile, {});
    const continued = await page.evaluate(() => window.__continued);

    assert.equal(ok, false);
    assert.equal(continued, false);
  } finally {
    await browser.close().catch(() => {});
  }
});
