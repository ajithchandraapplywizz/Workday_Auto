import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizePersonNameText,
  toTitleCase,
  splitGivenFamilyName,
  normalizePersonalNames,
} from '../lib/personName.mjs';

test('sanitizePersonNameText strips golden stars, emojis, icons, and symbols', () => {
  assert.equal(sanitizePersonNameText('⭐ John 🌟'), 'John');
  assert.equal(sanitizePersonNameText('★ Priya-Sharma ☆'), 'Priya-Sharma');
  assert.equal(sanitizePersonNameText('✨ O\'Connor 👑'), 'O\'Connor');
  assert.equal(sanitizePersonNameText('José ⭐ Vadla 🏆'), 'José Vadla');
  assert.equal(sanitizePersonNameText('⭐⭐⭐'), '');
});

test('toTitleCase strips stars and title-cases valid text', () => {
  assert.equal(toTitleCase('⭐ RAVI TEJA 🌟'), 'Ravi Teja');
  assert.equal(toTitleCase('★ anne-marie ✨'), 'Anne-Marie');
});

test('splitGivenFamilyName strips stars and falls back to email if name is only icons', () => {
  assert.deepEqual(
    splitGivenFamilyName('⭐ John Doe 🌟'),
    { first_name: 'John', last_name: 'Doe' },
  );
  assert.deepEqual(
    splitGivenFamilyName('⭐⭐⭐', { company_email: 'ravi.vadla@applywizard.ai' }),
    { first_name: 'Ravi', last_name: 'Vadla' },
  );
});

test('normalizePersonalNames produces clean first_name, last_name, full_name without icons', () => {
  const out = normalizePersonalNames({
    first_name: '⭐ Ajith',
    last_name: 'Kumar 🌟',
    company_email: 'ajith.kumar@applywizard.ai',
  });
  assert.equal(out.first_name, 'Ajith');
  assert.equal(out.last_name, 'Kumar');
  assert.equal(out.full_name, 'Ajith Kumar');
});
