/**
 * supabaseMcpServer.mjs — Additive Supabase MCP Server for 5-Tier Answer Resolution
 *
 * Exposes an MCP Streamable HTTP endpoint (/mcp) and coordinator endpoints (/coordinator/*)
 * compatible with autobots-local-agent, backed by Workday_Auto's 5-tier resolution engine:
 *   Tier 1: Supabase clients + client_questions
 *   Tier 2: Resume parsing (resumeParser.mjs)
 *   Tier 3: ApplyWizz get-client-details API (applyWizzClient.mjs) [No Master YAML in Stage 2]
 *   Tier 4: Fuzzy + semantic analysis across Supabase, Resume, and ApplyWizz API + qa_bank
 *   Tier 5: Claude LLM + live DOM options (with Supabase client_questions upsert)
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { loadEnvConfiguration } from '../config/envConfig.mjs';
import {
  isSupabaseConfigured,
  loadSupabaseClientSnapshot,
  upsertSupabaseAnswer,
  hasClientWorkdayAccount,
  recordClientWorkdayAccount,
} from '../lib/supabaseClient.mjs';
import {
  hydrateProfileFromApplyWizz,
  isApplyWizzConfigured,
} from '../lib/applyWizzClient.mjs';
import { resolveClientAnswer } from '../lib/clientAnswer.mjs';
import { normalizeLabel } from '../lib/qaStore.mjs';

loadEnvConfiguration();

function fingerprint16(input) {
  return createHash('sha256').update(String(input || '')).digest('hex').slice(0, 16);
}

function bearerToken(req) {
  const auth = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : '';
}

function safeTokenEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function mapSourceToTierAndProvenance(source = '') {
  const s = String(source || '').toLowerCase();
  if (s.includes('supabase_client_fact') || s.includes('supabase_client_questions') || s.includes('supabase_clients_table') || s === 'workday_password' || s === 'minimum_age') {
    return { tier: 1, provenance: 'tier1_supabase' };
  }
  if (s.includes('experience/') || s.includes('resume') || s.includes('derived_adult_dob')) {
    return { tier: 2, provenance: 'tier2_resume' };
  }
  if (s.includes('applywizz') || s.includes('crm')) {
    return { tier: 3, provenance: 'candidate_profile' };
  }
  if (s === 'qa_bank') {
    return { tier: 4, provenance: 'qa_bank' };
  }
  if (s.includes('fuzzy') || s.includes('sensitive_safe')) {
    return { tier: 4, provenance: 'candidate_profile' };
  }
  if (s.includes('llm') || s.includes('judge') || s.includes('claude')) {
    return { tier: 5, provenance: 'candidate_profile' };
  }
  return { tier: 1, provenance: 'candidate_profile' };
}

/**
 * Default candidate profile + 5-tier field resolver backed by Supabase + ApplyWizz + Resume + Claude.
 * Can be overridden in tests via `deps` injection.
 */
export function createDefaultSupabaseResolverDeps() {
  return {
    async loadProfile(awlId, jobUrl = '') {
      const cleanId = String(awlId || '').trim().toUpperCase();
      const profile = {
        _applyWizzId: cleanId,
        applywizz_id: cleanId,
        _jobUrl: jobUrl,
        personal: {},
        education: {},
        experience: {},
        work_auth: {},
        eeo: {},
      };

      if (isSupabaseConfigured()) {
        const snapshot = await loadSupabaseClientSnapshot(cleanId).catch(() => null);
        if (snapshot?.client) {
          const c = snapshot.client;
          profile.personal = {
            first_name: c.first_name || '',
            middle_name: c.middle_name || '',
            last_name: c.last_name || '',
            full_name: c.full_name || c.client_name || [c.first_name, c.last_name].filter(Boolean).join(' '),
            email: c.company_email || c.email || '',
            phone: c.phone || c.phone_number || '',
            address_line_1: c.address_line_1 || c.address || '',
            city: c.city || '',
            state: c.state || '',
            postal_code: c.postal_code || c.zip_code || '',
            country: c.country || 'United States of America',
            date_of_birth: c.date_of_birth || c.dob || '',
          };
          profile.name = profile.personal.full_name;
          profile._supabaseClient = c;
          if (Array.isArray(snapshot.answers)) {
            profile._supabaseQa = {};
            for (const row of snapshot.answers) {
              if (row?.question_normalized && row?.answer) {
                profile._supabaseQa[row.question_normalized] = row.answer;
              }
            }
          }
          if (c.resume_path || c.resume_url) {
            profile._resumePath = c.resume_path || '';
            profile._resumeUrl = c.resume_url || '';
          }
        }
      }

      if (isApplyWizzConfigured() || cleanId) {
        await hydrateProfileFromApplyWizz(profile, { applyWizzId: cleanId }).catch(() => null);
      }

      return profile;
    },

    async resolveField(field, profile, jobContext = {}, jobUrl = '') {
      // Strictly Stage 2: avoid Master YAML file, use 5-tier waterfall
      return resolveClientAnswer(
        {
          label: field.label || field.name,
          fieldType: field.type,
          type: field.type,
          required: field.isRequired,
          options: field.options || [],
        },
        profile,
        {
          stage: 'stage2',
          isSubmission: true,
          isScanOnly: false,
          blockUniversalYaml: true,
          applyWizzId: profile._applyWizzId,
          jobUrl,
          company: jobContext?.companyName || '',
        }
      );
    },

    async loadResumeBytes(profile) {
      if (profile._resumeBytes && profile._resumeFileName) {
        return {
          fileName: profile._resumeFileName,
          mimeType: profile._resumeMimeType || 'application/pdf',
          bytes: profile._resumeBytes,
        };
      }
      if (profile._resumePath) {
        try {
          const bytes = await readFile(profile._resumePath);
          const fileName = profile._resumePath.split(/[\\/]/).pop() || 'resume.pdf';
          const mimeType = fileName.toLowerCase().endsWith('.docx')
            ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : 'application/pdf';
          return { fileName, mimeType, bytes };
        } catch {
          return null;
        }
      }
      return null;
    },

    async saveConfirmedAnswer({ awlId, question, answer, fieldType = 'text' }) {
      if (!isSupabaseConfigured()) return { saved: true };
      await upsertSupabaseAnswer({
        applywizzId: awlId,
        question,
        questionNormalized: normalizeLabel(question),
        answer: String(answer),
        fieldType,
        source: 'mcp_confirmed',
      });
      return { saved: true };
    },

    async fetchOtp({ awlId, companyName, sinceTimestamp, timeoutMs }) {
      try {
        const { pollZohoForOtp } = await import('../lib/zohoMailClient.mjs');
        if (typeof pollZohoForOtp === 'function') {
          const res = await pollZohoForOtp({ awlId, companyName, sinceTimestamp, timeoutMs });
          return { found: Boolean(res?.code), code: res?.code || null, reason: res?.reason };
        }
      } catch {
        // Zoho OTP polling unavailable in offline/test mode
      }
      return { found: false, code: null, reason: 'otp_unavailable' };
    },

    async checkWorkdayAccount({ awlId, company, tenant = '', email = '' }) {
      return hasClientWorkdayAccount(awlId, company, email, tenant);
    },

    async recordWorkdayAccount({ awlId, company, tenant = '', email = '', status = 'signed_in' }) {
      const saved = await recordClientWorkdayAccount(awlId, company, { email, tenant, status });
      return { saved };
    },
  };
}

const CandidateContextArgs = z.object({ contractVersion: z.literal(1), runId: z.string().uuid() }).strict();
const ResolveFieldsArgs = z.object({
  contractVersion: z.literal(1),
  runId: z.string().uuid(),
  observationRevision: z.number().int().nonnegative(),
  fields: z.array(z.object({
    fieldId: z.string(),
    name: z.string(),
    label: z.string(),
    type: z.string(),
    isRequired: z.boolean(),
    options: z.array(z.string()),
    pageId: z.string(),
    occurrenceId: z.string(),
  }).strict()),
  jobContext: z.object({ companyName: z.string(), jobTitle: z.string() }).strict(),
}).strict();
const SaveConfirmedArgs = z.object({
  contractVersion: z.literal(1),
  runId: z.string().uuid(),
  confirmationId: z.string().uuid(),
}).strict();

/**
 * Creates an Express app hosting the Supabase MCP server + Coordinator HTTP endpoints.
 *
 * @param {{
 *   coordinatorToken: string,
 *   publicBaseUrl?: string,
 *   deps?: ReturnType<typeof createDefaultSupabaseResolverDeps>
 * }} options
 */
export function createSupabaseMcpApp(options) {
  const coordinatorToken = String(options?.coordinatorToken || '');
  if (coordinatorToken.length < 32) {
    throw new Error('APPLYWIZZ_AUTOBOTS_COORDINATOR_TOKEN must be at least 32 characters');
  }
  const deps = options?.deps || createDefaultSupabaseResolverDeps();

  const runsById = new Map();
  const runsByToken = new Map();
  const observedFieldsByRun = new Map();
  const qaConfirmations = new Map();

  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'workday-supabase-mcp', activeRuns: runsById.size });
  });

  function requireCoordinatorAuth(req, res) {
    const token = bearerToken(req);
    if (!safeTokenEqual(token, coordinatorToken)) {
      res.status(401).json({ error: 'unauthorized_coordinator' });
      return false;
    }
    return true;
  }

  app.post('/coordinator/bind_run', async (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const parsed = z.object({
      contractVersion: z.literal(1),
      runId: z.string().uuid(),
      awlId: z.string().min(1),
      url: z.string().url(),
      operatorId: z.string().min(1),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_bind_run_payload', issues: parsed.error.issues });
      return;
    }
    const { runId, awlId, url, operatorId } = parsed.data;
    const modelToken = randomBytes(32).toString('hex');
    const profile = await deps.loadProfile(awlId, url);
    const runState = { runId, awlId, url, operatorId, modelToken, profile };
    runsById.set(runId, runState);
    runsByToken.set(modelToken, runState);
    res.json({ contractVersion: 1, bound: true, modelToken });
  });

  app.post('/coordinator/observe', (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const { runId, fields = [] } = req.body || {};
    if (runId && runsById.has(runId)) {
      const byOcc = observedFieldsByRun.get(runId) || new Map();
      for (const f of fields) {
        if (f?.occurrenceId) byOcc.set(f.occurrenceId, f);
      }
      observedFieldsByRun.set(runId, byOcc);
    }
    res.json({ contractVersion: 1, ok: true });
  });

  app.post('/coordinator/run_answer', (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    res.json({ contractVersion: 1, ok: true });
  });

  app.post('/coordinator/qa_confirmation', (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const { runId, occurrenceId, value } = req.body || {};
    const confirmationId = randomUUID();
    const run = runsById.get(runId);
    const field = observedFieldsByRun.get(runId)?.get(occurrenceId);
    qaConfirmations.set(confirmationId, {
      runId,
      awlId: run?.awlId || '',
      question: field?.label || field?.name || occurrenceId,
      fieldType: field?.type || 'text',
      answer: value,
    });
    res.json({ contractVersion: 1, confirmationId });
  });

  app.post('/coordinator/fetch_otp', async (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const { runId, companyName, sinceTimestamp, timeoutMs } = req.body || {};
    const run = runsById.get(runId);
    const result = await deps.fetchOtp({
      awlId: run?.awlId || '',
      companyName,
      sinceTimestamp,
      timeoutMs,
    });
    res.json({ contractVersion: 1, ...result });
  });

  app.post('/coordinator/check_workday_account', async (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const { runId, company = '', tenant = '', email = '' } = req.body || {};
    const run = runsById.get(runId);
    const awlId = run?.awlId || '';
    const effectiveEmail = email || run?.profile?.personal?.email || '';
    const fn = deps.checkWorkdayAccount || (async () => ({ hasAccount: false, account: null }));
    const result = await fn({ awlId, company, tenant, email: effectiveEmail });
    res.json({
      contractVersion: 1,
      hasAccount: Boolean(result?.hasAccount),
      account: result?.account || null,
    });
  });

  app.post('/coordinator/record_workday_account', async (req, res) => {
    if (!requireCoordinatorAuth(req, res)) return;
    const { runId, company = '', tenant = '', email = '', status = 'signed_in' } = req.body || {};
    const run = runsById.get(runId);
    const awlId = run?.awlId || '';
    const effectiveEmail = email || run?.profile?.personal?.email || '';
    const fn = deps.recordWorkdayAccount || (async () => ({ saved: false }));
    const result = await fn({
      awlId,
      company,
      tenant,
      email: effectiveEmail,
      status: status === 'account_created' ? 'account_created' : 'signed_in',
    });
    res.json({
      contractVersion: 1,
      saved: Boolean(result?.saved),
    });
  });

  app.get('/resources/resume/:runId', async (req, res) => {
    const token = bearerToken(req);
    const run = runsByToken.get(token);
    if (!run || run.runId !== req.params.runId) {
      res.status(401).json({ error: 'unauthorized_resume_access' });
      return;
    }
    const resume = await deps.loadResumeBytes(run.profile);
    if (!resume) {
      res.status(404).json({ error: 'resume_not_found' });
      return;
    }
    res.setHeader('Content-Type', resume.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${resume.fileName}"`);
    res.setHeader('Content-Length', String(resume.bytes.byteLength));
    res.send(Buffer.from(resume.bytes));
  });

  function buildMcpServer(boundRun, baseOrigin) {
    const server = new McpServer({ name: 'workday-supabase-mcp', version: '1.0.0' });

    server.registerTool('candidate_context', {
      description: 'Return candidate identity and resume availability for the bound run.',
      inputSchema: CandidateContextArgs,
    }, async ({ runId }) => {
      if (runId !== boundRun.runId) throw new Error('runId mismatch');
      const p = boundRun.profile?.personal || {};
      const resume = await deps.loadResumeBytes(boundRun.profile);
      const payload = {
        contractVersion: 1,
        applywizzId: boundRun.awlId,
        displayName: p.full_name || boundRun.profile?.name || boundRun.awlId,
        email: p.email || null,
        phone: p.phone || null,
        location: [p.city, p.state].filter(Boolean).join(', ') || null,
        resumeAvailable: Boolean(resume),
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    });

    server.registerTool('resolve_fields', {
      description: 'Resolve Workday form fields using the 5-tier Supabase/Resume/ApplyWizz/Fuzzy/LLM waterfall.',
      inputSchema: ResolveFieldsArgs,
    }, async ({ runId, observationRevision, fields, jobContext }) => {
      if (runId !== boundRun.runId) throw new Error('runId mismatch');
      const resume = await deps.loadResumeBytes(boundRun.profile);
      const resolved = [];

      for (const field of fields) {
        const fp = /^[a-f0-9]{16}$/.test(field.fieldId)
          ? field.fieldId
          : fingerprint16(`${field.pageId}:${field.label}:${field.type}`);

        if (field.type === 'file' || field.fieldId === '_systemfield_resume') {
          if (resume) {
            resolved.push({
              fieldId: field.fieldId,
              pageId: field.pageId,
              occurrenceId: field.occurrenceId,
              value: '__FILE_UPLOAD__',
              fingerprint: fp,
              tier: 1,
              provenance: 'tier1_supabase',
              needsInput: false,
            });
          } else {
            resolved.push({
              fieldId: field.fieldId,
              pageId: field.pageId,
              occurrenceId: field.occurrenceId,
              value: null,
              fingerprint: fp,
              tier: null,
              provenance: 'unresolved',
              needsInput: Boolean(field.isRequired),
            });
          }
          continue;
        }

        const hit = await deps.resolveField(field, boundRun.profile, jobContext, boundRun.url);
        if (hit && hit.answer !== undefined && hit.answer !== null && String(hit.answer).trim() !== '') {
          const mapped = mapSourceToTierAndProvenance(hit.source);
          resolved.push({
            fieldId: field.fieldId,
            pageId: field.pageId,
            occurrenceId: field.occurrenceId,
            value: hit.answer,
            fingerprint: fp,
            tier: mapped.tier,
            provenance: mapped.provenance,
            needsInput: false,
          });
        } else {
          resolved.push({
            fieldId: field.fieldId,
            pageId: field.pageId,
            occurrenceId: field.occurrenceId,
            value: null,
            fingerprint: fp,
            tier: null,
            provenance: 'unresolved',
            needsInput: Boolean(field.isRequired),
          });
        }
      }

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            contractVersion: 1,
            runId,
            observationRevision,
            fields: resolved,
          }),
        }],
      };
    });

    server.registerTool('resume_reference', {
      description: 'Return an authorized download URI for the candidate resume.',
      inputSchema: CandidateContextArgs,
    }, async ({ runId }) => {
      if (runId !== boundRun.runId) throw new Error('runId mismatch');
      const resume = await deps.loadResumeBytes(boundRun.profile);
      if (!resume) {
        return { content: [{ type: 'text', text: JSON.stringify({ contractVersion: 1, available: false }) }] };
      }
      const payload = {
        contractVersion: 1,
        available: true,
        uri: `${baseOrigin}/resources/resume/${runId}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        fileName: resume.fileName,
        contentType: resume.mimeType,
        byteLength: resume.bytes.byteLength,
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    });

    server.registerTool('save_confirmed_answer', {
      description: 'Persist an operator-confirmed answer into Supabase client_questions.',
      inputSchema: SaveConfirmedArgs,
    }, async ({ runId, confirmationId }) => {
      if (runId !== boundRun.runId) throw new Error('runId mismatch');
      const entry = qaConfirmations.get(confirmationId);
      if (!entry || entry.runId !== runId) {
        throw new Error('Unknown QA confirmationId for this run');
      }
      await deps.saveConfirmedAnswer(entry);
      qaConfirmations.delete(confirmationId);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            contractVersion: 1,
            saved: true,
            fingerprint: fingerprint16(entry.question),
          }),
        }],
      };
    });

    return server;
  }

  app.post('/mcp', async (req, res) => {
    const token = bearerToken(req);
    const boundRun = runsByToken.get(token);
    if (!boundRun) {
      res.status(401).json({ error: 'unauthorized_mcp_token' });
      return;
    }
    const baseOrigin = options?.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
    const server = buildMcpServer(boundRun, baseOrigin);
    const transport = new StreamableHTTPServerTransport();
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'mcp_request_failed' });
      }
    }
  });

  return app;
}

/**
 * CLI entrypoint when run directly (`node backend/mcp/supabaseMcpServer.mjs`).
 */
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('supabaseMcpServer.mjs')) {
  const port = Number(process.env.SUPABASE_MCP_PORT || process.env.PORT || 3210);
  const host = process.env.SUPABASE_MCP_HOST || (process.env.RAILWAY_ENVIRONMENT ? '0.0.0.0' : '127.0.0.1');
  const token = process.env.APPLYWIZZ_AUTOBOTS_COORDINATOR_TOKEN || '';
  if (token.length < 32) {
    console.error('[supabase-mcp] APPLYWIZZ_AUTOBOTS_COORDINATOR_TOKEN (32+ chars) is required.');
    process.exit(1);
  }
  const app = createSupabaseMcpApp({ coordinatorToken: token });
  app.listen(port, host, () => {
    console.log(`[supabase-mcp] Listening on http://${host}:${port} (/mcp, /coordinator/*, /health)`);
  });
}
