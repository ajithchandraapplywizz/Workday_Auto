/**
 * s3Storage.mjs — AWS S3 Key-Building, Public URL Generation & In-Memory Upload Adapter
 * ====================================================================================
 * Strictly uses in-memory Buffers (zero local disk writes).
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

export function buildS3ObjectKey(bucket, objectPath) {
  const cleanBucket = trimSlashes(bucket);
  const cleanPath = String(objectPath || '').trim().replace(/^\/+/, '');
  if (!cleanBucket) throw new Error('bucket is required to build an S3 object key');
  if (!cleanPath) throw new Error('objectPath is required to build an S3 object key');
  return `${cleanBucket}/${cleanPath}`;
}

export function getS3PublicBaseUrl({ s3Bucket, region = 'ap-south-1', publicBaseUrl } = {}) {
  const explicitBase = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (explicitBase) return explicitBase;
  const cleanBucket = String(s3Bucket || '').trim();
  const cleanRegion = String(region || 'ap-south-1').trim() || 'ap-south-1';
  if (!cleanBucket) {
    throw new Error('Either publicBaseUrl or s3Bucket is required to build an S3 public URL');
  }
  return `https://${cleanBucket}.s3.${cleanRegion}.amazonaws.com`;
}

export function buildS3PublicUrl({
  bucket,
  objectPath,
  key,
  s3Bucket,
  region = 'ap-south-1',
  publicBaseUrl,
} = {}) {
  const baseUrl = getS3PublicBaseUrl({ s3Bucket, region, publicBaseUrl });
  const objectKey = key
    ? String(key).trim().replace(/^\/+/, '')
    : buildS3ObjectKey(bucket, objectPath);
  return `${baseUrl}/${encodeObjectKeySegments(objectKey)}`;
}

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

export function isS3Configured() {
  const { bucket, accessKeyId, secretAccessKey } = getS3Env();
  return Boolean(bucket && accessKeyId && secretAccessKey);
}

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

export async function ensureS3BucketPublic(bucketName = getS3Env().bucket) {
  const client = getS3Client();
  if (!client || !bucketName) return false;
  const { region } = getS3Env();
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucketName }));
  } catch {
    await client.send(new CreateBucketCommand({
      Bucket: bucketName,
      ...(region && region !== 'us-east-1'
        ? { CreateBucketConfiguration: { LocationConstraint: region } }
        : {}),
    }));
  }
  try {
    await client.send(new PutPublicAccessBlockCommand({
      Bucket: bucketName,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: false,
        IgnorePublicAcls: false,
        BlockPublicPolicy: false,
        RestrictPublicBuckets: false,
      },
    }));
  } catch {}
  try {
    const policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'PublicReadGetObject',
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: `arn:aws:s3:::${bucketName}/*`,
        },
      ],
    });
    await client.send(new PutBucketPolicyCommand({ Bucket: bucketName, Policy: policy }));
  } catch {}
  return true;
}

export async function uploadToS3(bucketFolder, objectPath, buffer, contentType = 'application/octet-stream') {
  const client = getS3Client();
  if (!client) {
    throw new Error('AWS S3 is not configured');
  }
  const { bucket, region, publicBaseUrl } = getS3Env();
  const key = buildS3ObjectKey(bucketFolder, objectPath);
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
  }));

  return buildS3PublicUrl({
    key,
    s3Bucket: bucket,
    region,
    publicBaseUrl,
  });
}

export async function headS3Object(bucketFolder, objectPath) {
  const client = getS3Client();
  if (!client) return false;
  const { bucket } = getS3Env();
  const key = buildS3ObjectKey(bucketFolder, objectPath);
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}
