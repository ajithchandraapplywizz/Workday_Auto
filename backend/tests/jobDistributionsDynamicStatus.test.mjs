import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeDynamicDistributionState } from '../lib/supabaseClient.mjs';

test('Dynamic status: marks ready_for_review and is_fully_answered=true when all genuine questions are answered (even if noise labels exist)', () => {
  const state = computeDynamicDistributionState({
    resolvedAnswers: [
      { question: 'First Name', answer: 'Jane', answer_is_question_true: true },
      { question: 'Are you authorized?', answer: 'Yes', answer_is_question_true: true },
    ],
    unansweredQuestions: [
      { question: 'Multiselect Input Container' },
      { question: 'Settings Selector Button' },
      { question: '2bb99d69-65aa-421a-aa83-35ac5d0fac20' },
      { question: 'current value is 8/2026' },
      { question: 'LinkedIn, press delete to clear value.' },
    ],
    questionCount: 10,
    callerStatus: 'needs_answers',
  });

  assert.equal(state.status, 'ready_for_review');
  assert.equal(state.is_fully_answered, true);
  assert.equal(state.unanswered_count, 0);
  assert.deepEqual(state.unanswered_questions, []);
});

test('Dynamic status: marks needs_answers and is_fully_answered=false when genuine required questions remain unanswered (even if caller passed ready_for_review)', () => {
  const state = computeDynamicDistributionState({
    resolvedAnswers: [
      { question: 'First Name', answer: 'Jane', answer_is_question_true: true },
    ],
    unansweredQuestions: [
      { question: 'Do you have a valid FL RN license?', field_type: 'dropdown' },
      { question: 'Settings Selector Button' },
    ],
    questionCount: 5,
    callerStatus: 'ready_for_review',
  });

  assert.equal(state.status, 'needs_answers');
  assert.equal(state.is_fully_answered, false);
  assert.equal(state.unanswered_count, 1);
  assert.equal(state.unanswered_questions.length, 1);
  assert.equal(state.unanswered_questions[0].question, 'Do you have a valid FL RN license?');
});

test('Dynamic status: preserves terminal submitted status regardless of unanswered list', () => {
  const state = computeDynamicDistributionState({
    resolvedAnswers: [],
    unansweredQuestions: [{ question: 'Some Question' }],
    questionCount: 5,
    callerStatus: 'submitted',
  });

  assert.equal(state.status, 'submitted');
  assert.equal(state.is_fully_answered, true);
  assert.equal(state.unanswered_count, 0);
  assert.deepEqual(state.unanswered_questions, []);
});
