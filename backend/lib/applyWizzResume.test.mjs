import test from 'node:test';
import assert from 'node:assert/strict';
import { absolutizeApplyWizzResumeUrl, resolveApplyWizzResumeUrl, cachePathForClient } from './applyWizzResume.mjs';
import { extractCanonicalResumeNameFromUrl, buildDocumentFileName } from './fileNameUtils.mjs';

test('absolutizeApplyWizzResumeUrl — https unchanged', () => {
  const url = 'https://cdn.example.com/r.pdf';
  assert.equal(absolutizeApplyWizzResumeUrl(url), url);
});

test('absolutizeApplyWizzResumeUrl — relative path under apply-wizz host', () => {
  assert.equal(
    absolutizeApplyWizzResumeUrl('/uploads/client/resume.pdf'),
    'https://www.apply-wizz.me/uploads/client/resume.pdf',
  );
});

test('resolveApplyWizzResumeUrl — profile overlay + client context', () => {
  const profile = {
    _resumeUrl: '/files/resume.pdf',
    _applyWizzClientContext: {
      additional_information: { resume_url: 'https://other.example/x.pdf' },
    },
  };
  assert.equal(resolveApplyWizzResumeUrl(profile), 'https://www.apply-wizz.me/files/resume.pdf');
});

test('extractCanonicalResumeNameFromUrl extracts resume_clientname_targetrole without AWL prefix or -1 suffix', () => {
  assert.equal(
    extractCanonicalResumeNameFromUrl('https://applywizz-prod.s3.us-east-2.amazonaws.com/CRM/AWL-34133-08102026-0625-resume_naga-dheeraj-sudanagunta_aiml-1.pdf'),
    'resume_naga-dheeraj-sudanagunta_aiml.pdf',
  );
  assert.equal(
    extractCanonicalResumeNameFromUrl('https://applywizz-prod.s3.us-east-2.amazonaws.com/CRM/AWL-31243-17112026-2236-resume_jasper-dasari_aiml.pdf'),
    'resume_jasper-dasari_aiml.pdf',
  );
  assert.equal(
    extractCanonicalResumeNameFromUrl('https://example.com/AWL-31243.pdf'),
    null,
  );
});

test('buildDocumentFileName and cachePathForClient use canonical resume_clientname_targetrole.pdf', () => {
  const profile = {
    _applyWizzId: 'AWL-34133',
    _applyWizzClientContext: {
      additional_information: {
        resume_path: 'https://applywizz-prod.s3.us-east-2.amazonaws.com/CRM/AWL-34133-08102026-0625-resume_naga-dheeraj-sudanagunta_aiml-1.pdf',
      },
    },
  };
  assert.equal(buildDocumentFileName(profile, '', true), 'resume_naga-dheeraj-sudanagunta_aiml.pdf');
  assert.ok(cachePathForClient(profile).endsWith('resume_naga-dheeraj-sudanagunta_aiml.pdf'));
});
