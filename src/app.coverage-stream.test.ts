import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { app, type AppEnv } from './app.js';
import { MockStorageService } from './services/storage/storage.mock.js';
import type { FirestoreService } from './services/firestore/firestore.service.js';

const KEY = 'demo/v1/coverage-report.json';
const OLD = '{"old":true}';
const HEAD = JSON.stringify({
  generatedAt: '2026-01-01T00:00:00Z',
  qualityGate: { passed: true, checks: [] },
}).slice(0, -1);
const SUMMARY = '"summary":{"componentCoverage":1,"propCoverage":2,"variantCoverage":3,"passRate":4,"totalComponents":5,"componentsWithStories":6,"failingStories":0}';
const storyJson = (i: number) => JSON.stringify({ storyId: `s${i}`, note: 'n'.repeat(4000), structure: { tree: 't'.repeat(100) } });

/** A report of about `mib` MiB after the page trees are removed, as separate chunks. */
function reportChunks(mib: number, { summary = true } = {}): string[] {
  const stories = Math.ceil((mib * 1024 * 1024) / 4000);
  const chunks = [`${HEAD}${summary ? ',' + SUMMARY : ''},"execution":{"executed":true,"summary":{"total":2},"stories":[`];
  for (let i = 0; i < stories; i++) chunks.push((i ? ',' : '') + storyJson(i));
  chunks.push(']}}');
  return chunks;
}

async function setup() {
  const storage = new MockStorageService();
  await storage.upload(KEY, Buffer.from(OLD), 'application/json');
  const updateBuildCoverage = vi.fn(async () => undefined);
  const firestore = {
    getBuildByVersion: vi.fn(async () => ({ id: 'build-1' })),
    updateBuildCoverage,
    updateBuild: vi.fn(),
    getBuild: vi.fn(),
  } as unknown as FirestoreService;
  const server = new Hono<AppEnv>();
  server.use('*', async (c, next) => {
    c.set('storage', storage);
    c.set('firestore', firestore);
    await next();
  });
  server.route('/', app);
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    server.request('/upload/demo/v1/coverage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      duplex: 'half',
    } as RequestInit);
  const stored = async () => new Response((await storage.getObjectStream(KEY)) as ReadableStream).text();
  return { storage, updateBuildCoverage, post, stored };
}

function streamOf(chunks: string[], after?: (controller: ReadableStreamDefaultController<Uint8Array>) => void | Promise<void>) {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < chunks.length) return controller.enqueue(encoder.encode(chunks[i++]));
      if (after) await after(controller);
      else controller.close();
    },
  });
}

/** Watches the chunked upload, when the storage has one. */
function spyMultipart(storage: MockStorageService, partFails = false) {
  const seen = { parts: 0, aborted: 0, completed: 0, firstPart: () => {} };
  const s = storage as unknown as { createMultipartUpload?: (k: string, t: string) => Promise<Record<string, (...a: unknown[]) => Promise<unknown>>> };
  const original = s.createMultipartUpload?.bind(storage);
  if (!original) return seen;
  s.createMultipartUpload = async (k, t) => {
    const upload = await original(k, t);
    return {
      uploadPart: async (...a) => {
        seen.parts++;
        if (partFails) throw new Error('part refused');
        await upload.uploadPart(...a);
        seen.firstPart();
      },
      complete: async () => {
        seen.completed++;
        return upload.complete();
      },
      abort: async () => {
        seen.aborted++;
        await upload.abort();
      },
    };
  };
  return seen;
}

describe('POST /upload/:project/:version/coverage, large reports', () => {
  it('writes to storage before the request body has ended', async () => {
    const { storage, post, stored } = await setup();
    const seen = spyMultipart(storage);
    let receivedEarly = false;
    const arrived = new Promise<void>((resolve) => {
      seen.firstPart = () => {
        receivedEarly = true;
        resolve();
      };
    });
    const chunks = reportChunks(20);
    const tail = chunks.pop() as string;
    const res = await post(
      streamOf(chunks, async (controller) => {
        await Promise.race([arrived, new Promise((r) => setTimeout(r, 3000))]);
        controller.enqueue(new TextEncoder().encode(tail));
        controller.close();
      })
    );
    expect(res.status).toBe(201);
    expect(receivedEarly).toBe(true);
    expect(seen.completed).toBe(1);
    const report = JSON.parse(await stored());
    expect(report.execution.stories.length).toBeGreaterThan(5000);
    expect(report.execution.stories[0]).toEqual({ storyId: 's0', note: 'n'.repeat(4000) });
  });

  it('stores a small report without page trees and records the same coverage', async () => {
    const { post, stored, updateBuildCoverage } = await setup();
    const res = await post(reportChunks(0.01).join(''));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { coverageUrl: string; buildId: string };
    expect(body.coverageUrl).toContain(KEY);
    expect(await stored()).not.toContain('structure');
    expect(updateBuildCoverage).toHaveBeenCalledWith('demo', 'build-1', expect.objectContaining({
      reportUrl: body.coverageUrl,
      generatedAt: '2026-01-01T00:00:00Z',
      execution: { total: 2 },
    }));
  });

  const refused: [string, () => BodyInit, number, string][] = [
    ['a truncated body', () => streamOf(reportChunks(20).slice(0, -1)), 400, 'Invalid coverage JSON'],
    ['malformed JSON after a large prefix', () => streamOf([...reportChunks(20), '}']), 400, 'Invalid coverage JSON'],
    ['a large report without a summary', () => streamOf(reportChunks(20, { summary: false })), 400, 'Invalid coverage data'],
    ['a small report without a summary', () => reportChunks(0.01, { summary: false }).join(''), 400, 'Invalid coverage data'],
    ['a client that disconnects', () => streamOf(reportChunks(20).slice(0, -1), (c) => c.error(new Error('gone'))), 400, 'Invalid coverage JSON'],
  ];
  it.each(refused)('keeps the stored report for %s', async (_name, body, status, error) => {
    const { storage, post, stored, updateBuildCoverage } = await setup();
    const seen = spyMultipart(storage);
    const res = await post(body());
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error });
    expect(await stored()).toBe(OLD);
    expect(updateBuildCoverage).not.toHaveBeenCalled();
    expect(seen.completed).toBe(0);
    expect(seen.aborted).toBe(seen.parts > 0 ? 1 : 0);
  });

  it('aborts and records nothing when a part cannot be stored', async () => {
    const { storage, post, stored, updateBuildCoverage } = await setup();
    const seen = spyMultipart(storage, true);
    const res = await post(streamOf(reportChunks(20)));
    expect(res.status).toBe(500);
    expect(seen.aborted).toBe(1);
    expect(await stored()).toBe(OLD);
    expect(updateBuildCoverage).not.toHaveBeenCalled();
  });

  it('sends parts of one size, apart from the last', async () => {
    const { storage, post } = await setup();
    const sizes: number[] = [];
    const create = storage.createMultipartUpload.bind(storage);
    vi.spyOn(storage, 'createMultipartUpload').mockImplementation(async (key, contentType) => {
      const upload = await create(key, contentType);
      return {
        ...upload,
        uploadPart: (partNumber, bytes) => {
          sizes.push(bytes.byteLength);
          return upload.uploadPart(partNumber, bytes);
        },
      };
    });
    expect((await post(streamOf(reportChunks(20)))).status).toBe(201);
    expect(sizes.length).toBeGreaterThan(2);
    expect(new Set(sizes.slice(0, -1))).toEqual(new Set([8 * 1024 * 1024]));
    expect(sizes.at(-1)).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('names the field limit, not the report limit, when the fields are too large', async () => {
    const { post, stored } = await setup();
    const res = await post(JSON.stringify({ summary: 'x'.repeat(5 * 1024 * 1024) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'Coverage report fields too large. Maximum size is 4 MiB' });
    expect(await stored()).toBe(OLD);
  });

  it('answers 413 from the declared length, before reading', async () => {
    const { post, stored } = await setup();
    const res = await post('{}', { 'content-length': String(300 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(await stored()).toBe(OLD);
  });

  it('answers 413 once a body without a declared length passes the limit', async () => {
    const { storage, post, stored } = await setup();
    const seen = spyMultipart(storage);
    const pad = ' '.repeat(1024 * 1024);
    const res = await post(streamOf(['{"a":"', ...Array<string>(170).fill(pad), '"}']));
    expect(res.status).toBe(413);
    expect(seen.completed).toBe(0);
    expect(await stored()).toBe(OLD);
  }, 60000);

  const form = (text: string) => {
    const data = new FormData();
    data.append('file', new File([text], 'coverage-report.json', { type: 'application/json' }));
    return data;
  };
  const multipart = async (text: string) => {
    const request = new Request('http://localhost/', { method: 'POST', body: form(text) });
    return { body: await request.arrayBuffer(), type: request.headers.get('content-type') as string };
  };

  it('still accepts a form upload, without page trees', async () => {
    const { post, stored } = await setup();
    const { body, type } = await multipart(reportChunks(0.01).join(''));
    const res = await post(body, { 'content-type': type });
    expect(res.status).toBe(201);
    expect(await stored()).not.toContain('structure');
  });

  it('answers 413 for a form upload too large to hold in memory', async () => {
    const { post, stored } = await setup();
    const { body, type } = await multipart(reportChunks(22).join(''));
    const res = await post(body, { 'content-type': type });
    expect(res.status).toBe(413);
    expect(await stored()).toBe(OLD);
  });
});
