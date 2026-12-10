import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { awsObjectGrantRead, buildPutObjectInput, buildUploadUrlInput } from './index.js';

describe('AWS store object ACL', () => {
  it('does not GrantRead AllUsers for a public file in a private container', () => {
    assert.equal(
      awsObjectGrantRead({ fileIsPublic: true, containerIsPublic: false }),
      undefined,
    );
    assert.equal(
      buildPutObjectInput('bucket', 'key', 'body', { fileIsPublic: true }).GrantRead,
      undefined,
    );
  });

  it('does not GrantRead AllUsers when only the file is public', () => {
    assert.equal(awsObjectGrantRead({ fileIsPublic: true }), undefined);
  });

  it('grants AllUsers read only when the container is public', () => {
    assert.equal(
      awsObjectGrantRead({ fileIsPublic: true, containerIsPublic: true }),
      'uri="http://acs.amazonaws.com/groups/global/AllUsers"',
    );
    assert.equal(
      buildPutObjectInput('bucket', 'key', 'body', {
        fileIsPublic: true,
        containerIsPublic: true,
      }).GrantRead,
      'uri="http://acs.amazonaws.com/groups/global/AllUsers"',
    );
  });
});

describe('AWS upload URL', () => {
  it('signs the declared size as the content length', () => {
    assert.deepEqual(buildUploadUrlInput('bucket', 'key', 12), {
      Bucket: 'bucket',
      Key: 'key',
      ContentLength: 12,
    });
    assert.deepEqual(buildUploadUrlInput('bucket', 'key'), {
      Bucket: 'bucket',
      Key: 'key',
    });
  });

  it('presigns content-length as a signed header', async () => {
    const client = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    });
    const url = await getSignedUrl(
      client,
      new PutObjectCommand(buildUploadUrlInput('bucket', 'key', 12)),
      { expiresIn: 60 },
    );
    const signed = new URL(url).searchParams.get('X-Amz-SignedHeaders') ?? '';
    assert.ok(signed.split(';').includes('content-length'), signed);
  });
});
