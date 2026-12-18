import test from 'node:test';
import assert from 'node:assert/strict';
import { isForbiddenSocialSsoElement, clickGatewaySignIn } from '../lib/discovery.mjs';

function makeMockEl({ text = '', ariaLabel = '', autoId = '', id = '', name = '', visible = true, inNav = false, onClick = null } = {}) {
  return {
    isVisible: async () => visible,
    getAttribute: async (attr) => {
      if (attr === 'aria-label') return ariaLabel;
      if (attr === 'data-automation-id') return autoId;
      if (attr === 'id') return id;
      if (attr === 'name') return name;
      if (attr === 'type') return 'button';
      return null;
    },
    click: async () => { if (onClick) onClick(); },
    evaluate: async (fn) => {
      const node = {
        textContent: text,
        getAttribute: (attr) => {
          if (attr === 'aria-label') return ariaLabel;
          if (attr === 'data-automation-id') return autoId;
          if (attr === 'id') return id;
          if (attr === 'name') return name;
          return '';
        },
        closest: () => (inNav ? {} : null),
      };
      return fn(node);
    },
  };
}

test('isForbiddenSocialSsoElement blocks LinkedIn, Google, Apple, Microsoft SSO buttons', async () => {
  const blockedLabels = [
    'Sign in with LinkedIn',
    'Sign up with LinkedIn',
    'Apply with LinkedIn',
    'Sign in with Google',
    'Sign up with Google',
    'Continue with Apple',
    'Sign in with Microsoft',
  ];

  for (const label of blockedLabels) {
    const el = makeMockEl({ text: label });
    assert.equal(await isForbiddenSocialSsoElement(el), true, `Expected "${label}" to be blocked`);
  }
});

test('isForbiddenSocialSsoElement allows Sign in/up with email or mail and standard Sign In / Create Account', async () => {
  const allowedLabels = [
    'Sign in with email',
    'Sign up with email',
    'Sign in with mail',
    'Sign up with mail',
    'Continue with email',
    'Sign In',
    'Create Account',
  ];

  for (const label of allowedLabels) {
    const el = makeMockEl({ text: label });
    assert.equal(await isForbiddenSocialSsoElement(el), false, `Expected "${label}" to be allowed`);
  }
});

test('clickGatewaySignIn clicks Sign in with email and never clicks LinkedIn or Google', async () => {
  const clicked = [];
  const linkedinBtn = makeMockEl({ text: 'Sign in with LinkedIn', onClick: () => clicked.push('LinkedIn') });
  const googleBtn = makeMockEl({ text: 'Sign in with Google', onClick: () => clicked.push('Google') });
  const emailBtn = makeMockEl({ text: 'Sign in with email', autoId: 'SignInWithEmailButton', onClick: () => clicked.push('Email') });

  const mockPage = {
    $$: async (selector) => {
      if (selector.includes('SignInWithEmailButton')) {
        return [linkedinBtn, googleBtn, emailBtn];
      }
      return [linkedinBtn, googleBtn];
    },
    waitForTimeout: async () => {},
  };

  const result = await clickGatewaySignIn(mockPage);
  assert.equal(result, true);
  assert.deepEqual(clicked, ['Email']);
});
