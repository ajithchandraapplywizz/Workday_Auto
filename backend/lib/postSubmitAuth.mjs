import {
  workdayLogin,
  workdayCreateAccount,
  isWorkdaySignInPage,
  authenticateWorkdayForm,
} from './workday.mjs';
import {
  isWorkdayVerificationPage,
  resolveWorkdayVerification,
  executeWorkdayForgotPassword,
} from './workdayVerification.mjs';
import { extractWorkdayCompanyName } from './discovery.mjs';

const DEFAULT_WORKDAY_PASSWORD = process.env.WORKDAY_PASSWORD || 'Applywizz@2026789';

/**
 * Detect whether the post-submit "Congratulations!" screen also presents
 * an inline/modal Candidate Home Create Account or Sign In form.
 *
 * @param {import('playwright').Page} page
 * @returns {Promise<{
 *   hasAuthPrompt: boolean,
 *   mode: 'create_account' | 'signin' | 'none',
 *   hasVerifyPassword: boolean,
 *   hasPasswordInput: boolean,
 *   hasCreateButton: boolean,
 *   hasSignInButton: boolean,
 *   hasCandidateHomeText: boolean,
 * }>}
 */
export async function detectPostSubmitAuthPrompt(page) {
  if (!page || typeof page.evaluate !== 'function') {
    return {
      hasAuthPrompt: false,
      mode: 'none',
      hasVerifyPassword: false,
      hasPasswordInput: false,
      hasCreateButton: false,
      hasSignInButton: false,
      hasCandidateHomeText: false,
    };
  }

  const state = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      return !rect || (rect.width > 0 && rect.height > 0);
    };

    const isInNavOrHeader = (el) => !!el?.closest?.('header, nav, [role="banner"]');

    const passwordInputs = Array.from(
      document.querySelectorAll('input[type="password"], input[data-automation-id="password"], input[name="password"]')
    ).filter(isVisible);

    const verifyPasswordInputs = Array.from(
      document.querySelectorAll(
        'input[data-automation-id="verifyPassword"], input[data-automation-id="confirmPassword"], ' +
        'input[name="verifyPassword"], input[name="confirmPassword"], ' +
        'input[placeholder*="verify" i], input[placeholder*="confirm" i]'
      )
    ).filter(isVisible);

    const createButtons = Array.from(
      document.querySelectorAll('button[data-automation-id="createAccountSubmitButton"], [data-automation-id="createAccountSubmitButton"], button')
    ).filter((el) => {
      if (!isVisible(el) || isInNavOrHeader(el)) return false;
      const autoId = (el.getAttribute('data-automation-id') || '').toLowerCase();
      const text = (el.textContent || '').trim().toLowerCase();
      return autoId === 'createaccountsubmitbutton' || text === 'create account';
    });

    const signInButtons = Array.from(
      document.querySelectorAll('button[data-automation-id="signInSubmitButton"], [data-automation-id="signInLink"], button, a')
    ).filter((el) => {
      if (!isVisible(el) || isInNavOrHeader(el)) return false;
      const autoId = (el.getAttribute('data-automation-id') || '').toLowerCase();
      const text = (el.textContent || '').trim().toLowerCase();
      return autoId === 'signinsubmitbutton' || autoId === 'signinlink' || text === 'sign in';
    });

    const bodyText = (document.body?.innerText || '').toLowerCase();
    const hasCandidateHomeText =
      bodyText.includes('candidate home') ||
      bodyText.includes('verify new password') ||
      bodyText.includes('password requirements');

    return {
      hasVerifyPassword: verifyPasswordInputs.length > 0 || passwordInputs.length >= 2,
      hasPasswordInput: passwordInputs.length > 0,
      hasCreateButton: createButtons.length > 0,
      hasSignInButton: signInButtons.length > 0,
      hasCandidateHomeText,
    };
  }).catch(() => ({
    hasVerifyPassword: false,
    hasPasswordInput: false,
    hasCreateButton: false,
    hasSignInButton: false,
    hasCandidateHomeText: false,
  }));

  const hasAuthPrompt = Boolean(
    state.hasVerifyPassword ||
    state.hasPasswordInput
  );

  let mode = 'none';
  if (hasAuthPrompt) {
    mode = (state.hasVerifyPassword || state.hasCreateButton) ? 'create_account' : 'signin';
  }

  return {
    hasAuthPrompt,
    mode,
    ...state,
  };
}

/**
 * Check if post-submit authentication has completed (modal dismissed or Candidate Home reached).
 *
 * @param {import('playwright').Page} page
 * @returns {Promise<boolean>}
 */
export async function isPostSubmitAuthComplete(page) {
  if (!page) return false;
  const url = String(typeof page.url === 'function' ? page.url() : '');
  if (/\/userHome\b|\/candidateHome\b/i.test(url)) {
    return true;
  }

  const prompt = await detectPostSubmitAuthPrompt(page).catch(() => ({ hasAuthPrompt: false }));
  if (prompt.hasAuthPrompt) {
    return false;
  }

  const onHomeOrMyApps = await page.evaluate(() => {
    const text = (document.body?.innerText || '').toLowerCase();
    return (
      text.includes('my applications') ||
      text.includes('candidate home') ||
      text.includes('welcome,') ||
      !!document.querySelector('[data-automation-id="candidateHome"], [data-automation-id="myApplications"]')
    );
  }).catch(() => false);

  return onHomeOrMyApps;
}

/**
 * Complete post-submit Candidate Home Create Account / Sign In / Verification / Forgot Password
 * when Workday displays an auth form on the "Congratulations!" submission screen.
 *
 * Never throws; returns a structured status object so the already-confirmed
 * `'submitted'` application state is always preserved.
 *
 * @param {import('playwright').Page} page
 * @param {{ email?: string, password?: string, profile?: object, deps?: object }} opts
 */
export async function handlePostSubmitCandidateHomeAuth(page, opts = {}) {
  const { email = '', password = '', profile = null, deps = {} } = opts;

  const fn = {
    detectPrompt: deps.detectPrompt || detectPostSubmitAuthPrompt,
    isAuthComplete: deps.isAuthComplete || isPostSubmitAuthComplete,
    createAccount: deps.createAccount || workdayCreateAccount,
    login: deps.login || workdayLogin,
    isSignInPage: deps.isSignInPage || isWorkdaySignInPage,
    isVerificationPage: deps.isVerificationPage || isWorkdayVerificationPage,
    resolveVerification: deps.resolveVerification || resolveWorkdayVerification,
    forgotPassword: deps.forgotPassword || executeWorkdayForgotPassword,
    extractCompany: deps.extractCompany || extractWorkdayCompanyName,
  };

  const detection = await fn.detectPrompt(page).catch(() => ({ hasAuthPrompt: false, mode: 'none' }));
  if (!detection?.hasAuthPrompt) {
    return { attempted: false, authenticated: false, reason: 'no_post_submit_auth_prompt' };
  }

  const effectiveEmail = (email || profile?.personal?.email || profile?.personal?.company_email || profile?.email || '').trim();
  const effectivePassword = password || profile?._workdayPassword || DEFAULT_WORKDAY_PASSWORD;
  if (!effectiveEmail) {
    return { attempted: false, authenticated: false, reason: 'missing_email' };
  }

  // In production (when test deps are not injected), reuse the exact pre-login auth flow
  // (signin -> create account -> Zoho email verification -> forgot password).
  const hasInjectedAuthDeps = Boolean(
    deps.createAccount || deps.login || deps.resolveVerification || deps.forgotPassword || deps.isAuthComplete
  );
  if (!hasInjectedAuthDeps) {
    const authMode = detection.mode === 'create_account' ? 'signup' : 'signin';
    const authRes = await authenticateWorkdayForm(page, {
      email: effectiveEmail,
      password: effectivePassword,
      mode: authMode,
      profile,
    }).catch((err) => ({ status: 'error', reason: err?.message || 'post_submit_auth_error' }));

    if (authRes?.isZohoNotConnected || authRes?.reason === 'zoho mail not connected' || authRes?.reason === 'mailbox_not_connected') {
      return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
    }
    if (authRes?.passwordResetPending || authRes?.reason === 'password_reset_pending') {
      return { attempted: true, authenticated: false, reason: 'password_reset_pending' };
    }
    if (authRes === true || authRes === 'already_applied' || await fn.isAuthComplete(page).catch(() => false)) {
      return { attempted: true, authenticated: true, method: `shared_prelogin_${authMode}` };
    }
    return { attempted: true, authenticated: false, reason: 'post_submit_auth_incomplete' };
  }

  const pageUrl = typeof page.url === 'function' ? page.url() : '';
  const company = profile?._company || fn.extractCompany(pageUrl) || '';
  const applywizzId = profile?._applyWizzId || profile?.applywizz_id || '';
  const distributionId = profile?._distributionId || '';

  const runVerification = async () => {
    const verified = await fn.resolveVerification(page, {
      email: effectiveEmail,
      password: effectivePassword,
      company,
      startTime: page._lastRegistrationTime || (Date.now() - 60000),
      timeoutMs: 50000,
      applywizzId,
      jobUrl: pageUrl,
      distributionId,
    }).catch(() => null);

    if (verified?.isZohoNotConnected || verified?.reason === 'mailbox_not_connected' || verified?.reason === 'zoho mail not connected') {
      return { status: 'zoho_not_connected' };
    }
    if (verified?.success || verified?.onWizard || verified?.type === 'direct_wizard') {
      return { status: 'verified' };
    }
    return { status: 'not_verified' };
  };

  const runForgotPasswordAndLogin = async () => {
    const forgotResult = await fn.forgotPassword(page, {
      email: effectiveEmail,
      password: effectivePassword,
      company,
      timeoutMs: 55000,
      applywizzId,
      jobUrl: pageUrl,
      distributionId,
    }).catch(() => null);

    if (forgotResult?.isZohoNotConnected || forgotResult?.reason === 'mailbox_not_connected' || forgotResult?.reason === 'zoho mail not connected') {
      return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
    }
    if (forgotResult?.passwordResetPending || forgotResult?.status === 'ready_for_review' || forgotResult?.reason === 'password_reset_pending') {
      return { attempted: true, authenticated: false, reason: 'password_reset_pending' };
    }
    if (forgotResult?.success) {
      if (await fn.isAuthComplete(page)) {
        return { attempted: true, authenticated: true, method: 'post_submit_forgot_password' };
      }
      const postResetLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
      if (postResetLogin === true || await fn.isAuthComplete(page)) {
        return { attempted: true, authenticated: true, method: 'post_submit_forgot_password_login' };
      }
    }
    return { attempted: true, authenticated: false, reason: 'forgot_password_incomplete' };
  };

  try {
    if (detection.mode === 'create_account') {
      page._accountAlreadyExists = false;
      const created = await fn.createAccount(page, effectiveEmail, effectivePassword);

      if (await fn.isAuthComplete(page)) {
        return { attempted: true, authenticated: true, method: 'post_submit_create_account' };
      }

      if (page._accountAlreadyExists) {
        const loginOk = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
        if (loginOk === true || await fn.isAuthComplete(page)) {
          return { attempted: true, authenticated: true, method: 'post_submit_signin_after_exists' };
        }
        if (await fn.isVerificationPage(page).catch(() => false)) {
          const ver = await runVerification();
          if (ver.status === 'zoho_not_connected') {
            return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
          }
          if (ver.status === 'verified') {
            if (await fn.isAuthComplete(page)) {
              return { attempted: true, authenticated: true, method: 'post_submit_verification' };
            }
            const postVerLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
            if (postVerLogin === true || await fn.isAuthComplete(page)) {
              return { attempted: true, authenticated: true, method: 'post_submit_verification_login' };
            }
          }
        }
        return await runForgotPasswordAndLogin();
      }

      if (await fn.isVerificationPage(page).catch(() => false)) {
        const ver = await runVerification();
        if (ver.status === 'zoho_not_connected') {
          return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
        }
        if (ver.status === 'verified') {
          if (await fn.isAuthComplete(page)) {
            return { attempted: true, authenticated: true, method: 'post_submit_verification' };
          }
          const postVerLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
          if (postVerLogin === true || await fn.isAuthComplete(page)) {
            return { attempted: true, authenticated: true, method: 'post_submit_verification_login' };
          }
        }
        return await runForgotPasswordAndLogin();
      }

      if (created && await fn.isSignInPage(page).catch(() => false)) {
        const postCreateLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
        if (postCreateLogin === true || await fn.isAuthComplete(page)) {
          return { attempted: true, authenticated: true, method: 'post_submit_create_then_signin' };
        }
      }

      return { attempted: true, authenticated: await fn.isAuthComplete(page), reason: created ? 'post_create_unconfirmed' : 'create_account_failed' };
    }

    // Mode: signin
    const loginResult = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
    if (loginResult === true || await fn.isAuthComplete(page)) {
      return { attempted: true, authenticated: true, method: 'post_submit_signin' };
    }

    if (await fn.isVerificationPage(page).catch(() => false)) {
      const ver = await runVerification();
      if (ver.status === 'zoho_not_connected') {
        return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
      }
      if (ver.status === 'verified') {
        if (await fn.isAuthComplete(page)) {
          return { attempted: true, authenticated: true, method: 'post_submit_verification' };
        }
        const postVerLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
        if (postVerLogin === true || await fn.isAuthComplete(page)) {
          return { attempted: true, authenticated: true, method: 'post_submit_verification_login' };
        }
      }
      return await runForgotPasswordAndLogin();
    }

    // Fallback: Create Account -> if already exists, Forgot Password -> Sign In
    page._accountAlreadyExists = false;
    await fn.createAccount(page, effectiveEmail, effectivePassword).catch(() => null);
    if (await fn.isAuthComplete(page)) {
      return { attempted: true, authenticated: true, method: 'post_submit_create_account_fallback' };
    }
    if (page._accountAlreadyExists) {
      return await runForgotPasswordAndLogin();
    }
    if (await fn.isVerificationPage(page).catch(() => false)) {
      const ver = await runVerification();
      if (ver.status === 'zoho_not_connected') {
        return { attempted: true, authenticated: false, reason: 'zoho_not_connected' };
      }
      if (ver.status === 'verified') {
        const postVerLogin = await fn.login(page, effectiveEmail, effectivePassword).catch(() => false);
        if (postVerLogin === true || await fn.isAuthComplete(page)) {
          return { attempted: true, authenticated: true, method: 'post_submit_verification_login' };
        }
      }
    }

    return { attempted: true, authenticated: await fn.isAuthComplete(page), reason: 'post_submit_auth_incomplete' };
  } catch (err) {
    return { attempted: true, authenticated: false, reason: err?.message || 'post_submit_auth_error' };
  }
}
