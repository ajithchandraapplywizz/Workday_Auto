import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MIGRATION_BUCKETS,
  buildS3ObjectKey,
  getS3PublicBaseUrl,
  buildS3PublicUrl,
  extractSupabaseStorageTarget,
  rewriteSupabaseStorageUrlToS3,
} from '../lib/s3Storage.mjs';

describe('s3Storage helpers (offline)', () => {
  const s3Opts = {
    s3Bucket: 'workday-auto-assets',
    region: 'us-east-1',
  };

  it('builds canonical S3 object keys without leading slashes', () => {
    assert.equal(
      buildS3ObjectKey('submitted-applications', 'AWL-1_acme_123.png'),
      'submitted-applications/AWL-1_acme_123.png'
    );
    assert.equal(
      buildS3ObjectKey('/client-resumes/', '/nested/AWL-1.pdf'),
      'client-resumes/nested/AWL-1.pdf'
    );
    assert.throws(() => buildS3ObjectKey('', 'foo.png'), /bucket is required/);
    assert.throws(() => buildS3ObjectKey('client-resumes', ''), /objectPath is required/);
  });

  it('generates S3 public base URLs and full object URLs', () => {
    assert.equal(
      getS3PublicBaseUrl(s3Opts),
      'https://workday-auto-assets.s3.us-east-1.amazonaws.com'
    );
    assert.equal(
      getS3PublicBaseUrl({ publicBaseUrl: 'https://cdn.applywizz.com/' }),
      'https://cdn.applywizz.com'
    );

    assert.equal(
      buildS3PublicUrl({
        ...s3Opts,
        bucket: 'client-resumes',
        objectPath: 'AWL-1.pdf',
      }),
      'https://workday-auto-assets.s3.us-east-1.amazonaws.com/client-resumes/AWL-1.pdf'
    );

    assert.equal(
      buildS3PublicUrl({
        publicBaseUrl: 'https://cdn.applywizz.com/',
        bucket: 'failed-applications',
        objectPath: 'folder/error shot.png',
      }),
      'https://cdn.applywizz.com/failed-applications/folder/error%20shot.png'
    );
  });

  it('extracts bucket and objectPath from Supabase Storage URLs and relative paths', () => {
    assert.deepEqual(
      extractSupabaseStorageTarget(
        'https://yuppxmwrztbirsnzgfjh.supabase.co/storage/v1/object/public/submitted-applications/AWL-1_task.png'
      ),
      { bucket: 'submitted-applications', objectPath: 'AWL-1_task.png' }
    );

    assert.deepEqual(
      extractSupabaseStorageTarget(
        'https://yuppxmwrztbirsnzgfjh.supabase.co/storage/v1/object/sign/client-resumes/AWL-2/resume.pdf?token=abc'
      ),
      { bucket: 'client-resumes', objectPath: 'AWL-2/resume.pdf' }
    );

    assert.deepEqual(
      extractSupabaseStorageTarget('failed-applications/bar.png'),
      { bucket: 'failed-applications', objectPath: 'bar.png' }
    );

    assert.equal(
      extractSupabaseStorageTarget('https://workday-auto-assets.s3.us-east-1.amazonaws.com/submitted-applications/foo.png'),
      null
    );
    assert.equal(
      extractSupabaseStorageTarget('other-bucket/foo.png', DEFAULT_MIGRATION_BUCKETS),
      null
    );
  });

  it('rewrites Supabase Storage URLs and relative paths to S3 public URLs without altering non-matching URLs', () => {
    const supabaseUrl =
      'https://yuppxmwrztbirsnzgfjh.supabase.co/storage/v1/object/public/submitted-applications/AWL-10_acme_99.png';
    assert.equal(
      rewriteSupabaseStorageUrlToS3(supabaseUrl, s3Opts),
      'https://workday-auto-assets.s3.us-east-1.amazonaws.com/submitted-applications/AWL-10_acme_99.png'
    );

    assert.equal(
      rewriteSupabaseStorageUrlToS3('client-resumes/AWL-10.pdf', s3Opts),
      'https://workday-auto-assets.s3.us-east-1.amazonaws.com/client-resumes/AWL-10.pdf'
    );

    const alreadyS3 = 'https://workday-auto-assets.s3.us-east-1.amazonaws.com/submitted-applications/AWL-10_acme_99.png';
    assert.equal(rewriteSupabaseStorageUrlToS3(alreadyS3, s3Opts), alreadyS3);

    const externalUrl = 'https://www.apply-wizz.me/resumes/AWL-10.pdf';
    assert.equal(rewriteSupabaseStorageUrlToS3(externalUrl, s3Opts), externalUrl);

    assert.equal(rewriteSupabaseStorageUrlToS3(null, s3Opts), null);
  });
});
