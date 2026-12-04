import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clickGatewayCreateAccount,
  handleAdaptiveGateway,
  humanAuthClick,
  humanAuthType,
} from '../lib/discovery.mjs';
import {
  workdayLogin,
  workdayCreateAccount,
} from '../lib/workday.mjs';

function makeMockElement({
  visible = true,
  autoId = '',
  type = '',
  box = { x: 100, y: 200, width: 120, height: 36 },
  onClick = null,
} = {}) {
  let value = '';
  return {
    pressCalls: [],
    clickCalls: 0,
    async isVisible() { return visible; },
    async getAttribute(name) {
      if (name === 'data-automation-id') return autoId;
      if (name === 'type') return type;
      return '';
    },
    async scrollIntoViewIfNeeded() {},
    async boundingBox() { return box; },
    async evaluate(fn) {
      if (typeof fn === 'function') {
        const str = fn.toString();
        if (str.includes('.click()') && onClick) onClick('dom');
      }
      return false;
    },
    async click() {
      this.clickCalls++;
      if (onClick) onClick('click');
    },
    async focus() {},
    async inputValue() { return value; },
    async fill(v) { value = v; },
    async pressSequentially(v, opts) {
      this.pressCalls.push({ v, delay: opts?.delay });
      value = v;
    },
  };
}

test('clickGatewayCreateAccount skips non-opening candidate and returns true only when verifyPassword appears', async () => {
  let verifyVisible = false;
  const deadBtn = makeMockElement({ autoId: 'otherBtn', onClick: () => {} });
  const realLink = makeMockElement({
    autoId: 'createAccountLink',
    onClick: () => { verifyVisible = true; },
  });

  const mouseEvents = [];
  const page = {
    mouse: {
      async move(x, y, opts) { mouseEvents.push(['move', x, y, opts]); },
      async down() { mouseEvents.push(['down']); verifyVisible = true; },
      async up() { mouseEvents.push(['up']); },
    },
    async waitForTimeout() {},
    async evaluate() { return false; },
    async $(sel) {
      if (sel.includes('verifyPassword') && verifyVisible) return makeMockElement();
      return null;
    },
    async $$(sel) {
      if (sel.includes('[role="dialog"] [data-automation-id="createAccountLink"]')) return [];
      if (sel.includes('[data-automation-id="createAccountLink"]')) return [deadBtn, realLink];
      return [];
    },
    async waitForSelector(sel) {
      if (sel.includes('verifyPassword') && verifyVisible) return makeMockElement();
      throw new Error('timeout');
    },
  };

  const ok = await clickGatewayCreateAccount(page);
  assert.equal(ok, true);
  assert.ok(mouseEvents.some((e) => e[0] === 'move' && e[3]?.steps >= 8));
  assert.ok(mouseEvents.some((e) => e[0] === 'down'));
  assert.ok(mouseEvents.some((e) => e[0] === 'up'));
});

test('clickGatewayCreateAccount returns false when no candidate opens Create Account', async () => {
  const deadBtn = makeMockElement({ autoId: 'createAccountLink' });
  const page = {
    async waitForTimeout() {},
    async evaluate() { return false; },
    async $() { return null; },
    async $$(sel) {
      if (sel.includes('[data-automation-id="createAccountLink"]') && !sel.includes('[role="dialog"]')) {
        return [deadBtn];
      }
      return [];
    },
    async waitForSelector() { throw new Error('timeout'); },
  };

  const ok = await clickGatewayCreateAccount(page);
  assert.equal(ok, false);
});

test('humanAuthType uses pressSequentially with human-like delay', async () => {
  const inp = makeMockElement({ box: null });
  const page = {
    async waitForTimeout() {},
    keyboard: { async press() {}, async type() {} },
  };

  await humanAuthType(page, inp, 'lakshmi@applywizard.ai');
  assert.equal(inp.pressCalls.length, 1);
  assert.equal(inp.pressCalls[0].v, 'lakshmi@applywizard.ai');
  assert.ok(inp.pressCalls[0].delay >= 70 && inp.pressCalls[0].delay <= 130);
});

test('workdayLogin does not press Enter a second time after wrong-password-or-locked is detected', async () => {
  const emailInp = makeMockElement({ autoId: 'email', box: null });
  const pwdInp = makeMockElement({ autoId: 'password', box: null });
  const signInBtn = makeMockElement({ autoId: 'signInSubmitButton', type: 'submit', box: null });
  signInBtn.textContent = async () => 'Sign In';

  const keyPresses = [];
  const page = {
    url: () => 'https://example.wd5.myworkdayjobs.com/en-US/jobs/login',
    keyboard: {
      async press(k) { keyPresses.push(k); },
    },
    async waitForTimeout() {},
    async waitForLoadState() {},
    async waitForSelector() {},
    async evaluate(fn) {
      const s = fn.toString();
      if (s.includes('account might be locked')) return 'wrong-password-or-locked';
      return false;
    },
    async $(sel) {
      if (sel.includes('password')) return pwdInp;
      if (sel.includes('email')) return emailInp;
      return null;
    },
    async $$(sel) {
      if (sel.includes('signInSubmitButton')) return [signInBtn];
      if (sel.includes('email')) return [emailInp];
      if (sel.includes('password')) return [pwdInp];
      return [];
    },
  };

  const res = await workdayLogin(page, 'lakshmi.chinthalapudi@applywizard.ai', 'Secret123!');
  assert.equal(res, 'wrong-password-or-locked');
  assert.equal(keyPresses.filter((k) => k === 'Enter').length, 0);
});

test('workdayCreateAccount does not set _accountAlreadyExists when Create Account form never opened', async () => {
  const page = {
    async waitForTimeout() {},
    async evaluate(fn) {
      const s = fn.toString();
      if (s.includes('account might be locked')) return 'wrong-password-or-locked';
      return false;
    },
    async $() { return null; },
    async $$() { return []; },
    async waitForSelector() { throw new Error('timeout'); },
  };

  const res = await workdayCreateAccount(page, 'lakshmi.chinthalapudi@applywizard.ai', 'Secret123!');
  assert.equal(res, null);
  assert.notEqual(page._accountAlreadyExists, true);
});

test('handleAdaptiveGateway never clicks header utilityButtonSignIn on /apply or /login URLs', async () => {
  let utilityClicked = false;
  const utilityBtn = makeMockElement({
    autoId: 'utilityButtonSignIn',
    box: null,
    onClick: () => { utilityClicked = true; },
  });
  const page = {
    url: () => 'https://example.wd5.myworkdayjobs.com/en-US/jobs/job/Engineer/apply/autofillWithResume',
    async waitForTimeout() {},
    async waitForSelector() { throw new Error('timeout'); },
    async evaluate() {
      return {
        hasActiveModal: false,
        hasEmailInput: false,
        hasPasswordInput: false,
        hasVerifyPassword: false,
        hasSignInWithEmailBtn: false,
        hasResetPasswordBtn: false,
        hasCreateAccountBtn: false,
        hasSignInUnderCreateAccount: false,
      };
    },
    async $(sel) {
      if (sel.includes('utilityButtonSignIn')) return utilityBtn;
      return null;
    },
    async $$() { return []; },
  };

  await handleAdaptiveGateway(page, 'signin');
  assert.equal(utilityClicked, false);
});

