/**
 * pgClient.mjs — Direct PostgreSQL (AWS RDS) Pool & Supabase-Compatible Query Adapter
 * ====================================================================================
 * Replaces Supabase PostgREST HTTP calls with direct parameterized SQL via `pg` when
 * `DATABASE_URL` is configured, while exposing the exact `.from().select()...` /
 * `.rpc()` / `.storage` / `request()` interface used across backend and frontend APIs.
 */

import pg from 'pg';
import {
  isS3Configured,
  uploadToS3,
  buildS3PublicUrl,
  getS3Env,
} from './s3Storage.mjs';

const { Pool } = pg;

let _pool = null;
let _poolUrl = null;

/**
 * Returns true when a direct PostgreSQL connection string (`DATABASE_URL`) is configured.
 */
export function isPgConfigured() {
  return Boolean(String(process.env.DATABASE_URL || '').trim());
}

function shouldUseSsl(connectionString) {
  const lower = String(connectionString || '').toLowerCase();
  if (process.env.PGSSLMODE === 'disable') return false;
  if (
    lower.includes('sslmode=require') ||
    lower.includes('sslmode=verify') ||
    lower.includes('rds.amazonaws.com') ||
    process.env.PGSSLMODE === 'require'
  ) {
    return { rejectUnauthorized: false };
  }
  return false;
}

function stripSslModeParam(connectionString) {
  try {
    const parsed = new URL(connectionString);
    parsed.searchParams.delete('sslmode');
    return parsed.toString();
  } catch {
    return String(connectionString || '')
      .replace(/([?&])sslmode=[^&]*(&?)/gi, (_, sep, trail) => (sep === '?' && trail ? '?' : trail ? sep : ''))
      .replace(/[?&]$/, '');
  }
}

/**
 * Returns the shared `pg.Pool` singleton for `DATABASE_URL`.
 */
export function getPgPool() {
  const url = String(process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error('DATABASE_URL is not configured');
  }
  if (_pool && _poolUrl === url) {
    return _pool;
  }
  const ssl = shouldUseSsl(url);
  _poolUrl = url;
  _pool = new Pool({
    connectionString: ssl ? stripSslModeParam(url) : url,
    ssl,
    max: Number(process.env.PG_POOL_MAX || 15),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });
  _pool.on('error', (err) => {
    console.error('[PG POOL] Unexpected idle client error:', err?.message || err);
  });
  return _pool;
}

/**
 * Executes a parameterized SQL query against the shared pool.
 */
export async function pgQuery(sql, params = []) {
  const pool = getPgPool();
  return pool.query(sql, params);
}

/**
 * Validates and quotes a PostgreSQL identifier (table, column, or function name).
 */
export function quoteIdent(name) {
  const clean = String(name || '').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(clean)) {
    throw new Error(`Invalid SQL identifier: "${clean}"`);
  }
  return `"${clean}"`;
}

function parseTableName(rawTable) {
  const clean = String(rawTable || '').trim();
  if (clean.includes('.')) {
    const [schema, table] = clean.split('.');
    return `${quoteIdent(schema)}.${quoteIdent(table)}`;
  }
  return `public.${quoteIdent(clean)}`;
}

/**
 * Splits a comma-separated PostgREST list while respecting parentheses and double quotes.
 */
function splitTopLevel(input, delimiter = ',') {
  const parts = [];
  let current = '';
  let depth = 0;
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"' && input[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      else if (ch === delimiter && depth === 0) {
        if (current.trim()) parts.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function coerceScalar(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

function normalizeWildcard(val) {
  return String(val ?? '').replace(/\*/g, '%');
}

function buildConditionSql(colExpr, op, val, params, negate = false) {
  const addParam = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  let sql = '';
  switch (op) {
    case 'eq':
      if (val === null) sql = `${colExpr} IS NULL`;
      else sql = `${colExpr} = ${addParam(val)}`;
      break;
    case 'neq':
      if (val === null) sql = `${colExpr} IS NOT NULL`;
      else sql = `${colExpr} IS DISTINCT FROM ${addParam(val)}`;
      break;
    case 'gt':
      sql = `${colExpr} > ${addParam(val)}`;
      break;
    case 'gte':
      sql = `${colExpr} >= ${addParam(val)}`;
      break;
    case 'lt':
      sql = `${colExpr} < ${addParam(val)}`;
      break;
    case 'lte':
      sql = `${colExpr} <= ${addParam(val)}`;
      break;
    case 'like':
      sql = `${colExpr}::text LIKE ${addParam(normalizeWildcard(val))}`;
      break;
    case 'ilike':
      sql = `${colExpr}::text ILIKE ${addParam(normalizeWildcard(val))}`;
      break;
    case 'is':
      if (val === null || val === 'null') sql = `${colExpr} IS NULL`;
      else if (val === true || val === 'true') sql = `${colExpr} IS TRUE`;
      else if (val === false || val === 'false') sql = `${colExpr} IS FALSE`;
      else sql = `${colExpr} IS NOT DISTINCT FROM ${addParam(val)}`;
      break;
    case 'in': {
      const arr = Array.isArray(val) ? val : [];
      if (arr.length === 0) {
        sql = 'FALSE';
      } else {
        const placeholders = arr.map((item) => addParam(item));
        sql = `${colExpr} IN (${placeholders.join(', ')})`;
      }
      break;
    }
    case 'cs':
    case 'contains': {
      const jsonVal = typeof val === 'string' ? val : JSON.stringify(val);
      sql = `${colExpr}::jsonb @> ${addParam(jsonVal)}::jsonb`;
      break;
    }
    case 'cd':
    case 'containedBy': {
      const jsonVal = typeof val === 'string' ? val : JSON.stringify(val);
      sql = `${colExpr}::jsonb <@ ${addParam(jsonVal)}::jsonb`;
      break;
    }
    default:
      throw new Error(`Unsupported filter operator: ${op}`);
  }

  return negate ? `NOT (${sql})` : sql;
}

/**
 * Parses a PostgREST boolean expression such as:
 * `status.eq.submitted,updated_at.gte.2026-01-01,and(a.eq.1,b.is.null)`
 */
function parsePostgrestExpr(expr, params, combinator = 'OR') {
  const tokens = splitTopLevel(String(expr || '').trim(), ',');
  if (tokens.length === 0) return 'TRUE';

  const clauses = tokens.map((token) => {
    if (/^and\s*\((.*)\)$/i.test(token)) {
      const inner = token.replace(/^and\s*\((.*)\)$/i, '$1');
      return `(${parsePostgrestExpr(inner, params, 'AND')})`;
    }
    if (/^or\s*\((.*)\)$/i.test(token)) {
      const inner = token.replace(/^or\s*\((.*)\)$/i, '$1');
      return `(${parsePostgrestExpr(inner, params, 'OR')})`;
    }
    if (/^not\./i.test(token)) {
      const rest = token.slice(4);
      return `NOT (${parsePostgrestLeaf(rest, params)})`;
    }
    return parsePostgrestLeaf(token, params);
  });

  return clauses.join(` ${combinator} `);
}

function parsePostgrestLeaf(token, params) {
  const firstDot = token.indexOf('.');
  if (firstDot === -1) {
    throw new Error(`Invalid filter expression: "${token}"`);
  }
  const col = token.slice(0, firstDot).trim();
  const rest = token.slice(firstDot + 1);

  let negate = false;
  let opPart = rest;
  if (opPart.startsWith('not.')) {
    negate = true;
    opPart = opPart.slice(4);
  }

  const secondDot = opPart.indexOf('.');
  if (secondDot === -1) {
    throw new Error(`Invalid operator in filter expression: "${token}"`);
  }
  const op = opPart.slice(0, secondDot).trim();
  const rawVal = opPart.slice(secondDot + 1);

  const colExpr = quoteIdent(col);
  if (op === 'in') {
    const inner = rawVal.replace(/^\((.*)\)$/, '$1');
    const items = splitTopLevel(inner, ',').map(coerceScalar);
    return buildConditionSql(colExpr, 'in', items, params, negate);
  }
  return buildConditionSql(colExpr, op, coerceScalar(rawVal), params, negate);
}

function buildSelectList(columns) {
  const raw = String(columns || '*').trim();
  if (!raw || raw === '*') return '*';

  const parts = splitTopLevel(raw, ',');
  const mapped = [];
  for (const part of parts) {
    // Ignore PostgREST embedded relation projections if present so base query still works
    if (part.includes('(')) continue;
    if (part.includes(':')) {
      const [alias, col] = part.split(':').map((s) => s.trim());
      if (col === '*') mapped.push('*');
      else mapped.push(`${quoteIdent(col)} AS ${quoteIdent(alias)}`);
    } else if (part === '*') {
      mapped.push('*');
    } else {
      mapped.push(quoteIdent(part));
    }
  }
  return mapped.length > 0 ? mapped.join(', ') : '*';
}

function normalizeMutationValue(val) {
  if (val === undefined) return null;
  if (val !== null && typeof val === 'object' && !(val instanceof Date) && !Buffer.isBuffer(val)) {
    // Array vs plain object: pg accepts JS arrays for text[]/jsonb, and JSON strings for jsonb
    if (Array.isArray(val)) return val;
    return JSON.stringify(val);
  }
  return val;
}

class PgQueryBuilder {
  constructor(table) {
    this._table = table;
    this._op = 'select';
    this._columns = '*';
    this._selectOpts = {};
    this._filters = [];
    this._orders = [];
    this._limit = null;
    this._offset = null;
    this._single = false;
    this._maybeSingle = false;
    this._payload = null;
    this._upsertOpts = {};
    this._returnSelect = false;
    this._returnCols = '*';
  }

  select(columns = '*', options = {}) {
    if (this._op === 'select') {
      this._columns = columns || '*';
      this._selectOpts = options || {};
    } else {
      this._returnSelect = true;
      this._returnCols = columns || '*';
    }
    return this;
  }

  insert(payload) {
    this._op = 'insert';
    this._payload = payload;
    return this;
  }

  upsert(payload, options = {}) {
    this._op = 'upsert';
    this._payload = payload;
    this._upsertOpts = options || {};
    return this;
  }

  update(patch) {
    this._op = 'update';
    this._payload = patch;
    return this;
  }

  delete() {
    this._op = 'delete';
    return this;
  }

  eq(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'eq', val });
    return this;
  }

  neq(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'neq', val });
    return this;
  }

  gt(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'gt', val });
    return this;
  }

  gte(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'gte', val });
    return this;
  }

  lt(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'lt', val });
    return this;
  }

  lte(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'lte', val });
    return this;
  }

  like(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'like', val });
    return this;
  }

  ilike(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'ilike', val });
    return this;
  }

  is(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'is', val });
    return this;
  }

  in(col, vals) {
    this._filters.push({ type: 'cmp', col, op: 'in', val: Array.isArray(vals) ? vals : [] });
    return this;
  }

  contains(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'contains', val });
    return this;
  }

  containedBy(col, val) {
    this._filters.push({ type: 'cmp', col, op: 'containedBy', val });
    return this;
  }

  not(col, op, val) {
    this._filters.push({ type: 'cmp', col, op, val, negate: true });
    return this;
  }

  filter(col, op, val) {
    const cleanOp = String(op || '').replace(/^not\./, '');
    const negate = String(op || '').startsWith('not.');
    this._filters.push({ type: 'cmp', col, op: cleanOp, val, negate });
    return this;
  }

  or(expr) {
    this._filters.push({ type: 'or', expr });
    return this;
  }

  order(col, { ascending = true, nullsFirst } = {}) {
    this._orders.push({ col, ascending, nullsFirst });
    return this;
  }

  limit(n) {
    const num = Number(n);
    if (Number.isFinite(num) && num >= 0) {
      this._limit = Math.floor(num);
    }
    return this;
  }

  range(from, to) {
    const f = Math.max(0, Number(from) || 0);
    const t = Math.max(f, Number(to) || f);
    this._offset = f;
    this._limit = t - f + 1;
    return this;
  }

  single() {
    this._single = true;
    this._maybeSingle = false;
    return this;
  }

  maybeSingle() {
    this._maybeSingle = true;
    this._single = false;
    return this;
  }

  then(resolve, reject) {
    return this.execute().then(resolve, reject);
  }

  _buildWhere(params) {
    if (this._filters.length === 0) return '';
    const clauses = this._filters.map((f) => {
      if (f.type === 'or') {
        return `(${parsePostgrestExpr(f.expr, params, 'OR')})`;
      }
      return buildConditionSql(quoteIdent(f.col), f.op, f.val, params, Boolean(f.negate));
    });
    return ` WHERE ${clauses.join(' AND ')}`;
  }

  _buildOrderBy() {
    if (this._orders.length === 0) return '';
    const parts = this._orders.map((o) => {
      const dir = o.ascending === false ? 'DESC' : 'ASC';
      const nulls = o.nullsFirst === true ? ' NULLS FIRST' : o.nullsFirst === false ? ' NULLS LAST' : '';
      return `${quoteIdent(o.col)} ${dir}${nulls}`;
    });
    return ` ORDER BY ${parts.join(', ')}`;
  }

  async execute() {
    try {
      const tableSql = parseTableName(this._table);
      const params = [];

      if (this._op === 'select') {
        const whereSql = this._buildWhere(params);
        const orderSql = this._buildOrderBy();
        const limitSql = this._limit !== null ? ` LIMIT ${this._limit}` : '';
        const offsetSql = this._offset !== null ? ` OFFSET ${this._offset}` : '';

        let totalCount = null;
        if (this._selectOpts?.count === 'exact') {
          const countRes = await pgQuery(`SELECT COUNT(*)::int AS cnt FROM ${tableSql}${whereSql}`, params);
          totalCount = countRes.rows?.[0]?.cnt ?? 0;
          if (this._selectOpts?.head === true) {
            return { data: null, error: null, count: totalCount };
          }
        }

        const selectList = buildSelectList(this._columns);
        const sql = `SELECT ${selectList} FROM ${tableSql}${whereSql}${orderSql}${limitSql}${offsetSql}`;
        const res = await pgQuery(sql, params);
        return this._formatResult(res.rows, totalCount);
      }

      if (this._op === 'insert' || this._op === 'upsert') {
        const rows = Array.isArray(this._payload) ? this._payload : [this._payload];
        if (rows.length === 0) {
          return { data: this._single ? null : [], error: null };
        }
        const cols = Array.from(
          rows.reduce((set, row) => {
            Object.keys(row || {}).forEach((k) => {
              if (row[k] !== undefined) set.add(k);
            });
            return set;
          }, new Set())
        );
        if (cols.length === 0) {
          return { data: null, error: { message: 'Empty insert payload' } };
        }

        const colListSql = cols.map(quoteIdent).join(', ');
        const valueRowsSql = rows.map((row) => {
          const placeholders = cols.map((col) => {
            params.push(normalizeMutationValue(row?.[col]));
            return `$${params.length}`;
          });
          return `(${placeholders.join(', ')})`;
        });

        let conflictSql = '';
        if (this._op === 'upsert') {
          const conflictCols = String(this._upsertOpts?.onConflict || '')
            .split(',')
            .map((c) => c.trim())
            .filter(Boolean);
          const target = conflictCols.length > 0
            ? `(${conflictCols.map(quoteIdent).join(', ')})`
            : '';
          if (this._upsertOpts?.ignoreDuplicates) {
            conflictSql = target ? ` ON CONFLICT ${target} DO NOTHING` : ' ON CONFLICT DO NOTHING';
          } else {
            const updateCols = cols.filter((c) => !conflictCols.includes(c));
            if (updateCols.length > 0 && target) {
              const sets = updateCols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`);
              conflictSql = ` ON CONFLICT ${target} DO UPDATE SET ${sets.join(', ')}`;
            } else if (target) {
              conflictSql = ` ON CONFLICT ${target} DO NOTHING`;
            }
          }
        }

        const returningSql = this._returnSelect ? ` RETURNING ${buildSelectList(this._returnCols)}` : ' RETURNING *';
        const sql = `INSERT INTO ${tableSql} (${colListSql}) VALUES ${valueRowsSql.join(', ')}${conflictSql}${returningSql}`;
        const res = await pgQuery(sql, params);
        return this._formatResult(res.rows, null);
      }

      if (this._op === 'update') {
        const entries = Object.entries(this._payload || {}).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          return { data: [], error: null };
        }
        const setSql = entries.map(([col, val]) => {
          params.push(normalizeMutationValue(val));
          return `${quoteIdent(col)} = $${params.length}`;
        });
        const whereSql = this._buildWhere(params);
        const returningSql = this._returnSelect ? ` RETURNING ${buildSelectList(this._returnCols)}` : ' RETURNING *';
        const sql = `UPDATE ${tableSql} SET ${setSql.join(', ')}${whereSql}${returningSql}`;
        const res = await pgQuery(sql, params);
        return this._formatResult(res.rows, null);
      }

      if (this._op === 'delete') {
        const whereSql = this._buildWhere(params);
        const returningSql = this._returnSelect ? ` RETURNING ${buildSelectList(this._returnCols)}` : ' RETURNING *';
        const sql = `DELETE FROM ${tableSql}${whereSql}${returningSql}`;
        const res = await pgQuery(sql, params);
        return this._formatResult(res.rows, null);
      }

      return { data: null, error: { message: `Unknown operation: ${this._op}` } };
    } catch (err) {
      return {
        data: null,
        error: {
          message: err?.message || String(err),
          code: err?.code,
          detail: err?.detail,
        },
      };
    }
  }

  _formatResult(rows, count) {
    if (this._single) {
      if (!rows || rows.length === 0) {
        return { data: null, error: { message: 'No rows found', code: 'PGRST116' }, count };
      }
      return { data: rows[0], error: null, count };
    }
    if (this._maybeSingle) {
      return { data: rows?.[0] ?? null, error: null, count };
    }
    return { data: rows || [], error: null, count };
  }
}

/**
 * Creates a Supabase-compatible client backed by `pg` (AWS RDS) + `s3Storage.mjs` (AWS S3).
 */
export function createPgSupabaseClient() {
  return {
    from(table) {
      return new PgQueryBuilder(table);
    },
    async rpc(fnName, args = {}) {
      try {
        const fnSql = parseTableName(fnName);
        const entries = Object.entries(args || {}).filter(([, v]) => v !== undefined);
        const params = entries.map(([, v]) => normalizeMutationValue(v));
        const argList = entries.map(([k], idx) => `${quoteIdent(k)} => $${idx + 1}`).join(', ');
        const sql = `SELECT * FROM ${fnSql}(${argList})`;
        const res = await pgQuery(sql, params);
        // Scalar-returning RPCs in Postgres return a single column named after the function
        if (res.rows.length === 1 && Object.keys(res.rows[0]).length === 1 && fnName in res.rows[0]) {
          return { data: res.rows[0][fnName], error: null };
        }
        return { data: res.rows, error: null };
      } catch (err) {
        return {
          data: null,
          error: { message: err?.message || String(err), code: err?.code },
        };
      }
    },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buffer, options = {}) {
            try {
              if (!isS3Configured()) {
                return { data: null, error: { message: 'AWS S3 is not configured (AWS_S3_BUCKET missing)' } };
              }
              const publicUrl = await uploadToS3(
                bucket,
                objectPath,
                buffer,
                options?.contentType || 'application/octet-stream'
              );
              return { data: { path: objectPath, fullPath: `${bucket}/${objectPath}`, publicUrl }, error: null };
            } catch (err) {
              return { data: null, error: { message: err?.message || String(err) } };
            }
          },
          getPublicUrl(objectPath) {
            try {
              if (!isS3Configured()) {
                return { data: { publicUrl: '' } };
              }
              const { bucket: s3Bucket, region, publicBaseUrl } = getS3Env();
              const publicUrl = buildS3PublicUrl({
                bucket,
                objectPath,
                s3Bucket,
                region,
                publicBaseUrl,
              });
              return { data: { publicUrl } };
            } catch {
              return { data: { publicUrl: '' } };
            }
          },
          async download(objectPath) {
            try {
              const { data } = this.getPublicUrl(objectPath);
              if (!data?.publicUrl) {
                return { data: null, error: { message: 'S3 public URL unavailable' } };
              }
              const resp = await fetch(data.publicUrl);
              if (!resp.ok) {
                return { data: null, error: { message: `HTTP ${resp.status} downloading ${objectPath}` } };
              }
              const arrBuf = await resp.arrayBuffer();
              return { data: new Blob([arrBuf]), error: null };
            } catch (err) {
              return { data: null, error: { message: err?.message || String(err) } };
            }
          },
        };
      },
    },
    channel() {
      return {
        on() { return this; },
        subscribe() { return this; },
      };
    },
    removeChannel() {},
  };
}

/**
 * Translates PostgREST-style `request(path, { method, query, body, prefer })` calls
 * directly into parameterized PostgreSQL queries via `pgPool`.
 */
export async function pgRestRequest(path, { method = 'GET', query = '', body = null, prefer = '' } = {}) {
  const cleanPath = String(path || '').replace(/^\/+/, '').split('?')[0];
  const rawQuery = String(query || '').replace(/^\?/, '');
  const searchParams = new URLSearchParams(rawQuery);

  const builder = new PgQueryBuilder(cleanPath);
  const upperMethod = String(method || 'GET').toUpperCase();

  if (upperMethod === 'GET' || upperMethod === 'HEAD') {
    const selectCols = searchParams.get('select') || '*';
    builder.select(selectCols, {
      count: String(prefer || '').includes('count=exact') ? 'exact' : undefined,
      head: upperMethod === 'HEAD',
    });
  } else if (upperMethod === 'POST') {
    const onConflict = searchParams.get('on_conflict');
    const isMerge = String(prefer || '').includes('resolution=merge-duplicates');
    const isIgnore = String(prefer || '').includes('resolution=ignore-duplicates');
    if (onConflict || isMerge || isIgnore) {
      builder.upsert(body, {
        onConflict: onConflict || undefined,
        ignoreDuplicates: isIgnore,
      });
    } else {
      builder.insert(body);
    }
    if (String(prefer || '').includes('return=representation')) {
      builder.select('*');
    }
  } else if (upperMethod === 'PATCH') {
    builder.update(body);
    if (String(prefer || '').includes('return=representation')) {
      builder.select('*');
    }
  } else if (upperMethod === 'DELETE') {
    builder.delete();
  }

  for (const [key, val] of searchParams.entries()) {
    if (key === 'select' || key === 'on_conflict') continue;
    if (key === 'limit') {
      builder.limit(Number(val));
      continue;
    }
    if (key === 'offset') {
      const off = Math.max(0, Number(val) || 0);
      builder._offset = off;
      continue;
    }
    if (key === 'order') {
      for (const item of splitTopLevel(val, ',')) {
        const segs = item.split('.');
        const col = segs[0];
        const asc = segs[1] !== 'desc';
        const nullsFirst = segs[2] === 'nullsfirst' ? true : segs[2] === 'nullslast' ? false : undefined;
        builder.order(col, { ascending: asc, nullsFirst });
      }
      continue;
    }
    if (key === 'or') {
      const inner = val.replace(/^\((.*)\)$/, '$1');
      builder.or(inner);
      continue;
    }
    // Standard PostgREST filter: col=op.val
    let opStr = val;
    let negate = false;
    if (opStr.startsWith('not.')) {
      negate = true;
      opStr = opStr.slice(4);
    }
    const dotIdx = opStr.indexOf('.');
    if (dotIdx !== -1) {
      const op = opStr.slice(0, dotIdx);
      const rawVal = opStr.slice(dotIdx + 1);
      let parsedVal = coerceScalar(rawVal);
      if (op === 'in') {
        const inner = rawVal.replace(/^\((.*)\)$/, '$1');
        parsedVal = splitTopLevel(inner, ',').map(coerceScalar);
      }
      builder._filters.push({ type: 'cmp', col: key, op, val: parsedVal, negate });
    }
  }

  const { data, error } = await builder.execute();
  if (error) {
    throw new Error(`[PG REST ${upperMethod} ${cleanPath}] ${error.message}`);
  }
  return data;
}
