#!/usr/bin/env node
/**
 * Migrate objects from Supabase Storage buckets to AWS S3 (in-memory Buffer only; zero local disk writes)
 * and rewrite stored Supabase Storage URLs to S3 public URLs in Supabase PostgreSQL and/or AWS RDS.
 *
 * Usage:
 *   node scripts/migrate_supabase_to_s3.mjs [--dry-run] [--force] [--skip-db] [--buckets=client-resumes,submitted-applications,failed-applications]
 */

import dotenv from 'dotenv';
import { existsSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { S3Client, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  DEFAULT_MIGRATION_BUCKETS,
  buildS3ObjectKey,
  getS3PublicBaseUrl,
  rewriteSupabaseStorageUrlToS3,
} from '../lib/s3Storage.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

for (const envPath of [
  resolve(__dirname, '../.env'),
  resolve(__dirname, '../../.env'),
]) {
  if (existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }
}

export const DB_URL_TARGETS = [
  { table: 'clients', columns: ['resume_url'] },
  { table: 'job_distributions', columns: ['application_submitted_screenshot_url', 'screenshot_url', 'failure_screenshot_url', 'submission_screenshot_url', 'final_submission_screenshot_url'] },
  { table: 'submission_tasks', columns: ['screenshot_url', 'application_submitted_screenshot_url'] },
  { table: 'client_job_applications', columns: ['screenshot_url'] },
  { table: 'failed_jobs', columns: ['screenshot_path', 'failure_screenshot_url'] },
  { table: 'scanned_jobs', columns: ['screenshot_path', 'review_screenshot_url', 'failure_screenshot_url'] },
];

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    force: false,
    skipDb: false,
    buckets: [...DEFAULT_MIGRATION_BUCKETS],
  };

  for (const arg of argv) {
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--skip-db') {
      opts.skipDb = true;
    } else if (arg.startsWith('--buckets=')) {
      const raw = arg.slice('--buckets='.length);
      const parsed = raw.split(',').map((b) => b.trim()).filter(Boolean);
      if (parsed.length > 0) opts.buckets = parsed;
    }
  }
  return opts;
}

function inferContentType(objectPath) {
  const lower = String(objectPath || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.doc')) return 'application/msword';
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

function encodeStoragePath(objectPath) {
  return String(objectPath || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function listBucketObjectsRecursive({ supabaseUrl, serviceKey, bucket, prefix = '' }) {
  const files = [];
  const limit = 1000;
  let offset = 0;

  const maxPages = 10000;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await fetch(`${supabaseUrl}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prefix,
        limit,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      }),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`Failed to list ${bucket} (prefix="${prefix}"): HTTP ${res.status} ${bodyText}`);
    }

    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) break;

    for (const item of items) {
      if (!item?.name || item.name === '.emptyFolderPlaceholder') continue;
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      const isFolder = item.id === null || item.metadata === null;
      if (isFolder) {
        const nested = await listBucketObjectsRecursive({
          supabaseUrl,
          serviceKey,
          bucket,
          prefix: fullPath,
        });
        files.push(...nested);
      } else {
        files.push({
          bucket,
          objectPath: fullPath,
          size: typeof item.metadata?.size === 'number' ? item.metadata.size : null,
          mimetype: item.metadata?.mimetype || null,
        });
      }
    }

    if (items.length < limit) break;
    offset += limit;
  }

  return files;
}

async function downloadObjectToBuffer({ supabaseUrl, serviceKey, bucket, objectPath }) {
  const encoded = encodeStoragePath(objectPath);
  const res = await fetch(`${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encoded}`, {
    method: 'GET',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Download failed for ${bucket}/${objectPath}: HTTP ${res.status} ${errText}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType: res.headers.get('content-type') || null,
  };
}

async function checkS3ObjectExists({ s3, s3Bucket, key, expectedSize }) {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: s3Bucket, Key: key }));
    if (expectedSize != null && typeof head.ContentLength === 'number') {
      return head.ContentLength === expectedSize;
    }
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NotFound' || err?.Code === 'NotFound') {
      return false;
    }
    throw err;
  }
}

async function updateSupabasePostgresUrls({ supabaseUrl, serviceKey, s3Config, buckets, dryRun }) {
  let updatedRows = 0;

  for (const { table, columns } of DB_URL_TARGETS) {
    for (const column of columns) {
      let offset = 0;
      const limit = 1000;
      let skipColumn = false;

      while (!skipColumn) {
        const queryUrl = `${supabaseUrl}/rest/v1/${table}?select=id,${column}&${column}=not.is.null&limit=${limit}&offset=${offset}`;
        const res = await fetch(queryUrl, {
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
          },
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          if (res.status === 404 || res.status === 400 || text.includes('PGRST205') || text.includes('42703') || text.includes('PGRST204')) {
            console.log(`  [DB:Supabase] Skipping ${table}.${column} (not present in schema)`);
            skipColumn = true;
            break;
          }
          throw new Error(`[DB:Supabase] Query failed for ${table}.${column}: HTTP ${res.status} ${text}`);
        }

        const rows = await res.json();
        if (!Array.isArray(rows) || rows.length === 0) break;

        for (const row of rows) {
          const currentVal = row?.[column];
          const rewritten = rewriteSupabaseStorageUrlToS3(currentVal, { ...s3Config, buckets });
          if (rewritten && rewritten !== currentVal) {
            if (dryRun) {
              updatedRows += 1;
            } else {
              const patchRes = await fetch(
                `${supabaseUrl}/rest/v1/${table}?id=eq.${encodeURIComponent(String(row.id))}`,
                {
                  method: 'PATCH',
                  headers: {
                    apikey: serviceKey,
                    Authorization: `Bearer ${serviceKey}`,
                    'Content-Type': 'application/json',
                    Prefer: 'return=minimal',
                  },
                  body: JSON.stringify({ [column]: rewritten }),
                }
              );
              if (!patchRes.ok) {
                const errText = await patchRes.text().catch(() => '');
                console.warn(`  [DB:Supabase] Failed updating ${table}.${column} (id=${row.id}): HTTP ${patchRes.status} ${errText}`);
              } else {
                updatedRows += 1;
              }
            }
          }
        }

        if (rows.length < limit) break;
        offset += limit;
      }
    }
  }

  return updatedRows;
}

async function updateRdsPostgresUrls({ dbUrl, s3Config, buckets, dryRun }) {
  let pgMod;
  try {
    pgMod = await import('pg');
  } catch {
    console.warn(
      '[DB:RDS] Skipping RDS update: package "pg" is not installed in node_modules. ' +
      'Run "npm install" inside backend/ to install pg and re-run without --skip-db.'
    );
    return 0;
  }

  const Client = pgMod.default?.Client || pgMod.Client;
  const useSsl = !/localhost|127\.0\.0\.1/i.test(dbUrl);
  const client = new Client({
    connectionString: dbUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  let updatedRows = 0;
  await client.connect();

  try {
    for (const { table, columns } of DB_URL_TARGETS) {
      for (const column of columns) {
        const existsRes = await client.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2 LIMIT 1`,
          [table, column]
        );
        if (existsRes.rowCount === 0) {
          console.log(`  [DB:RDS] Skipping ${table}.${column} (not present in schema)`);
          continue;
        }

        const selectRes = await client.query(
          `SELECT id, "${column}" AS val FROM public."${table}" WHERE "${column}" IS NOT NULL`
        );

        for (const row of selectRes.rows) {
          const rewritten = rewriteSupabaseStorageUrlToS3(row.val, { ...s3Config, buckets });
          if (rewritten && rewritten !== row.val) {
            if (!dryRun) {
              await client.query(
                `UPDATE public."${table}" SET "${column}" = $1 WHERE id = $2`,
                [rewritten, row.id]
              );
            }
            updatedRows += 1;
          }
        }
      }
    }
  } finally {
    await client.end();
  }

  return updatedRows;
}

async function main() {
  const opts = parseCliArgs();
  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const awsS3Bucket = String(process.env.AWS_S3_BUCKET || '').trim();
  const awsRegion = String(process.env.AWS_REGION || 'us-east-1').trim();
  const publicBaseUrl = getS3PublicBaseUrl({
    s3Bucket: awsS3Bucket,
    region: awsRegion,
    publicBaseUrl: process.env.AWS_S3_PUBLIC_BASE_URL,
  });
  const rdsUrl = String(process.env.RDS_DATABASE_URL || process.env.TARGET_DATABASE_URL || '').trim();

  if (!supabaseUrl || !serviceKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable.');
  }
  if (!awsS3Bucket) {
    throw new Error('Missing AWS_S3_BUCKET environment variable.');
  }
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    throw new Error('Missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY environment variable.');
  }

  const s3 = new S3Client({
    region: awsRegion,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });

  const stats = {
    listed: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    supabaseDbUpdated: 0,
    rdsDbUpdated: 0,
  };

  console.log(`Starting Supabase Storage -> S3 migration${opts.dryRun ? ' [DRY RUN]' : ''}`);
  console.log(`  Buckets:     ${opts.buckets.join(', ')}`);
  console.log(`  Target S3:   s3://${awsS3Bucket} (${awsRegion})`);
  console.log(`  Public Base: ${publicBaseUrl}`);

  for (const bucket of opts.buckets) {
    console.log(`\nListing bucket: ${bucket}`);
    const objects = await listBucketObjectsRecursive({ supabaseUrl, serviceKey, bucket });
    stats.listed += objects.length;
    console.log(`  Found ${objects.length} object(s) in ${bucket}`);

    for (const obj of objects) {
      const s3Key = buildS3ObjectKey(bucket, obj.objectPath);
      try {
        if (!opts.force) {
          const alreadyExists = await checkS3ObjectExists({
            s3,
            s3Bucket: awsS3Bucket,
            key: s3Key,
            expectedSize: obj.size,
          });
          if (alreadyExists) {
            stats.skipped += 1;
            continue;
          }
        }

        if (opts.dryRun) {
          stats.copied += 1;
          continue;
        }

        const { buffer, contentType: downloadedType } = await downloadObjectToBuffer({
          supabaseUrl,
          serviceKey,
          bucket,
          objectPath: obj.objectPath,
        });

        const contentType = obj.mimetype || downloadedType || inferContentType(obj.objectPath);
        await s3.send(new PutObjectCommand({
          Bucket: awsS3Bucket,
          Key: s3Key,
          Body: buffer,
          ContentType: contentType,
        }));
        stats.copied += 1;
      } catch (err) {
        stats.failed += 1;
        console.error(`  [ERROR] ${s3Key}: ${err?.message || err}`);
      }
    }
  }

  const s3Config = { s3Bucket: awsS3Bucket, region: awsRegion, publicBaseUrl };

  if (!opts.skipDb) {
    console.log('\nUpdating Supabase PostgreSQL URLs...');
    stats.supabaseDbUpdated = await updateSupabasePostgresUrls({
      supabaseUrl,
      serviceKey,
      s3Config,
      buckets: opts.buckets,
      dryRun: opts.dryRun,
    });

    if (rdsUrl) {
      console.log('\nUpdating AWS RDS PostgreSQL URLs...');
      stats.rdsDbUpdated = await updateRdsPostgresUrls({
        dbUrl: rdsUrl,
        s3Config,
        buckets: opts.buckets,
        dryRun: opts.dryRun,
      });
    } else {
      console.log('\n[DB:RDS] Skipping (neither RDS_DATABASE_URL nor TARGET_DATABASE_URL is set).');
    }
  } else {
    console.log('\nSkipping database URL updates (--skip-db).');
  }

  console.log('\n=== Migration Summary ===');
  console.log(`Objects listed:          ${stats.listed}`);
  console.log(`Objects copied:          ${stats.copied}${opts.dryRun ? ' (dry-run)' : ''}`);
  console.log(`Objects skipped:         ${stats.skipped}`);
  console.log(`Objects failed:          ${stats.failed}`);
  console.log(`Supabase DB rows updated:${stats.supabaseDbUpdated}${opts.dryRun ? ' (dry-run)' : ''}`);
  console.log(`RDS DB rows updated:     ${stats.rdsDbUpdated}${opts.dryRun ? ' (dry-run)' : ''}`);

  if (stats.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Fatal migration error: ${err?.message || err}`);
  process.exit(1);
});
