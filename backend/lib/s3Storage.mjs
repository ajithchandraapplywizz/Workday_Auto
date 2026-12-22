/**
 * Pure AWS S3 key-building, public URL generation, and Supabase-to-S3 URL rewrite helpers,
 * plus the AWS S3 runtime storage adapter (strictly in-memory buffers, zero local screenshots).
 */

import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutPublicAccessBlockCommand,
  PutBucketPolicyCommand,
} from '@aws-sdk/client-s3';

export const DEFAULT_MIGRATION_BUCKETS = Object.freeze([
  'client-resumes',
  'submitted-applications',
  'failed-applications',
]);

function trimSlashes(value) {
  return String(value || '').trim().replace(/^\/+|\/+$/g, '');
}

function encodeObjectKeySegments(key) {
  return String(key || '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      try {
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join('/');
}

/**
 * Builds the canonical S3 object key `<bucket>/<objectPath>`.
 */
export function buildS3ObjectKey(bucket, objectPath) {
  const cleanBucket = trimSlashes(bucket);
  const cleanPath = String(objectPath || '').trim().replace(/^\/+/, '');
  if (!cleanBucket) {
    throw new Error('bucket is required to build an S3 object key');
  }
  if (!cleanPath) {
    throw new Error('objectPath is required to build an S3 object key');
  }
  return `${cleanBucket}/${cleanPath}`;
}

/**
 * Builds the S3 public base URL (without trailing slash) from either `publicBaseUrl`
 * or `s3Bucket` + `region`.
 */
export function getS3PublicBaseUrl({ s3Bucket, region = 'us-east-1', publicBaseUrl } = {}) {
  const explicitBase = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (explicitBase) {
    return explicitBase;
  }
  const cleanBucket = String(s3Bucket || '').trim();
  const cleanRegion = String(region || 'us-east-1').trim() || 'us-east-1';
  if (!cleanBucket) {
    throw new Error('Either publicBaseUrl or s3Bucket is required to build an S3 public URL');
  }
  return `https://${cleanBucket}.s3.${cleanRegion}.amazonaws.com`;
}

/**
 * Generates a fully-qualified S3 public URL for a bucket + objectPath (or pre-built key).
 */
export function buildS3PublicUrl({
  bucket,
  objectPath,
  key,
  s3Bucket,
  region = 'us-east-1',
  publicBaseUrl,
} = {}) {
  const baseUrl = getS3PublicBaseUrl({ s3Bucket, region, publicBaseUrl });
  const objectKey = key
    ? String(key).trim().replace(/^\/+/, '')
    : buildS3ObjectKey(bucket, objectPath);
  return `${baseUrl}/${encodeObjectKeySegments(objectKey)}`;
}

/**
 * Extracts `{ bucket, objectPath }` from a Supabase Storage URL or a relative `<bucket>/<path>` string.
 * Returns `null` if the input is not a matching Supabase Storage URL or allowed relative path.
 */
export function extractSupabaseStorageTarget(rawUrl, allowedBuckets = DEFAULT_MIGRATION_BUCKETS) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined' || trimmed.startsWith('data:')) {
    return null;
  }

  const bucketSet = Array.isArray(allowedBuckets) && allowedBuckets.length > 0
    ? new Set(allowedBuckets.map((b) => String(b).trim()).filter(Boolean))
    : null;

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const match = parsed.pathname.match(
      /^\/storage\/v1\/object\/(?:(?:public|sign|authenticated)\/)?([^/]+)\/(.+)$/
    );
    if (!match) return null;
    const bucket = decodeURIComponent(match[1]);
    const objectPath = match[2].replace(/^\/+/, '');
    if (!objectPath) return null;
    if (bucketSet && !bucketSet.has(bucket)) return null;
    return { bucket, objectPath };
  }

  const cleanRelative = trimmed.replace(/^\/+/, '');
  const slashIdx = cleanRelative.indexOf('/');
  if (slashIdx <= 0) return null;
  const bucket = cleanRelative.slice(0, slashIdx);
  const objectPath = cleanRelative.slice(slashIdx + 1).replace(/^\/+/, '');
  if (!objectPath) return null;
  if (bucketSet && !bucketSet.has(bucket)) return null;
  return { bucket, objectPath };
}

/**
 * Rewrites a Supabase Storage URL or relative `<bucket>/<path>` into an S3 public URL.
 * Non-matching URLs (already S3, external URLs, empty/null) are returned unchanged.
 */
export function rewriteSupabaseStorageUrlToS3(
  rawUrl,
  {
    s3Bucket,
    region = 'us-east-1',
    publicBaseUrl,
    buckets = DEFAULT_MIGRATION_BUCKETS,
  } = {}
) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;

  const baseUrl = getS3PublicBaseUrl({ s3Bucket, region, publicBaseUrl });
  if (trimmed.startsWith(`${baseUrl}/`)) {
    return trimmed;
  }

  const target = extractSupabaseStorageTarget(trimmed, buckets);
  if (!target) {
    return rawUrl;
  }

  return buildS3PublicUrl({
    bucket: target.bucket,
    objectPath: target.objectPath,
    s3Bucket,
    region,
    publicBaseUrl: baseUrl,
  });
}

export const S3_FOLDER_PREFIXES = {
  'client-resumes': 'client-resumes/',
  'submitted-applications': 'submitted-applications/',
  'failed-applications': 'failed-applications/',
};

let cachedClient = null;
let cachedClientKey = '';

export function getS3Env() {
  const bucket = String(process.env.AWS_S3_BUCKET || '').trim();
  const region = String(process.env.AWS_REGION || 'ap-south-1').trim() || 'ap-south-1';
  const accessKeyId = String(process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const publicBaseUrl = String(process.env.AWS_S3_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  return { bucket, region, accessKeyId, secretAccessKey, publicBaseUrl };
}

/**
 * Returns true when required AWS S3 environment variables are present.
 * @returns {boolean}
 */
export function isS3Configured() {
  const { bucket, accessKeyId, secretAccessKey } = getS3Env();
  return Boolean(bucket && accessKeyId && secretAccessKey);
}

/**
 * Returns a cached S3Client configured from environment variables, or null if unconfigured.
 * @returns {S3Client|null}
 */
export function getS3Client() {
  if (!isS3Configured()) return null;
  const { region, accessKeyId, secretAccessKey } = getS3Env();
  const cacheKey = `${region}|${accessKeyId}|${secretAccessKey}`;
  if (cachedClient && cachedClientKey === cacheKey) {
    return cachedClient;
  }
  cachedClient = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
  });
  cachedClientKey = cacheKey;
  return cachedClient;
}

/**
 * Builds a sanitized S3 object key under the mapped folder prefix.
 * @param {string} folder
 * @param {string} filename
 * @returns {string}
 */
export function buildS3Key(folder, filename) {
  const cleanFolder = trimSlashes(folder);
  const prefix = S3_FOLDER_PREFIXES[cleanFolder] || (cleanFolder ? `${cleanFolder}/` : '');
  let cleanFilename = String(filename || '')
    .replace(/["'\\]/g, '')
    .replace(/^\/+/, '');
  if (prefix && cleanFilename.startsWith(prefix)) {
    cleanFilename = cleanFilename.slice(prefix.length);
  }
  cleanFilename = cleanFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${prefix}${cleanFilename}`;
}

/**
 * Resolves the public HTTPS URL for an S3 object.
 * @param {string} folder
 * @param {string} filename
 * @returns {string|null}
 */
export function getS3PublicUrl(folder, filename) {
  const { bucket, region, publicBaseUrl } = getS3Env();
  const key = buildS3Key(folder, filename);
  if (!key) return null;
  if (publicBaseUrl) {
    return `${publicBaseUrl}/${key}`;
  }
  if (!bucket) return null;
  return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

/**
 * Uploads an in-memory Buffer/Uint8Array to S3 and returns its public URL (or null on failure).
 * Never writes to local disk.
 * @param {string} folder
 * @param {string} filename
 * @param {Buffer|Uint8Array} buffer
 * @param {string} [contentType='image/png']
 * @returns {Promise<string|null>}
 */
export async function uploadToS3(folder, filename, buffer, contentType = 'image/png') {
  if (!isS3Configured() || !buffer) return null;
  const client = getS3Client();
  if (!client) return null;

  const { bucket } = getS3Env();
  const key = buildS3Key(folder, filename);
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }));
    return getS3PublicUrl(folder, filename);
  } catch (err) {
    console.warn(`[S3 Storage] Upload to ${bucket}/${key} failed: ${err.message}`);
    return null;
  }
}

/**
 * Checks if an object exists in S3 and returns metadata, or null if not found/unconfigured.
 * @param {string} folder
 * @param {string} filename
 * @returns {Promise<{exists: boolean, key: string, contentLength?: number, contentType?: string, lastModified?: Date, etag?: string}|null>}
 */
export async function headS3Object(folder, filename) {
  if (!isS3Configured()) return null;
  const client = getS3Client();
  if (!client) return null;

  const { bucket } = getS3Env();
  const key = buildS3Key(folder, filename);

  try {
    const res = await client.send(new HeadObjectCommand({
      Bucket: bucket,
      Key: key,
    }));
    return {
      exists: true,
      key,
      contentLength: res.ContentLength,
      contentType: res.ContentType,
      lastModified: res.LastModified,
      etag: res.ETag,
    };
  } catch (err) {
    const code = err?.$metadata?.httpStatusCode;
    if (code === 404 || err?.name === 'NotFound' || err?.Code === 'NotFound') {
      return null;
    }
    console.warn(`[S3 Storage] HeadObject ${bucket}/${key} failed: ${err.message}`);
    return null;
  }
}

/**
 * Ensures the target S3 bucket exists and has public-read object access configured.
 * Safe no-op if credentials are missing or IAM permissions disallow bucket policy changes.
 * @param {string} [bucketName]
 * @param {string} [region]
 * @returns {Promise<boolean>}
 */
export async function ensureS3BucketPublic(bucketName, region) {
  const env = getS3Env();
  const targetBucket = String(bucketName || env.bucket || '').trim();
  const targetRegion = String(region || env.region || 'ap-south-1').trim() || 'ap-south-1';

  if (!targetBucket || !env.accessKeyId || !env.secretAccessKey) {
    return false;
  }

  const client = new S3Client({
    region: targetRegion,
    credentials: {
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
    },
  });

  try {
    try {
      await client.send(new HeadBucketCommand({ Bucket: targetBucket }));
    } catch (headErr) {
      const status = headErr?.$metadata?.httpStatusCode;
      if (status === 404 || headErr?.name === 'NotFound') {
        const createParams = { Bucket: targetBucket };
        if (targetRegion !== 'us-east-1') {
          createParams.CreateBucketConfiguration = { LocationConstraint: targetRegion };
        }
        await client.send(new CreateBucketCommand(createParams));
      } else {
        throw headErr;
      }
    }

    await client.send(new PutPublicAccessBlockCommand({
      Bucket: targetBucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: false,
        IgnorePublicAcls: false,
        BlockPublicPolicy: false,
        RestrictPublicBuckets: false,
      },
    }));

    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'PublicReadGetObject',
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: `arn:aws:s3:::${targetBucket}/*`,
        },
      ],
    };

    await client.send(new PutBucketPolicyCommand({
      Bucket: targetBucket,
      Policy: JSON.stringify(policy),
    }));

    return true;
  } catch (err) {
    console.warn(`[S3 Storage] ensureS3BucketPublic(${targetBucket}) notice: ${err.message}`);
    return false;
  }
}
