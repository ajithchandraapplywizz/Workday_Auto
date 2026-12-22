/**
 * dbApiRouter.mjs — HTTP JSON Bridge (`/api/db` & `/api/rpc`) for React Frontend
 * ==============================================================================
 * Executes structured query-builder and RPC payloads from the frontend against
 * `supabase` (backed by AWS RDS `pg` when `DATABASE_URL` is configured).
 */

import { supabase } from './supabaseClient.mjs';

/**
 * Handles `POST /api/db` and `POST /api/rpc`.
 * Returns `true` if the request was handled, `false` otherwise.
 */
export async function handleDbApiRequest(pathname, req, res, body) {
  if (pathname !== '/api/db' && pathname !== '/api/rpc') {
    return false;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: null, error: { message: 'Method not allowed' } }));
    return true;
  }

  if (!supabase) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: null, error: { message: 'Database client not configured' } }));
    return true;
  }

  try {
    if (pathname === '/api/rpc') {
      const fn = String(body?.fn || '').trim();
      const args = body?.args && typeof body.args === 'object' ? body.args : {};
      if (!fn) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: null, error: { message: 'Missing RPC function name' } }));
        return true;
      }
      const result = await supabase.rpc(fn, args);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return true;
    }

    // POST /api/db
    const table = String(body?.table || '').trim();
    const operation = String(body?.operation || 'select').toLowerCase();
    if (!table) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: null, error: { message: 'Missing table name' } }));
      return true;
    }

    let query = supabase.from(table);

    if (operation === 'select') {
      query = query.select(body?.columns || '*', body?.selectOptions || {});
    } else if (operation === 'insert') {
      query = query.insert(body?.payload);
      if (body?.returnSelect) query = query.select(body?.columns || '*');
    } else if (operation === 'upsert') {
      query = query.upsert(body?.payload, body?.upsertOptions || {});
      if (body?.returnSelect) query = query.select(body?.columns || '*');
    } else if (operation === 'update') {
      query = query.update(body?.payload);
      if (body?.returnSelect) query = query.select(body?.columns || '*');
    } else if (operation === 'delete') {
      query = query.delete();
      if (body?.returnSelect) query = query.select(body?.columns || '*');
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: null, error: { message: `Unsupported operation: ${operation}` } }));
      return true;
    }

    for (const f of Array.isArray(body?.filters) ? body.filters : []) {
      if (f.type === 'or') {
        query = query.or(f.expr);
      } else if (f.negate && typeof query.not === 'function') {
        query = query.not(f.col, f.op, f.val);
      } else if (typeof query[f.op] === 'function') {
        query = query[f.op](f.col, f.val);
      }
    }

    for (const o of Array.isArray(body?.orders) ? body.orders : []) {
      query = query.order(o.col, { ascending: o.ascending, nullsFirst: o.nullsFirst });
    }

    if (body?.range && Array.isArray(body.range) && body.range.length === 2) {
      query = query.range(body.range[0], body.range[1]);
    } else if (body?.limit !== undefined && body?.limit !== null) {
      query = query.limit(body.limit);
    }

    if (body?.single) {
      query = query.single();
    } else if (body?.maybeSingle) {
      query = query.maybeSingle();
    }

    const result = await query;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: null,
      error: { message: err?.message || String(err) },
    }));
    return true;
  }
}
