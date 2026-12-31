import { describe, it, expect } from 'vitest';
import { CoverageFieldsTooLargeError, CoverageJsonError, CoverageReportFilter, MAX_CAPTURE_BYTES } from './report-filter.js';

// Seeded so a failure can be replayed.
let seed = 1;
const rand = () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};
const int = (n: number) => Math.floor(rand() * n);
const pick = <T>(items: T[]): T => items[int(items.length)];

const WORDS = ['structure', 'execution', 'stories', 'git', 'summary', 'a', 'q"uote', 'back\\slash', 'é 漢 😀', 'line\nbreak', '', '}],{["', '__proto__x'];
const ws = () => (rand() < 0.7 ? '' : pick([' ', '\n', '\t', '\r\n  ']));

function str(s: string): string {
  // Sometimes spell characters as \u escapes, including inside keys such as "structure".
  if (rand() < 0.85) return JSON.stringify(s);
  const escaped = (i: number) => '\\u' + s.charCodeAt(i).toString(16).padStart(4, '0');
  const spell = (i: number) => (rand() < 0.3 ? escaped(i) : JSON.stringify(s[i]).slice(1, -1));
  const spelled = [...Array(s.length).keys()].map(spell).join('');
  return `"${spelled}"`;
}

function scalar(): string {
  return pick(['0', '-0', '12', '-3.5e+10', '1E-2', '123456789012345678', 'true', 'false', 'null', str(pick(WORDS)), str(pick(WORDS).repeat(int(20)))]);
}

function value(depth: number): string {
  if (depth > 4 || rand() < 0.4) return scalar();
  if (rand() < 0.5) return arr(int(4), () => value(depth + 1));
  return obj(Array.from({ length: int(5) }, () => [pick(WORDS), () => value(depth + 1)]));
}

const arr = (n: number, item: () => string) => `[${ws()}${Array.from({ length: n }, () => item() + ws()).join(',' + ws())}]`;
const obj = (members: [string, () => string][]) => {
  const member = ([k, v]: [string, () => string]) => `${str(k)}${ws()}:${ws()}${v()}${ws()}`;
  return `{${ws()}${members.map(member).join(',' + ws())}}`;
};

const shuffled = <T>(items: T[]) => items.map((v) => [rand(), v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
const some = <T>(items: T[]) => shuffled(items.filter(() => rand() < 0.8));

function story(): string {
  if (rand() < 0.1) return value(1);
  return obj(shuffled([
    ...some<[string, () => string]>([['storyId', scalar], ['structure', () => value(1)], ['extra', () => value(1)]]),
    ...(rand() < 0.2 ? [['structure', () => value(2)] as [string, () => string]] : []),
  ]));
}

function report(): string {
  const stories = () => (rand() < 0.9 ? arr(int(5), story) : value(1));
  const execution = () => (rand() < 0.9
    ? obj(some<[string, () => string]>([['executed', scalar], ['summary', () => value(1)], ['stories', stories], ['structure', () => value(2)], ['stories', stories]]))
    : value(1));
  const git = () => (rand() < 0.8 ? obj(some<[string, () => string]>([['commitSha', scalar], ['branch', scalar], ['other', () => value(1)]])) : value(1));
  return ws() + obj(some<[string, () => string]>([
    ['summary', () => value(1)], ['qualityGate', () => value(1)], ['generatedAt', scalar], ['reportUrl', scalar], ['commitSha', scalar], ['branch', scalar],
    ['git', git], ['execution', execution], ['structure', () => value(2)], ['components', () => value(0)],
    ...(rand() < 0.2 ? [['execution', execution] as [string, () => string], ['git', git] as [string, () => string]] : []),
  ])) + ws();
}

function run(input: Uint8Array, maxChunk: number) {
  const out: Uint8Array[] = [];
  const filter = new CoverageReportFilter((bytes) => out.push(bytes.slice()));
  for (let i = 0; i < input.length; ) {
    const size = 1 + int(maxChunk);
    filter.write(input.subarray(i, i + size));
    i += size;
  }
  const fields = filter.end();
  return { text: new TextDecoder().decode(Buffer.concat(out)), fields };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function expected(input: any) {
  const isObject = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (isObject(input) && isObject(input.execution) && Array.isArray(input.execution.stories)) {
    for (const s of input.execution.stories) if (isObject(s)) delete s.structure;
  }
  return input;
}

function expectedFields(input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const isObject = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
  const only = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));
  return {
    ...only(input, ['summary', 'qualityGate', 'generatedAt', 'reportUrl', 'commitSha', 'branch']),
    ...(isObject(input.execution) ? { execution: only(input.execution, ['executed', 'summary']) } : {}),
    ...(isObject(input.git) ? { git: only(input.git, ['commitSha', 'branch']) } : {}),
  };
}

function check(text: string, maxChunk: number) {
  const result = run(new TextEncoder().encode(text), maxChunk);
  const want = expected(JSON.parse(text.replace(/^\uFEFF/, '')));
  expect(JSON.parse(result.text), text).toEqual(want);
  expect(result.fields, text).toEqual(expectedFields(want));
}

describe('CoverageReportFilter', () => {
  it('matches JSON.parse minus execution.stories[].structure for generated reports and random chunk splits', () => {
    seed = 1;
    for (let i = 0; i < 4000; i++) check(rand() < 0.85 ? report() : value(0), pick([1, 3, 17, 1000]));
  });

  it('drops structure wherever it sits in a story, and only there', () => {
    const cases = [
      '{"execution":{"stories":[{"structure":{}}]}}',
      '{"execution":{"stories":[{"structure":1,"a":2}]}}',
      '{"execution":{"stories":[{"a":1,"structure":[1,[2]],"b":2}]}}',
      '{"execution":{"stories":[{"a":1,"structure":"x"}]}}',
      '{"execution":{"stories":[{"a":1,"structure":true},{"structure":-1.5e3},{},[],3,{"structure":null}]}}',
      '{"execution":{"stories":[{"\\u0073tructure":{"a":1},"note":"structure"}]}}',
      '{"structure":1,"execution":{"structure":2,"stories":{"structure":3}},"stories":[{"structure":4}]}',
      '{"execution":{"stories":[[{"structure":1}]]},"other":{"execution":{"stories":[{"structure":2}]}}}',
      '\uFEFF { "execution" : { "stories" : [ { "structure" : 1 , "a" : 2 } ] } } ',
      '{"execution":{"stories":[]}}',
      '{"deep":' + '['.repeat(500) + ']'.repeat(500) + '}',
      '{"execution":{"stories":[{"structure":' + '{"c":['.repeat(500) + ']}'.repeat(500) + '}]}}',
      '-12.5e-3',
      '0',
      '"é 漢 😀"',
    ];
    for (const text of cases) for (const size of [1, 2, 5, 100_000]) check(text, size);
  });

  it('accepts and refuses exactly what JSON.parse does, under random byte damage', () => {
    seed = 7;
    const alphabet = [...'{}[]",:\\ 0123456789.eE+-tfnulrsa\n\t', '\u0000', '\u001f', 'é', '\uFEFF'];
    const fixed = ['', ' ', '{', '}', '{}x', '{}{}', '[1,]', '{"a":1,}', '{,}', '01', '1.', '.5', '+1', '- 1', '1e', 'tru', 'truex', 'nul', '"\\x"', '"\\u12g4"', '"a\nb"', "{'a':1}", '{"a" 1}', '{"a":}', '[1 2]', 'NaN', '{"execution":{"stories":[{"structure":01}]}}', '{"execution":{"stories":[{"structure":"\n"}]}}', '{"execution":{"stories":[{"structure":1,}]}}'];
    const attempt = (bytes: Uint8Array) => {
      const text = new TextDecoder().decode(bytes);
      let valid = true;
      try {
        JSON.parse(text);
      } catch {
        valid = false;
      }
      let accepted = true;
      try {
        run(bytes, pick([1, 7, 1000]));
      } catch (error) {
        expect((error as Error).message).toBe('invalid JSON');
        accepted = false;
      }
      expect(accepted, JSON.stringify(text)).toBe(valid);
    };
    for (const text of fixed) attempt(new TextEncoder().encode(text));
    for (let i = 0; i < 6000; i++) {
      let bytes = [...new TextEncoder().encode(rand() < 0.7 ? report() : value(0))];
      for (let k = 0; k <= int(3); k++) {
        const at = int(bytes.length + 1);
        const kind = int(4);
        if (kind === 0) bytes.splice(at, 1);
        else if (kind === 1) bytes.splice(at, 0, ...new TextEncoder().encode(pick(alphabet)));
        else if (kind === 2) bytes[at] = int(256);
        else bytes = bytes.slice(0, at);
      }
      attempt(Uint8Array.from(bytes));
    }
  });
});

describe('CoverageReportFilter limits', () => {
  const filter = (text: string) => run(new TextEncoder().encode(text), 65_536);

  it('accepts many small stories: released key bytes do not count against the field cap', () => {
    const stories = Array.from({ length: 60_000 }, (_, i) => ({ storyId: `story-${i}`, componentName: 'Button', storyName: 'Primary', status: 'passed', renderTimeMs: 1, interactionPassed: true, structure: { n: i } }));
    const report = { summary: { passRate: 1 }, execution: { executed: true, stories } };
    const result = filter(JSON.stringify(report));
    const kept = stories.map((story) => ({ ...story, structure: undefined }));
    expect(JSON.parse(result.text)).toStrictEqual(JSON.parse(JSON.stringify({ ...report, execution: { executed: true, stories: kept } })));
    expect(result.fields).toEqual({ summary: { passRate: 1 }, execution: { executed: true } });
  });

  it('counts a replaced captured field once', () => {
    const big = `"${'x'.repeat(1_500_000)}"`;
    const repeat = (member: string) => Array<string>(5).fill(member).join(',');
    const branch = '"git":{"branch":' + big + '}';
    const text = '{' + repeat('"summary":' + big) + ',' + repeat(branch) + '}';
    expect(() => filter(text)).not.toThrow();
  });

  it('keeps no bookkeeping for groups that a repeated key replaced', () => {
    const tracked = (repeats: number) => {
      const subject = new CoverageReportFilter(() => undefined);
      const members = '"execution":{},"git":{},"execution":{"executed":true},"git":{"branch":"b"},'.repeat(repeats);
      subject.write(new TextEncoder().encode(`{${members}"end":0}`));
      return (subject as unknown as { fieldSizes: Map<unknown, unknown> }).fieldSizes.size;
    };
    expect(tracked(1_000)).toBe(tracked(1));
  });

  it('refuses a captured field above the cap', () => {
    const text = JSON.stringify({ summary: 'x'.repeat(MAX_CAPTURE_BYTES) });
    expect(() => filter(text)).toThrow(CoverageFieldsTooLargeError);
  });

  it('refuses captured fields that are above the cap together', () => {
    const half = 'x'.repeat(MAX_CAPTURE_BYTES / 2);
    expect(() => filter(JSON.stringify({ summary: half, qualityGate: half }))).toThrow(CoverageFieldsTooLargeError);
  });

  it('accepts nesting up to 10,000 and refuses one level more', () => {
    const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
    expect(() => filter(nested(10_000))).not.toThrow();
    expect(() => filter(nested(10_001))).toThrow(CoverageJsonError);
  });
});
