/**
 * workdayVerification.mjs — Automated Workday Email Verification & Password Recovery via ZOHO_MAIL_READER
 *
 * Polls the local Zoho Mail Reader microservice for Workday activation/reset links or OTP codes,
 * navigates or fills them in the active Playwright browser session, and activates the account.
 */

import { extractWorkdayCompanyName, isInNavOrHeader, isWorkdayWizardVisible } from './discovery.mjs';
import { pollZohoWorkdayAuth, getZohoUser, listZohoUsers, isZohoMailboxConnected, extractWorkdayTenant } from './zohoMailClient.mjs';
import { actionGuard, PROTECTED_ACTIONS, doubleVerifyDomCondition, resolveTenantId, verifyPlaywrightTargetReady } from './actionGuard.mjs';

/** Global in-memory registry tracking recent password reset requests (valid for 2 hours) */
export const PASSWORD_RESET_TRACKER = new Map();

/**
 * Strict double DOM verification for Workday "verification link has been sent" banner/text.
 */
export async function isVerificationEmailSentBannerVisible(page) {
  const res = await doubleVerifyDomCondition(page, async (p) => {
    if (!p || typeof p.evaluate !== 'function') return false;
    return p.evaluate(() => {
      const alertSelectors = '[role="alert"], [data-automation-id*="error" i], [data-automation-id*="message" i], .wd-popup';
      const alertText = Array.from(document.querySelectorAll(alertSelectors))
        .map((el) => (el.textContent || '').toLowerCase())
        .join(' ');
      const bodyText = (document.body?.innerText || '').toLowerCase();
      const combined = `${alertText} ${bodyText}`;
      return (
        combined.includes('verification link has been sent') ||
        combined.includes('we have sent you a verification') ||
        combined.includes('we have sent a verification') ||
        combined.includes("we've sent a verification") ||
        combined.includes('sent you a verification email') ||
        combined.includes('verification email has been sent') ||
        combined.includes('an email has been sent')
      );
    });
  });
  return res.confirmed;
}

/**
 * Strict double DOM verification for Workday "password reset instructions sent" banner/text.
 */
export async function isPasswordResetSentBannerVisible(page) {
  const res = await doubleVerifyDomCondition(page, async (p) => {
    if (!p || typeof p.evaluate !== 'function') return false;
    return p.evaluate(() => {
      const alertSelectors = '[role="alert"], [data-automation-id*="error" i], [data-automation-id*="message" i], .wd-popup';
      const alertText = Array.from(document.querySelectorAll(alertSelectors))
        .map((el) => (el.textContent || '').toLowerCase())
        .join(' ');
      const bodyText = (document.body?.innerText || '').toLowerCase();
      const combined = `${alertText} ${bodyText}`;
      return (
        combined.includes('email with instructions to reset your password') ||
        combined.includes('instructions to reset your password') ||
        combined.includes('reset link has been sent') ||
        combined.includes('check your email for instructions')
      );
    });
  });
  return res.confirmed;
}

function botLog(...args) {
  if (process.env.VERBOSE_LOGS === 'true') {
    console.log(...args);
  }
}

/**
 * Cleans and sanitizes a Workday URL, stripping away any unwanted surrounding text,
 * HTML/markdown remnants, quotes, brackets, angle brackets, or trailing punctuation.
 * Guarantees a pure, valid URL string to paste and run directly in the current active browser.
 * 
 * @param {string} raw
 * @returns {string|null}
 */
export function sanitizeWorkdayUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let url = raw.trim();
  // Strip any wrapping quotes, brackets, angle brackets
  url = url.replace(/^["'`<\(\[\{]+|["'`>\)\]\}]+$/g, '');
  // Extract strictly the http/https URL part, excluding whitespace, quotes, angle brackets, and markdown delimiters [ ] ( )
  const match = url.match(/https?:\/\/[^\s"'<>[\]()]+/i);
  if (!match) return null;
  url = match[0];
  // Iteratively strip trailing punctuation often attached in plain text emails
  while (/[.,;:!?)>"']$/.test(url)) {
    url = url.slice(0, -1);
  }
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Checks if the current page indicates that email verification is required.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function isWorkdayVerificationPage(page) {
  try {
    if (page && typeof page.$ === 'function') {
      const hasVerificationInput = await page.$([
        'input[data-automation-id="verificationCode"]',
        'input[data-automation-id*="code" i]:visible',
        'input[data-automation-id*="verification" i]:visible',
        'button[data-automation-id*="resend" i]:visible',
        'button:has-text("Resend Account Verification"):visible',
        'a:has-text("Resend Account Verification"):visible',
        'button:has-text("Resend verification"):visible',
        'a:has-text("Resend verification"):visible',
        'button:has-text("Resend email"):visible',
        'button:has-text("Resend code"):visible',
      ].join(', ')).catch(() => null);

      if (hasVerificationInput) return true;
    }

    if (page && typeof page.evaluate === 'function') {
      const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase());
      return (
        bodyText.includes('verify your account') ||
        bodyText.includes('verify your email') ||
        bodyText.includes('verify email') ||
        bodyText.includes('verification email') ||
        bodyText.includes('verification code') ||
        bodyText.includes('account may need verification') ||
        bodyText.includes('resend account verification') ||
        bodyText.includes("still can't sign in") ||
        bodyText.includes('need to be verified') ||
        bodyText.includes('need to be activated') ||
        bodyText.includes('activate your account') ||
        bodyText.includes('activate account') ||
        bodyText.includes('activation link') ||
        bodyText.includes('confirm your email') ||
        bodyText.includes('confirm your account') ||
        bodyText.includes('check your email') ||
        bodyText.includes('check your inbox') ||
        bodyText.includes('check your spam') ||
        bodyText.includes('we sent an email') ||
        bodyText.includes('we sent a verification') ||
        bodyText.includes('we have sent you a verification') ||
        bodyText.includes('we have sent a verification') ||
        bodyText.includes("we've sent a verification") ||
        bodyText.includes('sent you a verification') ||
        bodyText.includes('verification link') ||
        bodyText.includes('an email has been sent') ||
        bodyText.includes("we've sent an email") ||
        bodyText.includes('we have sent an email') ||
        bodyText.includes('email was sent') ||
        bodyText.includes('a message has been sent') ||
        bodyText.includes('instructions have been sent') ||
        bodyText.includes('instructions were sent') ||
        bodyText.includes('validate your email') ||
        bodyText.includes('validate your account') ||
        bodyText.includes('enter the code') ||
        bodyText.includes('enter code') ||
        bodyText.includes('code was sent')
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Checks if the current page is on the Workday Forgot Password form.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function isWorkdayForgotPasswordPage(page) {
  try {
    if (page && typeof page.$ === 'function') {
      const resetBtn = await page.$('button[data-automation-id="resetPasswordButton"]:visible').catch(() => null);
      if (resetBtn) return true;
    }
    if (page && typeof page.evaluate === 'function') {
      const bodyText = await page.evaluate(() => (document.body?.innerText || '').toLowerCase());
      return (
        bodyText.includes('forgot password') &&
        (bodyText.includes('reset password') || bodyText.includes('instructions to reset'))
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Detects whether Workday displays an invalid password, wrong credentials, or account locked message.
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function detectWrongPasswordOrLocked(page) {
  try {
    if (!page || typeof page.evaluate !== 'function') return false;
    return await page.evaluate(() => {
      // 1. Error banners or alert boxes
      const errorEls = Array.from(document.querySelectorAll(
        '.error-message, [data-automation-id*="error" i], [role="alert"], [data-uxi-element-id*="error" i], .css-1q2092k, .css-14pfav7'
      ));
      for (const el of errorEls) {
        const txt = (el.textContent || '').toLowerCase();
        if (
          txt.includes('invalid user name or password') ||
          txt.includes('invalid username or password') ||
          txt.includes('or your account might be locked') ||
          txt.includes('account might be locked') ||
          txt.includes('account has been locked') ||
          txt.includes('account is locked') ||
          txt.includes('temporarily locked') ||
          txt.includes('too many failed attempts') ||
          txt.includes('wrong password') ||
          txt.includes('incorrect password') ||
          txt.includes('invalid password') ||
          txt.includes('unable to sign in') ||
          txt.includes('cannot sign in')
        ) {
          return true;
        }
      }

      // 2. Body text check
      const body = (document.body?.innerText || '').toLowerCase();
      return (
        body.includes('invalid user name or password') ||
        body.includes('invalid username or password') ||
        body.includes('or your account might be locked') ||
        body.includes('account might be locked') ||
        body.includes('account has been locked') ||
        body.includes('account is locked due to') ||
        body.includes('your account is temporarily locked') ||
        body.includes('too many failed attempts') ||
        body.includes('wrong password') ||
        body.includes('incorrect password')
      );
    }).catch(() => false);
  } catch {
    return false;
  }
}

/**
 * Returns true if page is a Workday password reset / set page.
 */
export async function isWorkdayPasswordResetSetPage(page) {
  try {
    if (!page) return false;
    const url = (typeof page.url === 'function' ? page.url() : '').toLowerCase();
    if (url.includes('/passwordreset/') || url.includes('/resetpassword') || url.includes('/forgotpassword') || url.includes('passwordreset') || url.includes('password_reset')) return true;

    if (typeof page.evaluate === 'function') {
      return await page.evaluate(() => {
        const u = (window.location.href || '').toLowerCase();
        if (u.includes('/passwordreset/') || u.includes('/resetpassword') || u.includes('/forgotpassword') || u.includes('passwordreset') || u.includes('password_reset')) return true;

        const inputs = Array.from(document.querySelectorAll('input')).filter(i => {
          const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
          const name = (i.name || '').toLowerCase();
          return autoId !== 'beecatcher' && name !== 'website' && i.offsetParent !== null;
        });

        const buttons = Array.from(document.querySelectorAll('button, a')).filter(b => b.offsetParent !== null);

        const hasResetBtn = buttons.some(b => {
          const autoId = (b.getAttribute('data-automation-id') || '').toLowerCase();
          const text = (b.textContent || '').trim().toLowerCase();
          return autoId.includes('resetpassword') || autoId.includes('changepassword') ||
                 text === 'reset password' || text === 'change password' || text.includes('reset password');
        });

        const hasNewOrVerifyPwd = inputs.some(i => {
          const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
          const name = (i.name || '').toLowerCase();
          return autoId.includes('newpassword') || autoId.includes('verify') || name.includes('newpassword') || name.includes('verify');
        });

        const hasEmail = inputs.some(i => {
          const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
          const name = (i.name || '').toLowerCase();
          return (i.type === 'email' || autoId.includes('email') || name.includes('email') || autoId.includes('username')) && !autoId.includes('password');
        });

        const pwdCount = inputs.filter(i => i.type === 'password' || (i.getAttribute('data-automation-id') || '').toLowerCase().includes('password')).length;

        return (hasResetBtn && (hasNewOrVerifyPwd || pwdCount >= 2 || !hasEmail)) || (pwdCount >= 2 && !hasEmail && u.includes('password'));
      }).catch(() => false);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Automatically completes the Workday Password Setup / Password Reset form.
 * 1. Locates new password and verify password fields with SPA wait/polling
 * 2. Types password with events (input, change, blur) and React native value setter
 * 3. Clicks Reset Password / Change Password / Submit button
 * 4. Handles post-reset navigation, clicking "Sign In" / "Continue" or automatically entering credentials to log in!
 *
 * @param {import('playwright').Page} page
 * @param {string} [email]
 * @param {string} [password]
 * @returns {Promise<boolean>} True if password setup form was detected and submitted
 */
export async function completeWorkdayPasswordResetForm(page, email, password) {
  const targetPassword = password || process.env.WORKDAY_PASSWORD || 'Applywizz@2026789';
  const targetEmail = email || process.env.WORKDAY_EMAIL || '';
  if (!page) return false;

  botLog('   🔍 [WorkdayBot] Checking for Workday password reset / set form...');

  const url = typeof page.url === 'function' ? page.url() : '';
  const isLikelyResetUrl = url.includes('/passwordreset/') || url.includes('password') || url.includes('reset');
  const maxAttempts = isLikelyResetUrl ? 8 : 1;
  let formReady = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const isReset = await isWorkdayPasswordResetSetPage(page);
    if (isReset) {
      const inputCount = (typeof page.evaluate === 'function')
        ? await page.evaluate(() => {
            return document.querySelectorAll('input[type="password"], input[data-automation-id*="password" i], input[data-automation-id*="Password" i]').length;
          }).catch(() => 0)
        : 1;
      if (inputCount >= 1) {
        formReady = true;
        break;
      }
    }
    if (attempt < maxAttempts - 1) {
      await page.waitForTimeout(600);
    }
  }

  if (!formReady) {
    console.log('   ℹ️  [WorkdayBot] Password reset form not detected within timeout.');
    return false;
  }

  botLog('   🔑 [WorkdayBot] Password setup form detected — setting new password and confirmation password...');

  // 1. Fill fields in DOM with full React event dispatching
  if (typeof page.evaluate === 'function') {
    await page.evaluate((pwd) => {
      const rawInputs = Array.from(document.querySelectorAll('input')).filter(i => {
        const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
        const name = (i.name || '').toLowerCase();
        return autoId !== 'beecatcher' && name !== 'website' && i.offsetParent !== null;
      });

      const pwdInputs = rawInputs.filter(i => {
        const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
        const type = (i.type || '').toLowerCase();
        return type === 'password' || autoId.includes('password');
      });

      if (pwdInputs.length === 0) return { success: false, filled: 0 };

      let newInp = pwdInputs.find(i => {
        const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
        const name = (i.name || '').toLowerCase();
        return (autoId.includes('new') || name.includes('new')) && !autoId.includes('verify') && !name.includes('verify');
      }) || pwdInputs[0];

      let verifyInp = pwdInputs.find(i => {
        const autoId = (i.getAttribute('data-automation-id') || '').toLowerCase();
        const name = (i.name || '').toLowerCase();
        const ph = (i.placeholder || '').toLowerCase();
        return autoId.includes('verify') || autoId.includes('confirm') || name.includes('verify') || name.includes('confirm') || ph.includes('verify') || ph.includes('confirm');
      }) || (pwdInputs.length > 1 ? pwdInputs[1] : null);

      const setVal = (el, val) => {
        if (!el) return;
        el.focus();
        const proto = window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) {
          setter.call(el, val);
        } else {
          el.value = val;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      };

      if (newInp) setVal(newInp, pwd);
      if (verifyInp) setVal(verifyInp, pwd);

      return {
        success: true,
        hasNew: !!newInp,
        hasVerify: !!verifyInp,
        count: pwdInputs.length,
      };
    }, targetPassword).catch(() => ({ success: false }));
  }

  // 2. Also fill via Playwright handles to ensure Playwright's browser layer synchronizes keystrokes
  if (typeof page.$$ === 'function') {
    const pwHandles = await page.$$([
      'input[data-automation-id="newPassword"]',
      'input[data-automation-id="verifyPassword"]',
      'input[data-automation-id="verifyNewPassword"]',
      'input[type="password"]',
    ].join(', ')).catch(() => []);

    for (const h of pwHandles) {
      if (await h.isVisible().catch(() => false)) {
        const autoId = (await h.getAttribute('data-automation-id').catch(() => '')).toLowerCase();
        if (autoId === 'beecatcher') continue;
        await h.fill(targetPassword).catch(() => {});
        await page.waitForTimeout(100);
      }
    }
  }

  botLog('   ✍️  [WorkdayBot] Successfully filled New Password and Confirmation Password.');
  await page.waitForTimeout(600);

  // 3. Locate and click submit button
  botLog('   💾 [WorkdayBot] Submitting new password and confirmation on reset form...');
  const saveBtn = (typeof page.$ === 'function')
    ? await page.$([
        'button[data-automation-id="changePasswordButton"]:not([disabled])',
        'button[data-automation-id="resetPasswordButton"]:not([disabled])',
        'button[data-automation-id="submitButton"]:not([disabled])',
        'button[type="submit"]:not([disabled])',
        'button:has-text("Change Password"):not([disabled])',
        'button:has-text("Reset Password"):not([disabled])',
        'button:has-text("Submit"):not([disabled])',
        'button:has-text("Save"):not([disabled])',
        'button[data-automation-id="changePasswordButton"]',
        'button[data-automation-id="resetPasswordButton"]',
        'button[data-automation-id="submitButton"]',
        'button:has-text("Change Password")',
        'button:has-text("Reset Password")',
        'button:has-text("Save")',
        'button:has-text("Submit")',
        'button[type="submit"]',
      ].join(', ')).catch(() => null)
    : null;

  if (saveBtn && await saveBtn.isVisible().catch(() => false)) {
    await saveBtn.click({ force: true }).catch(() => saveBtn.evaluate(el => el.click()));
  } else if (page.keyboard) {
    await page.keyboard.press('Enter').catch(() => {});
  }

  await page.waitForTimeout(600);
  try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
  await page.waitForTimeout(400);

  // 4. Post-reset check: If application wizard is already reached, return immediately
  if (typeof isWorkdayWizardVisible === 'function' && await isWorkdayWizardVisible(page)) {
    botLog('   ✅ [WorkdayBot] Application wizard already reached post-reset!');
    return true;
  }

  // 5. Post-reset check: Click any "Sign In" or "Continue" action button
  const postActionBtn = (typeof page.$ === 'function')
    ? await page.$([
        'button[data-automation-id*="signIn" i]:visible',
        'a[data-automation-id*="signIn" i]:visible',
        'button:has-text("Sign In"):visible',
        'a:has-text("Sign In"):visible',
        'button:has-text("Continue"):visible',
        'a:has-text("Continue"):visible',
        'button[data-automation-id*="continue" i]:visible',
        'a[data-automation-id*="continue" i]:visible',
        'button:has-text("Log In"):visible',
        'a:has-text("Log In"):visible',
        'button[data-automation-id="adventureButton"]:visible',
        'a[data-automation-id="adventureButton"]:visible',
        'button[data-automation-id="jobPostingApplyButton"]:visible',
        'a[data-automation-id="jobPostingApplyButton"]:visible',
      ].join(', ')).catch(() => null)
    : null;

  if (postActionBtn && !await isInNavOrHeader(postActionBtn)) {
    botLog('   🔗 [WorkdayBot] Clicking post-reset action button ("Sign In" / "Continue")...');
    await postActionBtn.click({ force: true }).catch(() => postActionBtn.evaluate(el => el.click()));
    await page.waitForTimeout(600);
    try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
  }

  // 6. Post-reset check: If login form appears (Email + Password), automatically fill credentials and submit
  const emailInp = (typeof page.$ === 'function')
    ? await page.$('input[data-automation-id="email"]:visible, input[data-automation-id="userName"]:visible, input[type="email"]:visible, input[name="email"]:visible, input[name="userName"]:visible').catch(() => null)
    : null;
  const pwdInp = (typeof page.$ === 'function')
    ? await page.$('input[data-automation-id="password"]:visible, input[type="password"]:visible, input[name="password"]:visible').catch(() => null)
    : null;
  const submitSignIn = (typeof page.$ === 'function')
    ? await page.$('button[data-automation-id="signInSubmitButton"]:visible, button:has-text("Sign In"):visible, button[type="submit"]:visible').catch(() => null)
    : null;

  if (emailInp && pwdInp && submitSignIn && targetEmail) {
    botLog(`   🔐 [WorkdayBot] Sign-in form visible post-reset — automatically logging in as ${targetEmail}...`);
    await emailInp.click().catch(() => {});
    await emailInp.fill(targetEmail);
    await page.waitForTimeout(200);
    await pwdInp.click().catch(() => {});
    await pwdInp.fill(targetPassword);
    await page.waitForTimeout(200);
    await submitSignIn.click({ force: true }).catch(() => submitSignIn.evaluate(el => el.click()));
    await page.waitForTimeout(800);
    try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
  }

  // 7. Post-reset check: If URL still contains a redirect parameter, navigate directly to destination
  try {
    if (typeof page.url === 'function') {
      const currentUrl = page.url();
      if (currentUrl.includes('passwordreset') && currentUrl.includes('redirect=')) {
        const u = new URL(currentUrl);
        const redirectParam = u.searchParams.get('redirect');
        if (redirectParam) {
          const targetUrl = new URL(redirectParam, u.origin).toString();
          botLog(`   🚀 [WorkdayBot] Navigating directly to post-reset redirect destination: ${targetUrl}`);
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
          await page.waitForTimeout(600);
          try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
        }
      }
    }
  } catch {}

  botLog('   ✅ [WorkdayBot] Password reset form submitted and post-reset flow executed.');
  return true;
}

/**
 * Polls ZOHO_MAIL_READER for a Workday verification email and handles either link or OTP code.
 * 
 * @param {import('playwright').Page} page - Active browser page in your bot
 * @param {Object} options
 * @param {string} options.email - The applicant's email address
 * @param {string} [options.password] - Candidate password to set if a password reset / new password form appears
 * @param {string} [options.company] - Company name (e.g. "nvidia", "target")
 * @param {number} [options.timeoutMs=60000] - Max wait time (default: 60s)
 * @returns {Promise<{ success: boolean, type: string, url?: string, code?: string, onWizard?: boolean }>}
 */
async function checkIfAlreadyOnApplicationWizard(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return false;
  if (typeof page.evaluate !== 'function') return false;

  const isAuthOrVerification = await page.evaluate(() => {
    const isLoginInput = document.querySelector('input[type="password"]:visible, input[data-automation-id="password"]:visible, [data-automation-id="signInSubmitButton"]:visible');
    const pageText = (document.body?.innerText || '').toLowerCase();
    const isVerifyScreen = /verify\s*(?:your)?\s*email|check\s*your\s*inbox|security\s*code|enter\s*(?:the)?\s*code/i.test(pageText);
    const hasVerifyBtn = Boolean(document.querySelector('button[data-automation-id*="verify" i], button[data-automation-id*="code" i]'));
    return Boolean(isLoginInput || (isVerifyScreen && hasVerifyBtn));
  }).catch(() => false);

  if (isAuthOrVerification) return false;
  return await isWorkdayWizardVisible(page).catch(() => false);
}

export async function resolveWorkdayVerification(page, {
  email,
  password,
  company,
  startTime,
  timeoutMs = 75000,
  applywizzId = '',
  taskId = '',
  distributionId = '',
  jobUrl = '',
  isReset = false,
  forcePoll = false,
} = {}) {
  // Fast path: if the page is already on the application form (e.g. My Information), skip polling immediately!
  if (await checkIfAlreadyOnApplicationWizard(page)) {
    console.log('   🎉 [WorkdayBot] Application Wizard / My Information is ALREADY ACTIVE! Skipping email verification polling.');
    return { success: true, type: 'direct_wizard', onWizard: true };
  }

  // STRICT REQUIREMENT: Only verify if Workday is ACTUALLY presenting an email verification challenge,
  // unless explicitly requested (e.g. password reset or forced polling).
  const isChallenged = isReset || forcePoll || (await isWorkdayVerificationPage(page));
  if (!isChallenged) {
    console.log('   ℹ️ [WorkdayBot] No email verification challenge detected on page. Proceeding directly with application flow without querying Zoho.');
    return { success: true, type: 'no_verification_needed' };
  }

  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanAwlId = String(applywizzId || '').replace(/["'\[\]\\]/g, '').trim().toUpperCase();
  const zohoReason = `zoho mail not connected (AWL-ID: ${cleanAwlId || 'N/A'}, mail: ${cleanEmail})`;

  // FIRST CHECK CONNECTION STATUS: If verification is required AND candidate mailbox is NOT connected in Zoho,
  // capture failure screenshot, stream to Supabase Storage, and immediately mark failed.
  const isConnected = await isZohoMailboxConnected(cleanEmail);
  if (!isConnected) {
    console.log(`   ❌ [WorkdayBot] Verification required but candidate ${cleanEmail} mailbox is NOT CONNECTED in Zoho Mail Reader! Capturing proof screenshot and marking failed.`);
    let shotUrl = null;
    try {
      const { takeScreenshot } = await import('./reporter.mjs');
      shotUrl = await takeScreenshot(page, 'failed-zoho-mail-not-connected', {
        _applyWizzId: cleanAwlId,
        applywizz_id: cleanAwlId,
        taskId,
        jobUrl,
        _company: company,
      }).catch(() => null);
    } catch {}

    const now = new Date().toISOString();
    try {
      const { updateClientZohoStatus, updateQueueTaskStatus, request } = await import('./supabaseClient.mjs');
      if (cleanEmail) {
        await updateClientZohoStatus(cleanEmail, { status: 'not_connected', connected: false }).catch(() => {});
      }
      if (taskId) {
        await updateQueueTaskStatus(taskId, {
          status: 'failed',
          errorMessage: zohoReason,
          screenshotUrl: shotUrl,
        }).catch(() => {});
      }
      // Note: State transitions on job_distributions are governed by the worker pool
      // to strictly preserve the 3-attempt lifecycle before marking failed.
      if (cleanAwlId && jobUrl) {
        await request('batch_job_queue', {
          method: 'PATCH',
          query: `?applywizz_id=ilike.*${encodeURIComponent(cleanAwlId)}*&job_url=eq.${encodeURIComponent(jobUrl)}`,
          body: {
            status: 'failed',
            error_message: zohoReason,
            screenshot_url: shotUrl,
            updated_at: now,
          },
        }).catch(() => {});
      }
    } catch (err) {
      console.warn(`   ⚠️ [WorkdayBot] Error updating Zoho disconnected status in database: ${err.message}`);
    }

    return {
      success: false,
      reason: 'zoho mail not connected',
      status: 'zoho_not_connected',
      isZohoNotConnected: true,
      error: zohoReason,
      screenshotUrl: shotUrl,
    };
  }

  const effectiveJobUrl = jobUrl || (page && typeof page.url === 'function' ? page.url() : '');
  const effectiveCompany = company || (page && typeof page.url === 'function' ? extractWorkdayCompanyName(page.url()) : '');
  const resolvedTenant = extractWorkdayTenant(effectiveJobUrl) || resolveTenantId(effectiveJobUrl || effectiveCompany);

  // Active Trigger (Guarded by ActionGuard + Strict Double DOM Verification):
  // Only click "Resend Account Verification" if Workday hasn't already confirmed the email was sent
  // AND ActionGuard grants an atomic claim for this tenant+account.
  if (page && typeof page.locator === 'function') {
    const resendBtn = page.locator([
      'button:has-text("Resend Account Verification")',
      'a:has-text("Resend Account Verification")',
      'button:has-text("Resend verification")',
      'a:has-text("Resend verification")',
      'button:has-text("Resend email")',
      'a:has-text("Resend email")',
      'button:has-text("Resend code")',
      'a:has-text("Resend code")',
      '[data-automation-id*="resend" i]',
    ].join(', ')).first();
    const targetReady = await verifyPlaywrightTargetReady(resendBtn);
    if (targetReady.ready) {
      const guardRes = await actionGuard.guardAction({
        tenantId: resolvedTenant,
        clientId: cleanAwlId || null,
        accountId: cleanEmail,
        actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
        actionScope: resolvedTenant || 'verification',
        preCheck: async () => {
          const alreadySent = await isVerificationEmailSentBannerVisible(page);
          return { alreadySatisfied: alreadySent, reason: alreadySent ? 'verification_banner_already_visible' : null };
        },
        reconcile: async () => {
          const alreadySent = await isVerificationEmailSentBannerVisible(page);
          return alreadySent
            ? { outcome: 'completed', metadata: { reconciledFromDom: true } }
            : { outcome: 'unknown', reason: 'unconfirmed_resend_state' };
        },
        execute: async () => {
          botLog('   📩 [WorkdayBot] ActionGuard claimed resend_verification — clicking "Resend Account Verification" once...');
          await resendBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
          const sentConfirmed = await isVerificationEmailSentBannerVisible(page);
          return {
            success: true,
            outcome: sentConfirmed ? 'completed' : 'unknown',
            metadata: { sentBannerConfirmed: sentConfirmed },
          };
        },
      });
      if (guardRes.executed && guardRes.success) {
        startTime = Date.now();
      } else if (guardRes.skipped) {
        botLog(`   🛡️ [ActionGuard] Skipped Resend Verification click (${guardRes.reason}) — polling Zoho Mail directly.`);
      }
    }
  }

  const cutoff = startTime ? (Number(startTime) - 15000) : (Date.now() - 300000);
  const effectivePollTimeoutMs = timeoutMs < 25000 ? timeoutMs : Math.max(timeoutMs || 120000, 120000);
  const pollEveryMs = timeoutMs < 25000 ? 3000 : 30000;

  botLog(`   📧 [WorkdayBot] Polling Zoho Mail Reader for candidate ${email}${effectiveCompany ? ` (${effectiveCompany})` : ''} (every ${Math.round(pollEveryMs / 1000)}s for ${Math.round(effectivePollTimeoutMs / 1000)}s)...`);

  const pollRes = await pollZohoWorkdayAuth({
    email,
    company: effectiveCompany,
    jobUrl: effectiveJobUrl,
    cutoffTime: cutoff,
    triggerTime: startTime || cutoff,
    timeoutMs: effectivePollTimeoutMs,
    pollIntervalMs: pollEveryMs,
  });

  if (pollRes?.found) {
    if (pollRes.verificationLink) {
      const cleanLink = sanitizeWorkdayUrl(pollRes.verificationLink);
      if (!cleanLink) {
        console.warn(`   ⚠️  [WorkdayBot] Invalid link extracted from Zoho: ${pollRes.verificationLink}`);
        return { success: false, reason: 'invalid_link' };
      }

      botLog(`   🔗 [WorkdayBot] Captured authentic verification link: ${cleanLink}`);
      botLog('   🌐 [WorkdayBot] Navigating directly in active browser session...');
      let navTargetPage = page;
      if (!navTargetPage || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
        const ctx = page?.context?.();
        if (ctx) {
          const openPages = ctx.pages?.() || [];
          navTargetPage = openPages.find(p => !p.isClosed()) || (await ctx.newPage().catch(() => null));
        }
      }
      if (!navTargetPage || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
        console.warn('   ⚠️ [WorkdayBot] Target page/context is closed, cannot navigate to verification link.');
        return { success: false, reason: 'browser_closed' };
      }

      try {
        await navTargetPage.goto(cleanLink, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (navErr) {
        if (/closed/i.test(navErr?.message) || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
          console.warn(`   ⚠️ [WorkdayBot] Page closed during navigation to verification link: ${navErr?.message}`);
          return { success: false, reason: 'browser_closed' };
        }
        console.warn(`   ⚠️ [WorkdayBot] First goto attempt hit ${navErr?.message}, retrying...`);
        await navTargetPage.goto(cleanLink, { waitUntil: 'load', timeout: 45000 }).catch(() => {});
      }
      if (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed()) {
        return { success: false, reason: 'browser_closed' };
      }
      await navTargetPage.waitForTimeout(3000);
      try { await navTargetPage.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
      page = navTargetPage;

      // Complete password setup form if present
      const resetCompleted = await completeWorkdayPasswordResetForm(page, email, password);

      // Check for post-action buttons (Sign In / Continue)
      if (typeof page.locator === 'function') {
        const actionBtn = page.locator([
          'button:has-text("Sign In")',
          'a:has-text("Sign In")',
          'button:has-text("Log In")',
          'a:has-text("Log In")',
          'button:has-text("Continue")',
          'a:has-text("Continue")',
          'button[data-automation-id*="continue" i]',
          'a[data-automation-id*="continue" i]',
          'button[data-automation-id="signInSubmitButton"]',
          'button[data-automation-id="adventureButton"]',
          'a[data-automation-id="adventureButton"]',
          'button[data-automation-id="jobPostingApplyButton"]',
          'a[data-automation-id="jobPostingApplyButton"]',
        ].join(', ')).first();

        if (await actionBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
          botLog('   🔗 [WorkdayBot] Clicking post-activation action button...');
          await actionBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
          try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
        }
      }

      // If landed on Sign In form post-activation, log in directly:
      let hasPwd = typeof page.$ === 'function' ? await page.$('input[data-automation-id="password"]:visible, input[type="password"]:visible').catch(() => null) : null;
      if (!hasPwd && typeof page.waitForSelector === 'function') {
        try {
          await page.waitForSelector('input[data-automation-id="password"]:visible, input[type="password"]:visible', { timeout: 4000 });
          hasPwd = true;
        } catch {}
      }
      if (hasPwd && email && password) {
        botLog('   🔑 [WorkdayBot] Sign In form active post-verification link — submitting credentials...');
        const { workdayLogin } = await import('./workday.mjs');
        await workdayLogin(page, email, password);
        await page.waitForTimeout(2500);
        try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
      }

      const onWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;
      botLog(`   ✅ [WorkdayBot] Account verification / password link processed successfully${onWizard ? ' (Application Wizard active)' : ''}.`);
      return { success: true, type: pollRes.type || 'link', url: cleanLink, passwordReset: resetCompleted, onWizard };
    }

    if (pollRes.verificationCode) {
      botLog(`   🔑 [WorkdayBot] Received verification code from Zoho: ${pollRes.verificationCode}`);
      const codeInput = page.locator([
        'input[data-automation-id="verificationCode"]',
        'input[data-automation-id*="code" i]',
        'input[data-automation-id*="verification" i]',
        'input[name="code"]',
        'input[id*="verification" i]',
        'input[type="text"]:visible',
      ].join(', ')).first();

      if (await codeInput.isVisible({ timeout: 4000 }).catch(() => false)) {
        await codeInput.fill(pollRes.verificationCode);
      } else {
        await page.keyboard.type(pollRes.verificationCode, { delay: 40 });
      }

      const submitBtn = page.locator([
        'button[data-automation-id="submitButton"]',
        'button[data-automation-id*="submit" i]',
        'button[data-automation-id*="verify" i]',
        'button:has-text("Verify")',
        'button:has-text("Submit")',
        'button[type="submit"]',
      ].join(', ')).first();

      if (await submitBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await submitBtn.click({ force: true });
      } else {
        await page.keyboard.press('Enter');
      }

      await page.waitForTimeout(3000);
      try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
      const onWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;
      return { success: true, type: 'code', code: pollRes.verificationCode, onWizard };
    }
  }

  if (pollRes?.reason === 'mailbox_not_connected' || pollRes?.reason === 'zoho mail not connected' || pollRes?.isZohoNotConnected) {
    console.log(`   ❌ [WorkdayBot] Candidate ${email} mailbox is not connected in Zoho Mail Reader.`);
    return {
      success: false,
      reason: 'zoho mail not connected',
      status: 'zoho_not_connected',
      isZohoNotConnected: true,
      error: zohoReason,
    };
  }

  console.log(`   ℹ️  [WorkdayBot] Verification email not received for ${email} within ${Math.round(effectivePollTimeoutMs / 1000)}s (${pollRes?.reason || 'timeout'}). Releasing browser for delayed pickup.`);
  return {
    success: false,
    reason: 'verification_pending',
    status: 'ready_for_review',
    verificationPending: true,
    requestedAt: startTime || Date.now(),
  };
}

/**
 * Automatically triggers the Workday Forgot Password workflow:
 * 1. Locates and clicks "Forgot your password?" on the Sign In form
 * 2. Enters candidate's email into the reset form (avoiding honeypot 'beecatcher')
 * 3. Hits "Reset Password" submit button (strictly ONE time only)
 * 4. Polls Zoho Mail API for the verification/reset link (45s per hit)
 * 5. If Zoho is not connected, closes browser and returns status 'zoho_not_connected' (reason: 'zoho mail not connected')
 * 6. If reset link does not arrive after 2 hits, closes browser and marks status 'failed' with error_message 'link timed out'
 * 7. If link arrives, completes password reset form and enters application wizard
 *
 * @param {import('playwright').Page} page
 * @param {Object} options
 * @param {string} options.email
 * @param {string} options.password
 * @param {string} [options.company]
 * @param {number} [options.timeoutMs=45000]
 * @param {string} [options.applywizzId]
 * @param {string} [options.jobUrl]
 * @param {string} [options.distributionId]
 * @param {string} [options.taskId]
 * @returns {Promise<{ success: boolean, url?: string, reason?: string, status?: string }>}
 */
export async function executeWorkdayForgotPassword(page, {
  email,
  password,
  company,
  timeoutMs = 90000,
  applywizzId = '',
  jobUrl = '',
  distributionId = '',
  taskId = '',
} = {}) {
  botLog(`   🔄 [WorkdayBot] Initiating automated Forgot Password recovery for ${email}...`);
  try {
    const { dismissAuthPopupIfInPageExists } = await import('./discovery.mjs');
    await dismissAuthPopupIfInPageExists(page).catch(() => false);
  } catch {}

  // 1. Locate and click "Forgot your password?" link/button (switching to Sign In tab if currently on Create Account)
  const forgotSelectors = [
    'button[data-automation-id="forgotPasswordLink"]',
    'a[data-automation-id="forgotPasswordLink"]',
    'button:has-text("Forgot your password?")',
    'a:has-text("Forgot your password?")',
    'button:has-text("Forgot Password")',
    'a:has-text("Forgot Password")',
    '[data-automation-id*="forgot" i]',
    'a[href*="forgotPassword" i]',
    'button[aria-label*="forgot" i]',
  ].join(', ');

  const findVisibleForgotBtn = async () => {
    const candidates = await page.$$(forgotSelectors).catch(() => []);
    for (const el of candidates) {
      if (await el.isVisible().catch(() => false)) return el;
    }
    return null;
  };

  let forgotBtn = await findVisibleForgotBtn();
  if (!forgotBtn) {
    // If Create Account tab is active, switch to Sign In so "Forgot your password?" becomes visible
    try {
      const { clickGatewaySignIn } = await import('./discovery.mjs');
      await clickGatewaySignIn(page);
    } catch {}
    await page.waitForTimeout(800).catch(() => {});
    forgotBtn = await findVisibleForgotBtn();
  }

  if (forgotBtn && (await forgotBtn.isVisible().catch(() => false))) {
    botLog('   🔗 [WorkdayBot] Clicking "Forgot your password?"...');
    await forgotBtn.click({ force: true }).catch(() => forgotBtn.evaluate(el => el.click()));
    await page.waitForTimeout(600).catch(() => {});
    try { await page.waitForLoadState('networkidle', { timeout: 3000 }); } catch {}
  } else {
    const isAlreadyOnForgot = typeof isWorkdayForgotPasswordPage === 'function' ? await isWorkdayForgotPasswordPage(page).catch(() => false) : false;
    if (!isAlreadyOnForgot) {
      botLog('   ⚠️  [WorkdayBot] Could not locate visible "Forgot your password?" link on page.');
      return { success: false, reason: 'forgot_link_not_found' };
    }
  }

  // 2. Wait for Forgot Password form (email input and Reset Password button)
  try {
    await page.waitForSelector('button[data-automation-id="resetPasswordButton"]:visible, input[data-automation-id="email"]:visible', { timeout: 8000 });
  } catch {}

  const fillClientEmail = async () => {
    const emailInputs = await page.$$('input[data-automation-id="email"], input[type="email"], input[name="email"], input[type="text"]');
    for (const inp of emailInputs) {
      if (await inp.isVisible().catch(() => false)) {
        const autoId = await inp.getAttribute('data-automation-id').catch(() => '');
        const name = await inp.getAttribute('name').catch(() => '');
        if (autoId === 'beecatcher' || name === 'website') continue;
        if (typeof inp.click === 'function') await inp.click().catch(() => {});
        if (typeof inp.fill === 'function') {
          await inp.fill('').catch(() => {});
          await inp.fill(email);
        }
        if (typeof inp.dispatchEvent === 'function') {
          await inp.dispatchEvent('input').catch(() => {});
          await inp.dispatchEvent('change').catch(() => {});
        }
        if (page.keyboard && typeof page.keyboard.press === 'function') {
          await page.keyboard.press('Tab').catch(() => {});
        }
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(300).catch(() => {});
        }
        return true;
      }
    }
    return false;
  };

  const getResetSubmitButton = async () => {
    const btns = await page.$$([
      'button[data-automation-id="resetPasswordButton"]',
      'button:has-text("Reset Password")',
      'button:has-text("Send verification link")',
      'button:has-text("Send")',
      'button:has-text("Resend")',
      'button[type="submit"]:visible',
    ].join(', ')).catch(() => []);
    for (const b of btns) {
      if (await b.isVisible().catch(() => false)) return b;
    }
    return null;
  };

  const cleanAwlId = String(applywizzId || '').replace(/[^a-zA-Z0-9_-]/g, '').trim().toUpperCase();
  const cleanEmailForGuard = String(email || '').trim().toLowerCase();
  const effectiveCompany = company || (page && typeof page.url === 'function' ? extractWorkdayCompanyName(page.url()) : '');
  const tenant = extractWorkdayTenant(jobUrl || (page && typeof page.url === 'function' ? page.url() : '')) || resolveTenantId(jobUrl || effectiveCompany);
  const trackerKey = `${cleanAwlId || email}:${tenant || effectiveCompany}`;

  // Check if reset was already requested within the active 2-hour window (local + distributed ActionGuard)
  const existingReset = PASSWORD_RESET_TRACKER.get(trackerKey);
  const isAlreadyRequested = existingReset && (Date.now() - existingReset.requestedAt < 2 * 60 * 60 * 1000);
  let requestTime = isAlreadyRequested ? existingReset.requestedAt : Date.now();
  let resetProofShotUrl = existingReset?.screenshotUrl || null;

  if (isAlreadyRequested) {
    console.log(`   ℹ️ [WorkdayBot] Password reset was ALREADY requested at ${new Date(requestTime).toLocaleTimeString()} (within 2h validity window). Skipping re-click to avoid token invalidation.`);
  } else {
    const forgotGuardRes = await actionGuard.guardAction({
      tenantId: tenant,
      clientId: cleanAwlId || null,
      accountId: cleanEmailForGuard,
      actionType: PROTECTED_ACTIONS.FORGOT_PASSWORD,
      actionScope: 'reset_request',
      preCheck: async () => {
        const alreadySent = await isPasswordResetSentBannerVisible(page);
        return { alreadySatisfied: alreadySent, reason: alreadySent ? 'reset_banner_already_visible' : null };
      },
      reconcile: async () => {
        const alreadySent = await isPasswordResetSentBannerVisible(page);
        return alreadySent
          ? { outcome: 'completed', metadata: { reconciledFromDom: true } }
          : { outcome: 'unknown', reason: 'unconfirmed_reset_state' };
      },
      execute: async () => {
        botLog(`   📩 [WorkdayBot] ActionGuard claimed forgot_password — submitting client email for password reset instructions (strictly single click)...`);

        const emailFilled = await fillClientEmail();
        if (!emailFilled) {
          console.log('   ⚠️  [WorkdayBot] Could not locate email input on Forgot Password form.');
          return { success: false, outcome: 'failed', reason: 'email_input_not_found' };
        }

        const submitBtn = await getResetSubmitButton();
        if (!submitBtn || !(await submitBtn.isVisible().catch(() => false))) {
          if (typeof isWorkdayPasswordResetSetPage === 'function' && await isWorkdayPasswordResetSetPage(page)) {
            return { success: true, outcome: 'completed', metadata: { alreadyOnSetPage: true } };
          }
          console.log('   ⚠️  [WorkdayBot] Could not locate "Reset Password" submit button.');
          return { success: false, outcome: 'failed', reason: 'submit_button_not_found' };
        }

        if (typeof submitBtn.scrollIntoViewIfNeeded === 'function') {
          await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
        }
        if (typeof submitBtn.click === 'function') {
          await submitBtn.click({ force: true }).catch(() => {
            if (typeof submitBtn.evaluate === 'function') return submitBtn.evaluate(el => el.click());
          });
        }
        if (page.keyboard && typeof page.keyboard.press === 'function') {
          await page.keyboard.press('Enter').catch(() => {});
        }
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(1500).catch(() => {});
        }
        try {
          await Promise.race([
            page.waitForLoadState('networkidle', { timeout: 4000 }),
            page.waitForSelector(':has-text("email with instructions"), :has-text("check your email"), :has-text("instructions")', { timeout: 3000 })
          ]);
        } catch {}

        // Verify whether Workday rejected reset or confirmed reset email sent
        const domCheck = await page.evaluate(() => {
          const txt = (document.body?.innerText || '').toLowerCase();
          return {
            adminError: txt.includes('failed to initiate password reset'),
            sentConfirmed: txt.includes('email with instructions') || txt.includes('check your email') || txt.includes('instructions to reset'),
          };
        }).catch(() => ({ adminError: false, sentConfirmed: false }));

        // MANDATORY SCREENSHOT: Immediately after clicking "Reset Password" once
        try {
          const { takeScreenshot } = await import('./reporter.mjs');
          resetProofShotUrl = await takeScreenshot(page, 'password-reset-requested', {
            applywizzId: cleanAwlId,
            taskId,
            company: effectiveCompany,
          });
          botLog(`   📸 [WorkdayBot] Mandatory proof screenshot captured post-reset request: ${resetProofShotUrl || 'Supabase Storage'}`);
        } catch (shotErr) {
          console.warn('   ⚠️ [WorkdayBot] Note on password-reset-requested screenshot:', shotErr.message);
        }

        if (domCheck.adminError) {
          return { success: false, outcome: 'failed', reason: 'workday_failed_to_initiate_password_reset' };
        }
        return {
          success: true,
          outcome: domCheck.sentConfirmed ? 'completed' : 'unknown',
          metadata: { sentConfirmed: domCheck.sentConfirmed },
        };
      },
    });

    if (forgotGuardRes.skipped) {
      botLog(`   🛡️ [ActionGuard] Skipped Forgot Password click (${forgotGuardRes.reason}) — polling Zoho Mail directly.`);
    } else if (forgotGuardRes.executed && !forgotGuardRes.success && forgotGuardRes.reason === 'email_input_not_found') {
      return { success: false, reason: 'email_input_not_found' };
    } else if (forgotGuardRes.executed && !forgotGuardRes.success && forgotGuardRes.reason === 'submit_button_not_found') {
      return { success: false, reason: 'submit_button_not_found' };
    }

    requestTime = Date.now();
    PASSWORD_RESET_TRACKER.set(trackerKey, {
      requestedAt: requestTime,
      email,
      company: effectiveCompany,
      tenant,
      jobUrl,
      screenshotUrl: resetProofShotUrl,
    });
  }

  const cleanEmail = String(email || '').trim().toLowerCase();
  const effectivePassword = password || process.env.WORKDAY_PASSWORD || 'Applywizz@2026789';

  const hitTimeoutMs = Math.max(timeoutMs || 120000, 120000);
  const lookbackCutoff = isAlreadyRequested ? (requestTime - 300000) : (Date.now() - 600000);
  botLog(`   ⏳ [WorkdayBot] Polling Zoho Mail Reader every 30s for password reset link for ${cleanEmail} (cutoff: ${new Date(lookbackCutoff).toLocaleTimeString()}, timeout: ${Math.round(hitTimeoutMs / 1000)}s)...`);

  // DIRECT POLLING: Poll Zoho Mail Reader every 30s for 2 minutes for password reset email link
  const pollRes = await pollZohoWorkdayAuth({
    email: cleanEmail,
    company: effectiveCompany,
    jobUrl: jobUrl || (page && typeof page.url === 'function' ? page.url() : ''),
    cutoffTime: lookbackCutoff,
    triggerTime: lookbackCutoff,
    timeoutMs: hitTimeoutMs,
    pollIntervalMs: 30000,
    isReset: true,
  }).catch((err) => {
    console.warn(`   ⚠️  [WorkdayBot] Error polling Zoho for password reset: ${err.message}`);
    return null;
  });

  if (pollRes?.isZohoNotConnected || pollRes?.reason === 'mailbox_not_connected') {
    console.log(`   ❌ [WorkdayBot] Candidate ${cleanEmail} mailbox is NOT CONNECTED in Zoho Mail Reader.`);
    return {
      success: false,
      status: 'zoho_not_connected',
      reason: 'zoho mail not connected',
      isZohoNotConnected: true,
      error: `zoho mail not connected (AWL-ID: ${cleanAwlId || 'N/A'}, mail: ${cleanEmail})`,
    };
  }

  // Authentic reset link fetched — paste and execute directly in CURRENT browser session!
  if (pollRes?.found && pollRes?.verificationLink) {
    const rawLink = pollRes.verificationLink;
    const cleanLink = sanitizeWorkdayUrl(rawLink) || rawLink;
    botLog(`   🎉 [WorkdayBot] Captured authentic password reset link from Zoho: ${cleanLink}`);
    botLog(`   🌐 [WorkdayBot] Pasting reset link into CURRENT browser session and running...`);

    let navTargetPage = page;
    if (!navTargetPage || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
      const ctx = page?.context?.();
      if (ctx) {
        const openPages = ctx.pages?.() || [];
        navTargetPage = openPages.find(p => !p.isClosed()) || (await ctx.newPage().catch(() => null));
      }
    }

    if (!navTargetPage || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
      console.warn('   ⚠️ [WorkdayBot] Target page/context is closed, cannot navigate to reset link.');
      return { success: false, reason: 'browser_closed' };
    }

    try {
      await navTargetPage.goto(cleanLink, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (navErr) {
      if (/closed/i.test(navErr?.message) || (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed())) {
        console.warn(`   ⚠️ [WorkdayBot] Page closed during navigation to reset link: ${navErr?.message}`);
        return { success: false, reason: 'browser_closed' };
      }
      console.warn(`   ⚠️ [WorkdayBot] First goto attempt hit ${navErr?.message}, retrying...`);
      await navTargetPage.goto(cleanLink, { waitUntil: 'load', timeout: 45000 }).catch(() => {});
    }

    if (typeof navTargetPage.isClosed === 'function' && navTargetPage.isClosed()) {
      return { success: false, reason: 'browser_closed' };
    }
    await navTargetPage.waitForTimeout(2000);
    try { await navTargetPage.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
    page = navTargetPage;

    botLog(`   🔑 [WorkdayBot] Completing password reset form in current browser...`);
    const resetCompleted = await completeWorkdayPasswordResetForm(page, cleanEmail, effectivePassword);
    PASSWORD_RESET_TRACKER.delete(trackerKey);

    let onWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;

    // If landed on Sign In form post-reset or wizard not yet confirmed, log in with the new password
    if (!onWizard) {
      const hasPwd = (typeof page.$ === 'function')
        ? await page.$('input[data-automation-id="password"]:visible, input[type="password"]:visible, button[data-automation-id="signInSubmitButton"]:visible').catch(() => null)
        : null;
      if (hasPwd) {
        botLog('   🔐 [WorkdayBot] Sign In form active post-reset — logging in with new credentials...');
        const { workdayLogin } = await import('./workday.mjs');
        await workdayLogin(page, cleanEmail, effectivePassword);
        await page.waitForTimeout(2000);
        try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
        onWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;
      }
    }

    // If on job landing page with Apply button, click Apply to enter application wizard
    if (typeof isWorkdayWizardVisible === 'function' && !await isWorkdayWizardVisible(page)) {
      const applyBtn = (typeof page.$ === 'function')
        ? await page.$([
            'button[data-automation-id="jobPostingApplyButton"]:visible',
            'a[data-automation-id="jobPostingApplyButton"]:visible',
            'button:has-text("Apply"):visible',
            'a:has-text("Apply"):visible',
            'button[data-automation-id="adventureButton"]:visible',
            'a[data-automation-id="adventureButton"]:visible',
          ].join(', ')).catch(() => null)
        : null;
      if (applyBtn && !await isInNavOrHeader(applyBtn).catch(() => false)) {
        botLog('   🚀 [WorkdayBot] Clicking Apply button post-reset to enter application wizard...');
        await applyBtn.click({ force: true }).catch(() => applyBtn.evaluate(el => el.click()));
        await page.waitForTimeout(2000).catch(() => {});
        try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
      }
    }

    const finalWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;
    botLog(`   ✅ [WorkdayBot] Password reset processed and current browser running! (Wizard active: ${finalWizard})`);
    return {
      success: resetCompleted || finalWizard,
      resumed: true,
      onWizard: finalWizard,
      passwordReset: resetCompleted,
      url: cleanLink,
      type: 'reset',
    };
  }

  // If reset link was not retrieved during polling timeout:
  botLog(`   ⏳ [WorkdayBot] Forgot Password reset link has not arrived yet in Zoho Mail within ${Math.round(hitTimeoutMs / 1000)}s.`);

  // STRICT GUARD: DO NOT MARK AS FAILED! Keep status = 'ready_for_review' and record reset tracking tag!
  const resetPendingMsg = `[Attempt 1/3] Halted at "Authentication": [password_reset_requested:${requestTime}] Password reset requested on Workday — awaiting Zoho Mail delivery (valid for 2 hours) [diagnostic_screenshot: ${resetProofShotUrl || 'none'}]`;

  try {
    const { request } = await import('./supabaseClient.mjs');
    const now = new Date().toISOString();
    const patchBody = {
      status: 'ready_for_review',
      error_message: resetPendingMsg,
      worker_id: null,
      worker_leased_at: null,
      updated_at: now,
    };
    if (resetProofShotUrl) {
      patchBody.application_submitted_screenshot_url = resetProofShotUrl;
    }
    if (distributionId) {
      await request('job_distributions', {
        method: 'PATCH',
        query: `?id=eq.${encodeURIComponent(distributionId)}`,
        body: patchBody,
      }).catch(() => {});
    } else if (cleanAwlId && jobUrl) {
      await request('job_distributions', {
        method: 'PATCH',
        query: `?applywizz_id=eq.${encodeURIComponent(cleanAwlId)}&job_url=eq.${encodeURIComponent(jobUrl)}`,
        body: patchBody,
      }).catch(() => {});
    }
  } catch (dbErr) {
    console.warn(`   ⚠️ [WorkdayBot] Note on recording password reset pending state: ${dbErr.message}`);
  }

  return {
    success: false,
    reason: 'password_reset_pending',
    status: 'ready_for_review',
    passwordResetPending: true,
    screenshotUrl: resetProofShotUrl,
    requestedAt: requestTime,
  };
}

/**
 * Checks Zoho Mail for an already-requested password reset link and completes the password reset.
 * Used when an application previously requested password reset and is re-attempted 2-10 minutes later.
 */
export async function checkAndResumeDelayedPasswordReset(page, {
  email,
  password,
  company = '',
  jobUrl = '',
  requestedAt = null,
  applywizzId = '',
  distributionId = '',
  taskId = '',
} = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanAwlId = String(applywizzId || '').replace(/[^a-zA-Z0-9_-]/g, '').trim().toUpperCase();
  const effectiveCompany = company || (jobUrl ? extractWorkdayCompanyName(jobUrl) : '');
  const tenant = extractWorkdayTenant(jobUrl);
  const trackerKey = `${cleanAwlId || cleanEmail}:${tenant || effectiveCompany}`;

  const triggerTime = requestedAt || PASSWORD_RESET_TRACKER.get(trackerKey)?.requestedAt || (Date.now() - 3600000);

  console.log(`   🔍 [WorkdayBot] Checking Zoho Mail for delayed password reset email for ${cleanEmail} (requested at: ${new Date(triggerTime).toLocaleTimeString()})...`);

  const pollRes = await pollZohoWorkdayAuth({
    email: cleanEmail,
    company: effectiveCompany,
    jobUrl,
    triggerTime: triggerTime - 15000,
    timeoutMs: 15000,
    pollIntervalMs: 3000,
    isReset: true,
  }).catch(() => null);

  if (pollRes?.found && pollRes?.verificationLink) {
    const cleanLink = sanitizeWorkdayUrl(pollRes.verificationLink) || pollRes.verificationLink;
    console.log(`   🎉 [WorkdayBot] Found authentic password reset link from Zoho Mail: ${cleanLink}`);
    console.log(`   🌐 [WorkdayBot] Navigating directly to reset password URL in active browser...`);

    if (page && typeof page.goto === 'function') {
      await page.goto(cleanLink, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(2000);
      try { await page.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}

      const resetSuccess = await completeWorkdayPasswordResetForm(page, cleanEmail, password);
      PASSWORD_RESET_TRACKER.delete(trackerKey);

      const onWizard = typeof isWorkdayWizardVisible === 'function' ? await isWorkdayWizardVisible(page) : false;
      return {
        success: resetSuccess || onWizard,
        resumed: true,
        onWizard,
        verificationLink: cleanLink,
      };
    }
  }

  return { success: false, reason: 'reset_link_not_yet_arrived' };
}
