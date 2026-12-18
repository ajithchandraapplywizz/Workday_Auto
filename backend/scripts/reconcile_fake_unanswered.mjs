#!/usr/bin/env node
/**
 * Re-evaluates existing `needs_answers` rows in `job_distributions` using the
 * fixed 5-tier + profile/EEO/universal resolver so fake `unanswered_questions`
 * (e.g. "How did you hear about us?", "Terms and Conditions", "Disability Status",
 * "Race and Ethnicity", or "awaiting_stage2_client_resolution") are resolved
 * and cleaned up, leaving ONLY genuinely unanswerable questions.
 */

import { loadLocalEnvOnce, isSupabaseConfigured, request } from '../lib/supabaseClient.mjs';
import { loadProfile } from '../lib/planner.mjs';
import { preResolveClientAnswersDetailed } from '../lib/jobFormCache.mjs';

loadLocalEnvOnce();

async function main() {
  if (!isSupabaseConfigured()) {
    console.error('❌ Supabase is not configured in environment.');
    process.exit(1);
  }

  const rows = await request('job_distributions', {
    query: '?status=eq.needs_answers&select=id,applywizz_id,job_url,company,role_title,scraped_questions,resolved_answers,unanswered_questions,is_fully_answered,status&limit=1000',
  }) || [];

  console.log(`🔍 Found ${rows.length} needs_answers row(s) to re-evaluate.`);
  if (rows.length === 0) return;

  let promotedCount = 0;
  let cleanedCount = 0;
  let unchangedCount = 0;
  const profileCache = new Map();

  for (const row of rows) {
    const awlId = String(row.applywizz_id || '').trim().toUpperCase();
    if (!awlId) continue;

    let profile = profileCache.get(awlId);
    if (!profile) {
      profile = await loadProfile(null, { applywizzId: awlId }).catch(() => null);
      if (profile) {
        profile._applyWizzId = awlId;
        profileCache.set(awlId, profile);
      }
    }
    if (!profile) {
      unchangedCount++;
      continue;
    }

    const existingResolved = Array.isArray(row.resolved_answers) ? [...row.resolved_answers] : [];
    const existingUnanswered = Array.isArray(row.unanswered_questions) ? row.unanswered_questions : [];
    const scrapedQuestions = Array.isArray(row.scraped_questions) ? row.scraped_questions : [];

    // Re-resolve either the unanswered questions or full scraped_questions if resolved_answers is empty
    const fieldsToResolve = existingResolved.length === 0 && scrapedQuestions.length > 0
      ? scrapedQuestions.map((q) => ({
          label: q.label || q.question,
          question: q.label || q.question,
          field_type: q.field_type || q.type || 'text',
          options: q.options || [],
          step: q.step || 'Application Questions',
          is_required: Boolean(q.is_required || q.required),
          required: Boolean(q.is_required || q.required),
        }))
      : existingUnanswered.map((u) => ({
          label: u.question || u.label,
          question: u.question || u.label,
          field_type: u.field_type || 'text',
          options: u.options || [],
          step: u.step || 'Application Questions',
          is_required: true,
          required: true,
        }));

    if (fieldsToResolve.length === 0 && existingResolved.length > 0) {
      // No unanswered questions remain and resolved_answers is present -> promote to ready_for_review
      await request('job_distributions', {
        method: 'PATCH',
        query: `?id=eq.${encodeURIComponent(row.id)}&status=eq.needs_answers`,
        body: {
          status: 'ready_for_review',
          is_fully_answered: true,
          unanswered_count: 0,
          unanswered_questions: [],
          updated_at: new Date().toISOString(),
        },
      });
      promotedCount++;
      continue;
    }

    if (fieldsToResolve.length === 0) {
      unchangedCount++;
      continue;
    }

    const res = await preResolveClientAnswersDetailed({
      jobUrl: row.job_url,
      schema: {
        fields_schema: fieldsToResolve,
        company: row.company,
        role_title: row.role_title,
      },
      profile,
      options: { blockUniversalYaml: true, stage: 'stage2' },
    }).catch(() => null);

    if (!res) {
      unchangedCount++;
      continue;
    }

    const mergedResolved = existingResolved.length === 0
      ? res.structuredAnswers.map((sa, idx) => ({
          question: sa.question,
          answer: sa.answer,
          source_type: sa.raw_source || sa.source || 'tier_1',
          field_type: sa.field_type || 'text',
          count_number: idx + 1,
          answer_is_question_true: Boolean(sa.is_answered && sa.answer),
        }))
      : [...existingResolved];

    if (existingResolved.length > 0) {
      let nextIdx = mergedResolved.length;
      for (const sa of res.structuredAnswers) {
        if (!sa.is_answered || !sa.answer) continue;
        const match = mergedResolved.find(
          (r) => String(r.question || '').toLowerCase().trim() === String(sa.question || '').toLowerCase().trim()
        );
        if (match) {
          match.answer = sa.answer;
          match.answer_is_question_true = true;
        } else {
          nextIdx++;
          mergedResolved.push({
            question: sa.question,
            answer: sa.answer,
            source_type: sa.raw_source || sa.source || 'tier_1',
            field_type: sa.field_type || 'text',
            count_number: nextIdx,
            answer_is_question_true: true,
          });
        }
      }
    }

    const newUnanswered = res.unansweredQuestions || [];
    const isNowFullyAnswered = newUnanswered.length === 0 && mergedResolved.some((r) => r.answer_is_question_true !== false && String(r.answer || '').trim() !== '');

    await request('job_distributions', {
      method: 'PATCH',
      query: `?id=eq.${encodeURIComponent(row.id)}&status=eq.needs_answers`,
      body: {
        resolved_answers: mergedResolved,
        unanswered_questions: isNowFullyAnswered ? [] : newUnanswered,
        unanswered_count: isNowFullyAnswered ? 0 : newUnanswered.length,
        is_fully_answered: isNowFullyAnswered,
        status: isNowFullyAnswered ? 'ready_for_review' : 'needs_answers',
        updated_at: new Date().toISOString(),
      },
    });

    if (isNowFullyAnswered) promotedCount++;
    else cleanedCount++;
  }

  console.log(`✅ Reconciliation complete: ${promotedCount} promoted to ready_for_review, ${cleanedCount} cleaned (genuinely unanswered kept), ${unchangedCount} unchanged.`);
}

main().catch((err) => {
  console.error('❌ Reconciliation failed:', err);
  process.exit(1);
});
