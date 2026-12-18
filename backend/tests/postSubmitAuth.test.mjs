import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPostSubmitAuthPrompt,
  isPostSubmitAuthComplete,
  handlePostSubmitCandidateHomeAuth,
} from '../lib/postSubmitAuth.mjs';

function makeMockPage({ url = 'https://porchgroup.wd1.myworkdayjobs.com/en-US/Porch/job/123/apply', evalResult = null } = {}) {
  return {
    url: () => url,
    evaluate: async () => evalResult,
  };
}

test('detectPostSubmitAuthPrompt detects Porch-style post-submit Create Account modal', async () => {
  const page = makeMockPage({
    evalResult: {
      hasVerifyPassword: true,
      hasPasswordInput: true,
      hasCreateButton: true,
      hasSignInButton: false,
      hasCandidateHomeText: true,
    },
  });

  const result = await detectPostSubmitAuthPrompt(page);
  assert.equal(result.hasAuthPrompt, true);
  assert.equal(result.mode, 'create_account');
  assert.equal(result.hasVerifyPassword, true);
});

test('detectPostSubmitAuthPrompt returns none when Congratulations screen has no auth form', async () => {
  const page = makeMockPage({
    evalResult: {
      hasVerifyPassword: false,
      hasPasswordInput: false,
      hasCreateButton: false,
      hasSignInButton: false,
      hasCandidateHomeText: false,
    },
  });

  const result = await detectPostSubmitAuthPrompt(page);
  assert.equal(result.hasAuthPrompt, false);
  assert.equal(result.mode, 'none');
});

test('detectPostSubmitAuthPrompt detects post-submit Sign In modal', async () => {
  const page = makeMockPage({
    evalResult: {
      hasVerifyPassword: false,
      hasPasswordInput: true,
      hasCreateButton: false,
      hasSignInButton: true,
      hasCandidateHomeText: true,
    },
  });

  const result = await detectPostSubmitAuthPrompt(page);
  assert.equal(result.hasAuthPrompt, true);
  assert.equal(result.mode, 'signin');
});

test('isPostSubmitAuthComplete returns true on /userHome URL', async () => {
  const page = makeMockPage({
    url: 'https://porchgroup.wd1.myworkdayjobs.com/en-US/Porch/userHome',
  });
  const done = await isPostSubmitAuthComplete(page);
  assert.equal(done, true);
});

test('handlePostSubmitCandidateHomeAuth skips cleanly when no auth prompt is present', async () => {
  const page = makeMockPage();
  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'candidate@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: false, mode: 'none' }),
    },
  });

  assert.equal(res.attempted, false);
  assert.equal(res.authenticated, false);
  assert.equal(res.reason, 'no_post_submit_auth_prompt');
});

test('handlePostSubmitCandidateHomeAuth completes Create Account directly on post-submit modal', async () => {
  const page = makeMockPage();
  let authDone = false;
  let createCalled = false;

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    profile: { _applyWizzId: 'AWL-26832', _company: 'Porch Group' },
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'create_account' }),
      createAccount: async () => {
        createCalled = true;
        authDone = true;
        return 'Password@123';
      },
      isAuthComplete: async () => authDone,
    },
  });

  assert.equal(createCalled, true);
  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, true);
  assert.equal(res.method, 'post_submit_create_account');
});

test('handlePostSubmitCandidateHomeAuth switches to Sign In when Create Account reports existing account', async () => {
  const page = makeMockPage();
  let authDone = false;
  let loginCalled = false;

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'create_account' }),
      createAccount: async (p) => {
        p._accountAlreadyExists = true;
        return 'Password@123';
      },
      login: async () => {
        loginCalled = true;
        authDone = true;
        return true;
      },
      isAuthComplete: async () => authDone,
    },
  });

  assert.equal(loginCalled, true);
  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, true);
  assert.equal(res.method, 'post_submit_signin_after_exists');
});

test('handlePostSubmitCandidateHomeAuth falls back to Forgot Password + Sign In when existing account login fails', async () => {
  const page = makeMockPage();
  let authDone = false;
  let forgotCalled = false;
  let loginAttempts = 0;

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'create_account' }),
      createAccount: async (p) => {
        p._accountAlreadyExists = true;
        return 'Password@123';
      },
      clickSignIn: async () => {},
      login: async () => {
        loginAttempts++;
        if (loginAttempts >= 2) {
          authDone = true;
          return true;
        }
        return false;
      },
      isVerificationPage: async () => false,
      forgotPassword: async () => {
        forgotCalled = true;
        return { success: true };
      },
      isAuthComplete: async () => authDone,
    },
  });

  assert.equal(forgotCalled, true);
  assert.equal(loginAttempts, 2);
  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, true);
  assert.equal(res.method, 'post_submit_forgot_password_login');
});

test('handlePostSubmitCandidateHomeAuth handles email verification after Create Account', async () => {
  const page = makeMockPage();
  let authDone = false;
  let verifyCalled = false;

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'create_account' }),
      createAccount: async () => 'Password@123',
      isAuthComplete: async () => authDone,
      isVerificationPage: async () => true,
      resolveVerification: async () => {
        verifyCalled = true;
        authDone = true;
        return { success: true };
      },
    },
  });

  assert.equal(verifyCalled, true);
  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, true);
  assert.equal(res.method, 'post_submit_verification');
});

test('handlePostSubmitCandidateHomeAuth reports zoho_not_connected without throwing', async () => {
  const page = makeMockPage();

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'create_account' }),
      createAccount: async () => 'Password@123',
      isAuthComplete: async () => false,
      isVerificationPage: async () => true,
      resolveVerification: async () => ({ isZohoNotConnected: true, reason: 'zoho mail not connected' }),
    },
  });

  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, false);
  assert.equal(res.reason, 'zoho_not_connected');
});

test('handlePostSubmitCandidateHomeAuth completes direct Sign In mode', async () => {
  const page = makeMockPage();
  let authDone = false;

  const res = await handlePostSubmitCandidateHomeAuth(page, {
    email: 'hemanth.malladhi@applywizard.ai',
    password: 'Password@123',
    deps: {
      detectPrompt: async () => ({ hasAuthPrompt: true, mode: 'signin' }),
      login: async () => {
        authDone = true;
        return true;
      },
      isAuthComplete: async () => authDone,
    },
  });

  assert.equal(res.attempted, true);
  assert.equal(res.authenticated, true);
  assert.equal(res.method, 'post_submit_signin');
});
