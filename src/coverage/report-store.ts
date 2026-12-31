import type { StorageService, MultipartUpload, UploadResult } from '../services/storage/storage.service.js';
import type { BuildCoverage } from '../services/firestore/firestore.types.js';
import { parseMultipartFormData } from '../utils/multipart.js';
import { readCapped } from '../utils/read-capped.js';
import { logWarn } from '../lib/log.js';
import type { Context } from 'hono';
import type { AppEnv } from '../app.js';
import { normalizeCoverageInput } from './coverage.js';
import {
  CoverageFieldsTooLargeError,
  CoverageJsonError,
  CoverageReportFilter,
  CoverageTooLargeError,
  MAX_CAPTURE_BYTES,
} from './report-filter.js';

/**
 * Largest JSON report accepted. Memory for the scan does not grow with the size (validating the
 * collected fields does, up to MAX_CAPTURE_BYTES of input); this bounds CPU and request time. The edge in front of a Worker has its own request body limit, which may be lower.
 */
export const COVERAGE_MAX_BYTES = 150 * 1024 * 1024;
/** Largest multipart/form-data request: parsing a form holds several copies of it in memory. */
export const COVERAGE_FORM_MAX_BYTES = 16 * 1024 * 1024;

/** Every part but the last has this size (R2 wants equal parts of at least 5 MiB). */
const PART_BYTES = 8 * 1024 * 1024;
/** Input is scanned in slices, so output can be drained between them. */
const SLICE_BYTES = 64 * 1024;

export class CoverageShapeError extends Error {}

export interface StoredCoverage {
  coverage: BuildCoverage;
  fields: unknown;
  bytesIn: number;
  bytesOut: number;
}

/** Collects output into fixed-size parts; starts a chunked upload only once one part is not enough. */
class PartWriter {
  private readonly buffer = new Uint8Array(PART_BYTES);
  private used = 0;
  private parts = 0;
  private upload: MultipartUpload | undefined;
  bytes = 0;

  constructor(private readonly storage: StorageService, private readonly key: string) {}

  async write(data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.length; ) {
      if (this.used === PART_BYTES) await this.sendPart();
      const take = Math.min(PART_BYTES - this.used, data.length - at);
      this.buffer.set(data.subarray(at, at + take), this.used);
      this.used += take;
      this.bytes += take;
      at += take;
    }
  }

  async finish(): Promise<UploadResult> {
    const rest = this.buffer.subarray(0, this.used);
    if (!this.upload) {
      return this.storage.upload(this.key, new Blob([rest]).stream(), 'application/json');
    }
    await this.sendPart();
    return this.upload.complete();
  }

  async abort(): Promise<void> {
    await this.upload?.abort();
  }

  private async sendPart(): Promise<void> {
    if (!this.upload) {
      if (!this.storage.createMultipartUpload) throw new Error('storage cannot upload in parts');
      this.upload = await this.storage.createMultipartUpload(this.key, 'application/json');
    }
    await this.upload.uploadPart(++this.parts, this.buffer.subarray(0, this.used));
    this.used = 0;
  }
}

/**
 * Stream a coverage report into storage without page trees. The scan holds one part, a few input
 * chunks and the collected fields; validation then works on those fields parsed into objects.
 * The object under `key` is left as it was unless the whole body is valid JSON with valid coverage.
 */
export async function storeCoverageReport(
  storage: StorageService,
  key: string,
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<StoredCoverage> {
  const out: Uint8Array[] = [];
  const filter = new CoverageReportFilter((bytes) => out.push(bytes));
  const writer = new PartWriter(storage, key);
  const reader = body?.getReader();
  let bytesIn = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read().catch(() => {
        throw new CoverageJsonError('request body could not be read');
      });
      if (done) break;
      bytesIn += value.byteLength;
      if (bytesIn > maxBytes) throw new CoverageTooLargeError('report too large');
      for (let at = 0; at < value.byteLength; at += SLICE_BYTES) {
        filter.write(value.subarray(at, at + SLICE_BYTES));
        for (const bytes of out) await writer.write(bytes);
        out.length = 0;
      }
    }
    const fields = filter.end();

    // Validate before anything becomes visible; the real URL is only known after the upload.
    let coverage: BuildCoverage;
    try {
      coverage = normalizeCoverageInput(fields, { reportUrl: '' });
    } catch {
      throw new CoverageShapeError('invalid coverage data');
    }
    const { url } = await writer.finish();
    return { coverage: { ...coverage, reportUrl: url }, fields, bytesIn, bytesOut: writer.bytes };
  } catch (error) {
    // Best effort: an upload that is never completed is never visible, and storage expires it.
    await writer.abort().catch(() => undefined);
    await reader?.cancel().catch(() => undefined);
    throw error;
  }
}

export class CoverageFileMissingError extends Error {}

/** A declared or received length above the limit is refused; a form is read whole to find its file. */
export async function coverageRequestBody(
  request: Request,
  contentType: string
): Promise<{ body: ReadableStream<Uint8Array> | null; maxBytes: number }> {
  const isForm = contentType.includes('multipart/form-data');
  const maxBytes = maxBytesFor(contentType);
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) throw new CoverageTooLargeError('report too large');
  if (!isForm) return { body: request.body, maxBytes };

  const bytes = await readCapped(request.body, maxBytes).catch(() => {
    throw new CoverageJsonError('request body could not be read');
  });
  if (!bytes) throw new CoverageTooLargeError('report too large');
  const file = await coverageFileFromForm(bytes, contentType);
  if (file === null) throw new CoverageFileMissingError('no file');
  if (file === undefined) throw new CoverageJsonError('not a form');
  return { body: file.stream(), maxBytes };
}

const maxBytesFor = (contentType: string) =>
  contentType.includes('multipart/form-data') ? COVERAGE_FORM_MAX_BYTES : COVERAGE_MAX_BYTES;

/**
 * Logs why a report is refused and gives the answer; undefined for anything else (a real failure).
 * Each logger call keeps a literal message so it can be checked statically.
 */
export function coverageRefusal(c: Context<AppEnv>, error: unknown, contentType: string) {
  if (error instanceof CoverageFieldsTooLargeError) {
    logWarn(c, 'coverage fields too large', 'coverage_fields_too_large');
    const mib = MAX_CAPTURE_BYTES / (1024 * 1024);
    return { status: 413 as const, error: `Coverage report fields too large. Maximum size is ${mib} MiB` };
  }
  if (error instanceof CoverageTooLargeError) {
    const mib = maxBytesFor(contentType) / (1024 * 1024);
    logWarn(c, 'coverage report too large', 'coverage_too_large');
    return { status: 413 as const, error: `Coverage report too large. Maximum size is ${mib} MiB` };
  }
  if (error instanceof CoverageFileMissingError) {
    logWarn(c, 'no coverage file provided', 'coverage_file_missing');
    return { status: 400 as const, error: 'No coverage file provided' };
  }
  if (error instanceof CoverageJsonError) {
    logWarn(c, 'invalid coverage json', 'coverage_json_invalid');
    return { status: 400 as const, error: 'Invalid coverage JSON' };
  }
  if (error instanceof CoverageShapeError) {
    logWarn(c, 'coverage normalization failed', 'coverage_normalize_failed');
    return { status: 400 as const, error: 'Invalid coverage data' };
  }
  return undefined;
}

/**
 * The report file of a multipart form (field `file` or `coverage`): `null` when the form has none,
 * `undefined` when the body cannot be read as a form.
 */
async function coverageFileFromForm(bytes: Uint8Array, contentType: string): Promise<File | null | undefined> {
  // Only the headers and body matter; the URL is never fetched.
  const url = 'https://form.invalid/';
  const init = { method: 'POST', headers: { 'content-type': contentType }, body: bytes as BodyInit };
  try {
    const form = await new Request(url, init).formData();
    const file = form.get('file') || form.get('coverage');
    return typeof file === 'string' ? undefined : file;
  } catch {
    // The native parser refused it; busboy may still read it.
    try {
      const parsed = await parseMultipartFormData(new Request(url, init));
      return parsed.files.file || parsed.files.coverage || null;
    } catch {
      return undefined;
    }
  }
}
