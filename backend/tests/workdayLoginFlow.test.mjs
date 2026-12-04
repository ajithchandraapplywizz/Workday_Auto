import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { handleWorkday } from '../lib/workday.mjs';

function buildWorkdayAuthHtml({ createAccountOutcome = 'wizard' } = {}) {
  return `<!DOCTYPE html>
<html>
<head><title>Workday Auth Test</title></head>
<body>
  <div role="alert" id="empty-aria-alert"></div>
  <div id="app">
    <div id="signin-view">
      <h1>Sign In</h1>
      <div id="signin-error" class="error-message" style="display:none">
        You may have entered the wrong email address or password or your account might be locked.
      </div>
      <label>Email Address*<input type="email" data-automation-id="email" /></label>
      <label>Password*<input type="password" data-automation-id="password" /></label>
      <button type="submit" data-automation-id="signInSubmitButton">Sign In</button>
      <div>Don't have an account yet?<button type="button" data-automation-id="createAccountLink">Create Account</button></div>
      <button type="button" data-automation-id="forgotPasswordLink">Forgot your password?</button>
    </div>

    <div id="create-view" style="display:none">
      <h1>Create Account</h1>
      <div id="create-error" data-automation-id="errorMessage" style="display:none"></div>
      <label>Email Address*<input type="email" data-automation-id="email" /></label>
      <label>Password*<input type="password" data-automation-id="password" /></label>
      <label>Verify New Password*<input type="password" data-automation-id="verifyPassword" /></label>
      <label><input type="checkbox" id="terms-cb" /> I agree</label>
      <button type="submit" data-automation-id="createAccountSubmitButton">Create Account</button>
      <button type="button" data-automation-id="signInLink">Sign In</button>
    </div>

    <div id="forgot-view" style="display:none">
      <h1>Forgot Password</h1>
      <label>Email Address*<input type="email" data-automation-id="email" /></label>
      <button type="submit" data-automation-id="resetPasswordButton">Reset Password</button>
      <div id="forgot-sent" style="display:none">We sent an email with instructions.</div>
    </div>

    <div id="wizard-view" style="display:none">
      <div data-automation-id="progressBarActiveStep">My Information</div>
      <input type="text" data-automation-id="legalNameSection_firstName" />
      <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button>
    </div>
  </div>
  <script>
    window.__events = [];
    const show = (id) => {
      for (const v of ['signin-view', 'create-view', 'forgot-view', 'wizard-view']) {
        document.getElementById(v).style.display = (v === id ? 'block' : 'none');
      }
    };
    document.querySelector('[data-automation-id="signInSubmitButton"]').addEventListener('click', () => {
      window.__events.push('signin_submit');
      document.getElementById('signin-error').style.display = 'block';
    });
    document.querySelector('[data-automation-id="createAccountLink"]').addEventListener('click', () => {
      window.__events.push('clicked_create_account_link');
      show('create-view');
    });
    document.querySelector('[data-automation-id="signInLink"]').addEventListener('click', () => {
      window.__events.push('clicked_signin_link');
      show('signin-view');
    });
    document.querySelector('[data-automation-id="forgotPasswordLink"]').addEventListener('click', () => {
      window.__events.push('clicked_forgot_password');
      show('forgot-view');
    });
    document.querySelector('[data-automation-id="createAccountSubmitButton"]').addEventListener('click', () => {
      window.__events.push('create_account_submit');
      if ('${createAccountOutcome}' === 'wizard') {
        show('wizard-view');
      } else if ('${createAccountOutcome}' === 'already_exists') {
        const err = document.getElementById('create-error');
        err.textContent = 'An account with this email address already exists.';
        err.style.display = 'block';
      }
    });
    document.querySelector('[data-automation-id="resetPasswordButton"]').addEventListener('click', () => {
      window.__events.push('reset_password_submit');
      document.getElementById('forgot-sent').style.display = 'block';
    });
  </script>
</body>
</html>`;
}

test('Wrong password/locked Sign In clicks Create Account and enters My Information wizard', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const html = buildWorkdayAuthHtml({ createAccountOutcome: 'wizard' });
    await page.route('https://test.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: html })
    );
    await page.goto('https://test.wd1.myworkdayjobs.com/en-US/Careers/job/Test-Role_123/apply/autofillWithResume');

    const result = await handleWorkday(page, {
      email: 'shashidher.mylarapu@applywizard.ai',
      password: 'Applywizz@2026789',
      mode: 'signin',
      profile: { _applyWizzId: 'AWL-TEST' },
    });

    const events = await page.evaluate(() => window.__events);
    assert.equal(result, true);
    assert.ok(events.includes('signin_submit'), 'Should attempt Sign In first');
    assert.ok(events.includes('clicked_create_account_link'), 'Should click Create Account link on wrong-password/locked');
    assert.ok(events.includes('create_account_submit'), 'Should submit Create Account form');
  } finally {
    await browser.close().catch(() => {});
  }
});

test('Wrong password/locked clicks Create Account -> Already Exists -> switches to Forgot Password', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const html = buildWorkdayAuthHtml({ createAccountOutcome: 'already_exists' });
    await page.route('https://test.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: html })
    );
    await page.goto('https://test.wd1.myworkdayjobs.com/en-US/Careers/job/Test-Role_123/apply/autofillWithResume');

    const result = await handleWorkday(page, {
      email: 'shashidher.mylarapu@applywizard.ai',
      password: 'Applywizz@2026789',
      mode: 'signin',
      profile: { _applyWizzId: 'AWL-TEST', _isScanOnly: true },
    });

    const events = await page.evaluate(() => window.__events);
    assert.ok(events.includes('signin_submit'), 'Should attempt Sign In first');
    assert.ok(events.includes('clicked_create_account_link'), 'Should click Create Account link');
    assert.ok(events.includes('create_account_submit'), 'Should submit Create Account form');
    assert.ok(events.includes('clicked_forgot_password'), 'Should switch to Forgot Password when account already exists');
    assert.ok(
      result?.isZohoNotConnected || result?.passwordResetPending || result?.reason === 'zoho mail not connected' || result?.reason === 'password_reset_pending',
      `Expected Zoho/password-reset outcome, got: ${JSON.stringify(result)}`
    );
  } finally {
    await browser.close().catch(() => {});
  }
});

test('Two login forms (popup + in-page): cancels popup and continues with in-page flow', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const html = `<!DOCTYPE html>
<html><body>
  <div role="dialog" id="auth-popup" style="display:block">
    <h2>Popup Sign In</h2>
    <input type="email" data-automation-id="email" />
    <input type="password" data-automation-id="password" />
    <button type="submit" data-automation-id="signInSubmitButton">Sign In</button>
    <button type="button" aria-label="Close" onclick="window.__popupClosed = true; document.getElementById('auth-popup').style.display='none';">Cancel</button>
  </div>
  <main>
    <div id="inpage-signin">
      <h1>In-Page Sign In</h1>
      <div id="signin-err" class="error-message" style="display:none">You may have entered the wrong email address or password or your account might be locked.</div>
      <input type="email" data-automation-id="email" />
      <input type="password" data-automation-id="password" />
      <button type="submit" data-automation-id="signInSubmitButton" onclick="document.getElementById('signin-err').style.display='block';">Sign In</button>
      <button type="button" data-automation-id="createAccountLink" onclick="document.getElementById('inpage-signin').style.display='none'; document.getElementById('inpage-create').style.display='block';">Create Account</button>
    </div>
    <div id="inpage-create" style="display:none">
      <input type="email" data-automation-id="email" />
      <input type="password" data-automation-id="password" />
      <input type="password" data-automation-id="verifyPassword" />
      <button type="submit" data-automation-id="createAccountSubmitButton" onclick="document.getElementById('inpage-create').style.display='none'; document.getElementById('wizard').style.display='block';">Create Account</button>
    </div>
    <div id="wizard" style="display:none">
      <div data-automation-id="progressBarActiveStep">My Information</div>
      <input type="text" data-automation-id="legalNameSection_firstName" />
      <button type="button" data-automation-id="pageFooterNextButton">Save and Continue</button>
    </div>
  </main>
</body></html>`;
    await page.route('https://test.wd1.myworkdayjobs.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: html })
    );
    await page.goto('https://test.wd1.myworkdayjobs.com/en-US/Careers/job/Test-Role_123/apply/autofillWithResume');

    const result = await handleWorkday(page, {
      email: 'venkata.pasumarthi@applywizard.ai',
      password: 'Applywizz@2026789',
      mode: 'signin',
      profile: { _applyWizzId: 'AWL-TEST' },
    });

    const popupClosed = await page.evaluate(() => Boolean(window.__popupClosed));
    assert.equal(popupClosed, true, 'Should close popup login modal when in-page form exists');
    assert.equal(result, true, 'Should complete in-page Create Account flow and enter wizard');
  } finally {
    await browser.close().catch(() => {});
  }
});
