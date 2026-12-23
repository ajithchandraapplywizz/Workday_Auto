import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteIdent, isPgConfigured, createPgSupabaseClient } from '../lib/pgClient.mjs';
import { handleDbApiRequest } from '../lib/dbApiRouter.mjs';

test('quoteIdent validates and quotes safe identifiers', () => {
  assert.equal(quoteIdent('job_distributions'), '"job_distributions"');
  assert.equal(quoteIdent('applywizz_id'), '"applywizz_id"');
  assert.throws(() => quoteIdent('users; DROP TABLE clients;--'), /Invalid SQL identifier/);
  assert.throws(() => quoteIdent('123bad'), /Invalid SQL identifier/);
});

test('isPgConfigured reflects DATABASE_URL presence', () => {
  const prev = process.env.DATABASE_URL;
  try {
    delete process.env.DATABASE_URL;
    assert.equal(isPgConfigured(), false);
    process.env.DATABASE_URL = 'postgresql://postgres:pass@localhost:5432/workday_automation';
    assert.equal(isPgConfigured(), true);
  } finally {
    if (prev === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev;
  }
});

test('createPgSupabaseClient exposes Supabase-compatible interface', async () => {
  const client = createPgSupabaseClient();
  assert.equal(typeof client.from, 'function');
  assert.equal(typeof client.rpc, 'function');
  assert.equal(typeof client.storage?.from, 'function');
  const ch = client.channel('test').on('postgres_changes', {}, () => {}).subscribe();
  assert.ok(ch);
  assert.equal(typeof client.removeChannel, 'function');
});

test('handleDbApiRequest returns false for non-db paths and 405 for GET', async () => {
  const unhandled = await handleDbApiRequest('/api/other', { method: 'GET' }, {}, {});
  assert.equal(unhandled, false);

  let status = null;
  let body = '';
  const res = {
    writeHead(s) { status = s; },
    end(b) { body = b; },
  };
  const handled = await handleDbApiRequest('/api/db', { method: 'GET' }, res, {});
  assert.equal(handled, true);
  assert.equal(status, 405);
  assert.match(body, /Method not allowed/);
});
