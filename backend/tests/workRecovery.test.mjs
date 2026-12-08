import test from 'node:test';
import assert from 'node:assert/strict';

function parseAttemptRecovery(currentAttempt, prevErrMsg = '') {
  let recoverySections = [];
  if (currentAttempt >= 2) {
    const recMatch = String(prevErrMsg).match(/\[recovery_sections:\s*([^\]]+)\]/i);
    if (recMatch && recMatch[1]) {
      recoverySections = recMatch[1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (/enter your work experience|work\s*experience/i.test(String(prevErrMsg))) {
      recoverySections = ['work'];
    }
  }
  return {
    recoverySections,
    workRecoveryCompanyRoleOnly: currentAttempt >= 2 && recoverySections.includes('work'),
  };
}

test('Attempt 1 never activates _workRecoveryCompanyRoleOnly even if error text mentions work experience', () => {
  const res = parseAttemptRecovery(1, 'Enter your work experience. [recovery_sections: work]');
  assert.deepEqual(res.recoverySections, []);
  assert.equal(res.workRecoveryCompanyRoleOnly, false);
});

test('Attempt 2 parses [recovery_sections: work] from Attempt 1 error_message and enables company+role-only recovery', () => {
  const res = parseAttemptRecovery(
    2,
    '[Attempt 1/3] Halted at "Review & Submit": Enter your work experience. [recovery_sections: work] [diagnostic_screenshot: https://storage/fail.png]'
  );
  assert.deepEqual(res.recoverySections, ['work']);
  assert.equal(res.workRecoveryCompanyRoleOnly, true);
});
