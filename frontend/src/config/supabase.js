import { createClient } from '@supabase/supabase-js';

function getEnvVar(name) {
  if (typeof import.meta !== 'undefined' && import.meta.env?.[name]) {
    return String(import.meta.env[name]).trim();
  }
  if (typeof process !== 'undefined' && process.env?.[name]) {
    return String(process.env[name]).trim();
  }
  return '';
}

function resolveApiBaseUrl() {
  const fromEnv = getEnvVar('VITE_API_BASE_URL') || getEnvVar('VITE_BACKEND_URL');
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  if (typeof window !== 'undefined' && window.localStorage) {
    const fromStorage =
      window.localStorage.getItem('VITE_API_BASE_URL') ||
      window.localStorage.getItem('VITE_BACKEND_URL') ||
      '';
    if (fromStorage) return String(fromStorage).trim().replace(/\/+$/, '');
  }
  return '';
}

export const API_BASE_URL = resolveApiBaseUrl();
export const AWS_S3_PUBLIC_BASE_URL = getEnvVar('VITE_AWS_S3_PUBLIC_BASE_URL').replace(/\/+$/, '');

export const SUPABASE_URL =
  getEnvVar('VITE_SUPABASE_URL') ||
  getEnvVar('SUPABASE_URL') ||
  '';

export const SUPABASE_ANON_KEY =
  getEnvVar('VITE_SUPABASE_ANON_KEY') ||
  getEnvVar('SUPABASE_ANON_KEY') ||
  '';

class RemoteQueryBuilder {
  constructor(apiBase, table) {
    this._apiBase = apiBase;
    this._table = table;
    this._operation = 'select';
    this._columns = '*';
    this._selectOptions = {};
    this._filters = [];
    this._orders = [];
    this._limit = null;
    this._range = null;
    this._single = false;
    this._maybeSingle = false;
    this._payload = null;
    this._upsertOptions = {};
    this._returnSelect = false;
  }

  select(columns = '*', options = {}) {
    if (this._operation === 'select') {
      this._columns = columns || '*';
      this._selectOptions = options || {};
    } else {
      this._returnSelect = true;
      this._columns = columns || '*';
    }
    return this;
  }

  insert(payload) {
    this._operation = 'insert';
    this._payload = payload;
    return this;
  }

  upsert(payload, options = {}) {
    this._operation = 'upsert';
    this._payload = payload;
    this._upsertOptions = options || {};
    return this;
  }

  update(patch) {
    this._operation = 'update';
    this._payload = patch;
    return this;
  }

  delete() {
    this._operation = 'delete';
    return this;
  }

  eq(col, val) { this._filters.push({ col, op: 'eq', val }); return this; }
  neq(col, val) { this._filters.push({ col, op: 'neq', val }); return this; }
  gt(col, val) { this._filters.push({ col, op: 'gt', val }); return this; }
  gte(col, val) { this._filters.push({ col, op: 'gte', val }); return this; }
  lt(col, val) { this._filters.push({ col, op: 'lt', val }); return this; }
  lte(col, val) { this._filters.push({ col, op: 'lte', val }); return this; }
  like(col, val) { this._filters.push({ col, op: 'like', val }); return this; }
  ilike(col, val) { this._filters.push({ col, op: 'ilike', val }); return this; }
  is(col, val) { this._filters.push({ col, op: 'is', val }); return this; }
  in(col, vals) { this._filters.push({ col, op: 'in', val: Array.isArray(vals) ? vals : [] }); return this; }
  contains(col, val) { this._filters.push({ col, op: 'contains', val }); return this; }
  containedBy(col, val) { this._filters.push({ col, op: 'containedBy', val }); return this; }
  not(col, op, val) { this._filters.push({ col, op, val, negate: true }); return this; }
  filter(col, op, val) {
    const cleanOp = String(op || '').replace(/^not\./, '');
    const negate = String(op || '').startsWith('not.');
    this._filters.push({ col, op: cleanOp, val, negate });
    return this;
  }
  or(expr) { this._filters.push({ type: 'or', expr }); return this; }

  order(col, { ascending = true, nullsFirst } = {}) {
    this._orders.push({ col, ascending, nullsFirst });
    return this;
  }

  limit(n) {
    this._limit = n;
    return this;
  }

  range(from, to) {
    this._range = [from, to];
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
    return this._execute().then(resolve, reject);
  }

  async _execute() {
    try {
      const resp = await fetch(`${this._apiBase}/api/db`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          table: this._table,
          operation: this._operation,
          columns: this._columns,
          selectOptions: this._selectOptions,
          filters: this._filters,
          orders: this._orders,
          limit: this._limit,
          range: this._range,
          single: this._single,
          maybeSingle: this._maybeSingle,
          payload: this._payload,
          upsertOptions: this._upsertOptions,
          returnSelect: this._returnSelect,
        }),
      });
      const json = await resp.json();
      return json;
    } catch (err) {
      return { data: null, error: { message: err?.message || String(err) } };
    }
  }
}

function createRemoteApiClient(apiBase) {
  return {
    from(table) {
      return new RemoteQueryBuilder(apiBase, table);
    },
    async rpc(fn, args = {}) {
      try {
        const resp = await fetch(`${apiBase}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fn, args }),
        });
        return await resp.json();
      } catch (err) {
        return { data: null, error: { message: err?.message || String(err) } };
      }
    },
    storage: {
      from(bucket) {
        return {
          getPublicUrl(objectPath) {
            const cleanPath = String(objectPath || '').replace(/^\/+/, '');
            const publicUrl = AWS_S3_PUBLIC_BASE_URL
              ? `${AWS_S3_PUBLIC_BASE_URL}/${bucket}/${cleanPath}`
              : '';
            return { data: { publicUrl } };
          },
        };
      },
    },
    channel() {
      const ch = {
        on() { return ch; },
        subscribe() { return ch; },
      };
      return ch;
    },
    async removeChannel() {},
  };
}

const useRemoteBackendApi = Boolean(API_BASE_URL) || !SUPABASE_URL || !SUPABASE_ANON_KEY;

if (useRemoteBackendApi && !API_BASE_URL && typeof window !== 'undefined') {
  console.warn('[CONFIG] Set VITE_BACKEND_URL (or VITE_API_BASE_URL) to connect the frontend to your AWS RDS backend API.');
}

export const supabase = useRemoteBackendApi
  ? createRemoteApiClient(API_BASE_URL)
  : createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
    },
    realtime: {
      params: {
        eventsPerSecond: 10,
      },
    },
  });
