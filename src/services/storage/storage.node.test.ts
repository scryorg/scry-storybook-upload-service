import { describe, it, expect, vi } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';
import { R2S3StorageService } from './storage.node';

const config = { accountId: 'a', accessKeyId: 'b', secretAccessKey: 'c', bucketName: 'bucket' };

/** The service with `S3Client.send` stubbed; `sent` lists each command's name and input. */
function service() {
  const sent: [string, Record<string, unknown>][] = [];
  vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    sent.push([command.constructor.name, command.input]);
    return { UploadId: 'upload-1', ETag: `etag-${String(command.input.PartNumber)}`, VersionId: 'v9' };
  }) as never);
  return { storage: new R2S3StorageService(config), sent };
}

const target = { Bucket: 'bucket', Key: 'p/v/report.json' };

describe('R2S3StorageService multipart upload (Node)', () => {
  it('creates, uploads each part and completes with the parts in order', async () => {
    const { storage, sent } = service();
    const upload = await storage.createMultipartUpload('p/v/report.json', 'application/json');
    await upload.uploadPart(1, new Uint8Array([1]));
    await upload.uploadPart(2, new Uint8Array([2]));
    const result = await upload.complete();

    expect(sent.map(([name]) => name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'UploadPartCommand',
      'CompleteMultipartUploadCommand',
    ]);
    expect(sent[0][1]).toEqual({ ...target, ContentType: 'application/json' });
    expect(sent[2][1]).toEqual({ ...target, UploadId: 'upload-1', PartNumber: 2, Body: new Uint8Array([2]) });
    expect(sent[3][1]).toEqual({
      ...target,
      UploadId: 'upload-1',
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: 'etag-1' }, { PartNumber: 2, ETag: 'etag-2' }] },
    });
    expect(result).toMatchObject({ path: 'p/v/report.json', versionId: 'v9' });
  });

  it('aborts the upload it created', async () => {
    const { storage, sent } = service();
    const upload = await storage.createMultipartUpload('p/v/report.json', 'application/json');
    await upload.abort();
    expect(sent[1]).toEqual(['AbortMultipartUploadCommand', { ...target, UploadId: 'upload-1' }]);
  });
});
