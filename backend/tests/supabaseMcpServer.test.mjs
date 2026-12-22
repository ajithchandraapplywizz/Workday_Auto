import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createSupabaseMcpApp } from '../mcp/supabaseMcpServer.mjs';

const TOKEN = 'test-coordinator-token-at-least-32-chars-long';
const RUN_ID = '4e5368f4-3eec-4e97-a2d2-ff01d0d86d1f';

describe('Workday Supabase MCP Server', () => {
  let server;
  let baseUrl;
  const savedAnswers = [];
  const resolveCalls = [];

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('binds run, resolves fields via 5-tier pipeline (no Master YAML), serves resume, and saves confirmed answers', async () => {
    const app = createSupabaseMcpApp({
      coordinatorToken: TOKEN,
      deps: {
        async loadProfile(awlId) {
          return {
            _applyWizzId: awlId,
            applywizz_id: awlId,
            personal: {
              first_name: 'Ajith',
              last_name: 'Chandra',
              full_name: 'Ajith Chandra',
              email: 'ajith@applywizard.ai',
              phone: '555-0101',
              city: 'Boston',
              state: 'MA',
            },
            _resumeBytes: new TextEncoder().encode('%PDF-1.7\nMock Resume\n%%EOF\n'),
            _resumeFileName: 'Ajith_Resume.pdf',
            _resumeMimeType: 'application/pdf',
          };
        },
        async resolveField(field, profile) {
          resolveCalls.push({ label: field.label, awlId: profile._applyWizzId });
          if (field.label === 'First Name') {
            return { answer: 'Ajith', source: 'supabase_client_fact' };
          }
          if (field.label === 'How did you hear about us?') {
            return { answer: 'LinkedIn', source: 'qa_bank' };
          }
          if (field.label === 'Years of Node.js experience') {
            return { answer: '5', source: 'experience/resume' };
          }
          if (field.label === 'Custom Workday Question') {
            return { answer: 'Yes, available immediately', source: 'claude_llm' };
          }
          return null;
        },
        async loadResumeBytes(profile) {
          return {
            fileName: profile._resumeFileName,
            mimeType: profile._resumeMimeType,
            bytes: profile._resumeBytes,
          };
        },
        async saveConfirmedAnswer(entry) {
          savedAnswers.push(entry);
          return { saved: true };
        },
        async fetchOtp() {
          return { found: false, code: null, reason: 'not_requested' };
        },
      },
    });

    server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // 2. Bind run via coordinator
    const bindRes = await fetch(`${baseUrl}/coordinator/bind_run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contractVersion: 1,
        runId: RUN_ID,
        awlId: 'AWL-31424',
        url: 'https://philips.wd3.myworkdayjobs.com/en-US/jobs-and-careers/job/Bedford/Data-Scientist_592682',
        operatorId: 'op-1',
      }),
    });
    assert.equal(bindRes.status, 200);
    const { modelToken } = await bindRes.json();
    assert.ok(modelToken && modelToken.length >= 32);

    // 3. Connect MCP Client over Streamable HTTP
    const client = new Client({ name: 'test-autobots-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${modelToken}`,
          Origin: baseUrl,
        },
      },
    });
    await client.connect(transport);

    // 4. candidate_context
    const ctxRes = await client.callTool({
      name: 'candidate_context',
      arguments: { contractVersion: 1, runId: RUN_ID },
    });
    const ctx = JSON.parse(ctxRes.content[0].text);
    assert.equal(ctx.applywizzId, 'AWL-31424');
    assert.equal(ctx.displayName, 'Ajith Chandra');
    assert.equal(ctx.resumeAvailable, true);

    // 5. resolve_fields (5-tier mapping)
    const resolveRes = await client.callTool({
      name: 'resolve_fields',
      arguments: {
        contractVersion: 1,
        runId: RUN_ID,
        observationRevision: 1,
        jobContext: { companyName: 'philips.wd3.myworkdayjobs.com', jobTitle: 'Clinical Data Scientist' },
        fields: [
          { fieldId: 'a'.repeat(16), name: 'First Name', label: 'First Name', type: 'text', isRequired: true, options: [], pageId: 'p1', occurrenceId: '11111111-1111-4111-8111-111111111111' },
          { fieldId: 'b'.repeat(16), name: 'Source', label: 'How did you hear about us?', type: 'select', isRequired: true, options: ['LinkedIn', 'Other'], pageId: 'p1', occurrenceId: '22222222-2222-4222-8222-222222222222' },
          { fieldId: 'c'.repeat(16), name: 'Years', label: 'Years of Node.js experience', type: 'text', isRequired: true, options: [], pageId: 'p1', occurrenceId: '33333333-3333-4333-8333-333333333333' },
          { fieldId: 'd'.repeat(16), name: 'Custom', label: 'Custom Workday Question', type: 'text', isRequired: true, options: [], pageId: 'p1', occurrenceId: '44444444-4444-4444-8444-444444444444' },
          { fieldId: '_systemfield_resume', name: 'Resume', label: 'Resume', type: 'file', isRequired: true, options: [], pageId: 'p1', occurrenceId: '55555555-5555-4555-8555-555555555555' },
          { fieldId: 'e'.repeat(16), name: 'Unknown', label: 'Unanswered Required Question', type: 'text', isRequired: true, options: [], pageId: 'p1', occurrenceId: '66666666-6666-4666-8666-666666666666' },
        ],
      },
    });
    const resolved = JSON.parse(resolveRes.content[0].text);
    assert.equal(resolved.fields.length, 6);
    assert.deepEqual(resolved.fields[0].value, 'Ajith');
    assert.equal(resolved.fields[0].tier, 1);
    assert.equal(resolved.fields[0].provenance, 'tier1_supabase');

    assert.equal(resolved.fields[1].value, 'LinkedIn');
    assert.equal(resolved.fields[1].tier, 4);
    assert.equal(resolved.fields[1].provenance, 'qa_bank');

    assert.equal(resolved.fields[2].value, '5');
    assert.equal(resolved.fields[2].tier, 2);
    assert.equal(resolved.fields[2].provenance, 'tier2_resume');

    assert.equal(resolved.fields[3].value, 'Yes, available immediately');
    assert.equal(resolved.fields[3].tier, 5);

    assert.equal(resolved.fields[4].value, '__FILE_UPLOAD__');
    assert.equal(resolved.fields[4].tier, 1);

    assert.equal(resolved.fields[5].value, null);
    assert.equal(resolved.fields[5].needsInput, true);

    // 6. resume_reference + download
    const resumeRefRes = await client.callTool({
      name: 'resume_reference',
      arguments: { contractVersion: 1, runId: RUN_ID },
    });
    const resumeRef = JSON.parse(resumeRefRes.content[0].text);
    assert.equal(resumeRef.available, true);
    const dlRes = await fetch(resumeRef.uri, {
      headers: { Authorization: `Bearer ${modelToken}` },
    });
    assert.equal(dlRes.status, 200);
    const pdfText = await dlRes.text();
    assert.ok(pdfText.includes('Mock Resume'));

    // 7. qa_confirmation -> save_confirmed_answer
    await fetch(`${baseUrl}/coordinator/observe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contractVersion: 1,
        runId: RUN_ID,
        fields: [{ occurrenceId: '66666666-6666-4666-8666-666666666666', label: 'Unanswered Required Question', type: 'text' }],
      }),
    });
    const qaRes = await fetch(`${baseUrl}/coordinator/qa_confirmation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contractVersion: 1,
        runId: RUN_ID,
        revision: 1,
        pageId: 'p1',
        occurrenceId: '66666666-6666-4666-8666-666666666666',
        value: 'Confirmed Operator Answer',
      }),
    });
    const { confirmationId } = await qaRes.json();
    const saveRes = await client.callTool({
      name: 'save_confirmed_answer',
      arguments: { contractVersion: 1, runId: RUN_ID, confirmationId },
    });
    const saved = JSON.parse(saveRes.content[0].text);
    assert.equal(saved.saved, true);
    assert.equal(savedAnswers.length, 1);
    assert.equal(savedAnswers[0].answer, 'Confirmed Operator Answer');

    await client.close();
  });
});
