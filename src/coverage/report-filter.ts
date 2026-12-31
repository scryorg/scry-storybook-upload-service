/**
 * Incremental filter for a JSON coverage report.
 *
 * A report can be far larger than the memory a Worker has, so it is never parsed as a whole. Bytes
 * go in chunk by chunk and come out unchanged, except that the `structure` member of every
 * `execution.stories[]` element (a page tree per story) is left out. On the way through, the few
 * fields the upload route reads are collected and parsed.
 *
 * The grammar accepted is what `JSON.parse` accepts (plus a leading UTF-8 BOM, which the text
 * decoding of a request body already strips), except that nesting deeper than MAX_DEPTH is refused. All structural characters are ASCII, and UTF-8
 * continuation bytes never collide with them, so chunk boundaries may fall anywhere.
 */

export class CoverageJsonError extends Error {}
export class CoverageTooLargeError extends Error {}
/** The collected fields, or a single object key, are above MAX_CAPTURE_BYTES. */
export class CoverageFieldsTooLargeError extends CoverageTooLargeError {}

/** Nesting deeper than this is refused; the stack is a fixed array. */
const MAX_DEPTH = 10_000;
/**
 * Cap on the bytes held for the collected fields (and object keys being matched). It bounds what
 * the scan holds; validating the collected fields parses them into objects, which take more.
 */
export const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

// Container kinds. Only the named ones are looked into.
const OBJ = 1;
const ARR = 2;
const ROOT = 3;
const EXEC = 4;
const GIT = 5;
const STORIES = 6;
const STORY = 7;

// Scanner states.
const VALUE = 0;
const FIRST_VALUE = 1; // after '[': a value or ']'
const FIRST_KEY = 2; // after '{': a key or '}'
const KEY = 3; // after ',' in an object
const COLON = 4;
const AFTER = 5; // after a value
const STRING = 6;
const ESCAPE = 7;
const HEX = 8;
const LITERAL = 9;
// Number states (all >= NUM_MINUS).
const NUM_MINUS = 10;
const NUM_ZERO = 11;
const NUM_INT = 12;
const NUM_DOT = 13;
const NUM_FRAC = 14;
const NUM_E = 15;
const NUM_ESIGN = 16;
const NUM_EXP = 17;

const BOM = [0xef, 0xbb, 0xbf];
const ROOT_FIELDS = new Set(['summary', 'qualityGate', 'generatedAt', 'reportUrl', 'commitSha', 'branch']);
const EXEC_FIELDS = new Set(['executed', 'summary']);
const GIT_FIELDS = new Set(['commitSha', 'branch']);
const COMMA = new Uint8Array([44]);
/** By first byte: t, f, n. */
const LITERALS: Record<number, string> = { 116: 'true', 102: 'false', 110: 'null' };

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

function fail(): never {
  throw new CoverageJsonError('invalid JSON');
}

type Fields = Record<string, unknown>;

const exponent = (c: number) => (c === 101 || c === 69 ? NUM_E : 0);
const digitThen = (c: number, state: number) => (isDigit(c) ? state : 0);

/** For each number state, the state after `c`, or 0 when `c` is not part of the number. */
const NUMBER_STEPS: Record<number, (c: number) => number> = {
  [NUM_MINUS]: (c) => (c === 48 ? NUM_ZERO : digitThen(c, NUM_INT)),
  [NUM_ZERO]: (c) => (c === 46 ? NUM_DOT : exponent(c)),
  [NUM_INT]: (c) => (c === 46 ? NUM_DOT : digitThen(c, NUM_INT) || exponent(c)),
  [NUM_DOT]: (c) => digitThen(c, NUM_FRAC),
  [NUM_FRAC]: (c) => digitThen(c, NUM_FRAC) || exponent(c),
  [NUM_E]: (c) => (c === 43 || c === 45 ? NUM_ESIGN : digitThen(c, NUM_EXP)),
  [NUM_ESIGN]: (c) => digitThen(c, NUM_EXP),
  [NUM_EXP]: (c) => digitThen(c, NUM_EXP),
};

export class CoverageReportFilter {
  /** Root fields the upload route reads; `execution` and `git` hold only their wanted members. */
  private readonly fields: Fields = {};
  private rootIsObject = false;

  private state = VALUE;
  private readonly stack = new Uint8Array(MAX_DEPTH);
  private depth = 0;

  private stringIsKey = false;
  private hexLeft = 0;
  private literal = '';
  private literalAt = 0;
  private bomAt = 0;

  /** Name of the last key read in a ROOT, EXEC, GIT or STORY object. */
  private key = '';
  private keyOpen = false;
  private keyParts: Uint8Array[] = [];
  private keyFrom = 0;
  private storyHasMember = false;

  private capture: { target: Fields; name: string; depth: number } | null = null;
  private captureParts: Uint8Array[] = [];
  private captureFrom = 0;
  /** Bytes held right now: parts of an unfinished key or field, and the collected fields. */
  private heldBytes = 0;
  private readonly fieldSizes = new Map<Fields, Map<string, number>>();

  private emitting = true;
  private emitFrom = 0;
  private chunk: Uint8Array = new Uint8Array(0);

  /** `emit` receives views into the chunk being written; copy them before returning. */
  constructor(private readonly emit: (bytes: Uint8Array) => void) {}

  write(chunk: Uint8Array): void {
    this.chunk = chunk;
    this.emitFrom = 0;
    this.keyFrom = 0;
    this.captureFrom = 0;
    const n = chunk.length;
    let i = this.skipBom(chunk);
    while (i < n) i = this.state === STRING ? this.scanString(chunk, i) : this.step(chunk[i], i);

    if (this.emitting && n > this.emitFrom) this.emit(chunk.subarray(this.emitFrom, n));
    if (this.keyOpen) this.hold(this.keyParts, this.keyFrom, n);
    if (this.capture) this.hold(this.captureParts, this.captureFrom, n);
  }

  /** Fast path over plain string content, then the quote or backslash that ends it. */
  private scanString(chunk: Uint8Array, from: number): number {
    const n = chunk.length;
    let i = from;
    let c = chunk[i];
    while (c !== 34 && c !== 92 && c >= 32) {
      if (++i === n) return n;
      c = chunk[i];
    }
    if (c === 92) this.state = ESCAPE;
    else if (c === 34) this.endString(i + 1);
    else fail();
    return i + 1;
  }

  /** Call after the last chunk. Throws if the document is incomplete. */
  end(): Fields | undefined {
    if (this.state >= NUM_MINUS) {
      this.chunk = new Uint8Array(0);
      this.captureFrom = 0;
      this.endNumber(0);
    }
    if (this.state !== AFTER || this.depth !== 0) fail();
    return this.rootIsObject ? this.fields : undefined;
  }

  private skipBom(chunk: Uint8Array): number {
    let i = 0;
    while (this.bomAt < 3 && i < chunk.length) {
      if (chunk[i] !== BOM[this.bomAt]) {
        if (this.bomAt > 0) fail();
        this.bomAt = 3;
        break;
      }
      this.bomAt++;
      i++;
    }
    this.emitFrom = i;
    return i;
  }

  /** One byte outside plain string content. Returns the next index (the same one to look again). */
  private step(c: number, i: number): number {
    if (this.state >= NUM_MINUS) return this.stepNumber(c, i);
    if (this.state >= ESCAPE) this.stepToken(c, i);
    else if (!isSpace(c)) this.stepStructure(c, i);
    return i + 1;
  }

  /** A byte that is not white space, between tokens. */
  private stepStructure(c: number, i: number): void {
    switch (this.state) {
      case VALUE:
        return this.startValue(c, i);
      case FIRST_VALUE:
        return c === 93 ? this.close(i) : this.startValue(c, i);
      case COLON:
        if (c !== 58) fail();
        this.state = VALUE;
        return;
      case AFTER:
        return this.afterValue(c, i);
      default: // FIRST_KEY or KEY
        if (c === 34) return this.startKey(i);
        if (c !== 125 || this.state !== FIRST_KEY) fail();
        this.close(i);
    }
  }

  /** A byte inside an escape or a literal. */
  private stepToken(c: number, i: number): void {
    if (this.state === ESCAPE) {
      if (c === 117) {
        this.state = HEX;
        this.hexLeft = 4;
      } else if ('"\\/bfnrt'.includes(String.fromCharCode(c))) this.state = STRING;
      else fail();
    } else if (this.state === HEX) {
      if (!isHex(c)) fail();
      if (--this.hexLeft === 0) this.state = STRING;
    } else {
      if (c !== this.literal.charCodeAt(this.literalAt)) fail();
      if (++this.literalAt === this.literal.length) this.endValue(i + 1);
    }
  }

  private stepNumber(c: number, i: number): number {
    const next = NUMBER_STEPS[this.state](c);
    if (next === 0) {
      this.endNumber(i);
      return i; // this byte belongs to what follows the number
    }
    this.state = next;
    return i + 1;
  }

  private endNumber(end: number): void {
    const s = this.state;
    if (s !== NUM_ZERO && s !== NUM_INT && s !== NUM_FRAC && s !== NUM_EXP) fail();
    this.endValue(end);
  }

  private startValue(c: number, i: number): void {
    const parent = this.depth === 0 ? 0 : this.stack[this.depth - 1];
    this.startWantedMember(parent, i);
    if (c === 123) return this.open(this.objectKind(parent), FIRST_KEY, i);
    if (c === 91) return this.open(parent === EXEC && this.key === 'stories' ? STORIES : ARR, FIRST_VALUE, i);
    this.startScalar(c);
  }

  private startWantedMember(parent: number, i: number): void {
    if (parent === ROOT) this.startRootMember(i);
    else if (parent === EXEC && EXEC_FIELDS.has(this.key)) this.startCapture(this.fields.execution as Fields, i);
    else if (parent === GIT && GIT_FIELDS.has(this.key)) this.startCapture(this.fields.git as Fields, i);
  }

  private startScalar(c: number): void {
    if (c === 34) {
      this.stringIsKey = false;
      this.state = STRING;
    } else if (c === 45) this.state = NUM_MINUS;
    else if (c === 48) this.state = NUM_ZERO;
    else if (isDigit(c)) this.state = NUM_INT;
    else if (c in LITERALS) {
      this.literal = LITERALS[c];
      this.literalAt = 1;
      this.state = LITERAL;
    } else fail();
  }

  private startRootMember(i: number): void {
    // A repeated key replaces the earlier value, as in JSON.parse.
    if (this.key === 'execution') this.forget('execution');
    else if (this.key === 'git') this.forget('git');
    else if (ROOT_FIELDS.has(this.key)) this.startCapture(this.fields, i);
  }

  private objectKind(parent: number): number {
    if (this.depth === 0) {
      this.rootIsObject = true;
      return ROOT;
    }
    if (parent === ROOT && this.key === 'execution') {
      this.fields.execution = {};
      return EXEC;
    }
    if (parent === ROOT && this.key === 'git') {
      this.fields.git = {};
      return GIT;
    }
    if (parent === STORIES) {
      this.storyHasMember = false;
      return STORY;
    }
    return OBJ;
  }

  private open(kind: number, state: number, i: number): void {
    if (this.depth === MAX_DEPTH) fail();
    this.stack[this.depth++] = kind;
    this.state = state;
    // A story's members are written one by one, once their key is known.
    if (kind === STORY) this.stopEmitting(i + 1);
  }

  private close(i: number): void {
    if (this.stack[this.depth - 1] === STORY) this.resumeEmitting(i);
    this.depth--;
    this.endValue(i + 1);
  }

  private afterValue(c: number, i: number): void {
    if (this.depth === 0) fail();
    const kind = this.stack[this.depth - 1];
    const inArray = kind === ARR || kind === STORIES;
    if (c === 44) this.state = inArray ? VALUE : KEY;
    else if (c === (inArray ? 93 : 125)) this.close(i);
    else fail();
  }

  private startKey(i: number): void {
    this.stringIsKey = true;
    this.state = STRING;
    const kind = this.stack[this.depth - 1];
    if (kind === ROOT || kind === EXEC || kind === GIT || kind === STORY) {
      this.keyOpen = true;
      this.keyFrom = i;
    }
  }

  private endString(end: number): void {
    if (!this.stringIsKey) return this.endValue(end);
    this.state = COLON;
    if (!this.keyOpen) return;
    this.keyOpen = false;
    const raw = this.take(this.keyParts, this.keyFrom, end);
    this.keyParts = [];
    this.key = JSON.parse(new TextDecoder().decode(raw)) as string;
    this.heldBytes -= raw.length;
    if (this.stack[this.depth - 1] === STORY && this.key !== 'structure') {
      if (this.storyHasMember) this.emit(COMMA);
      this.storyHasMember = true;
      this.emit(raw);
      this.resumeEmitting(end);
    }
  }

  private endValue(end: number): void {
    this.state = AFTER;
    const capture = this.capture;
    if (capture && capture.depth === this.depth) {
      const raw = this.take(this.captureParts, this.captureFrom, end);
      this.captureParts = [];
      this.capture = null;
      capture.target[capture.name] = JSON.parse(new TextDecoder().decode(raw));
      this.sizesOf(capture.target).set(capture.name, raw.length);
    }
    if (this.depth > 0 && this.stack[this.depth - 1] === STORY) this.stopEmitting(end);
  }

  private startCapture(target: Fields, i: number): void {
    this.release(target, this.key); // a repeated key replaces the earlier value
    this.capture = { target, name: this.key, depth: this.depth };
    this.captureFrom = i;
  }

  private sizesOf(target: Fields): Map<string, number> {
    let sizes = this.fieldSizes.get(target);
    if (!sizes) {
      sizes = new Map();
      this.fieldSizes.set(target, sizes);
    }
    return sizes;
  }

  private release(target: Fields, name: string): void {
    const sizes = this.sizesOf(target);
    this.heldBytes -= sizes.get(name) ?? 0;
    sizes.delete(name);
    delete target[name];
  }

  /** Drop `execution` or `git` together with the members collected from it. */
  private forget(name: 'execution' | 'git'): void {
    const group = this.fields[name] as Fields | undefined;
    if (!group) return;
    for (const member of [...this.sizesOf(group).keys()]) this.release(group, member);
    this.fieldSizes.delete(group);
    delete this.fields[name];
  }

  private stopEmitting(at: number): void {
    if (this.emitting && at > this.emitFrom) this.emit(this.chunk.subarray(this.emitFrom, at));
    this.emitting = false;
  }

  private resumeEmitting(at: number): void {
    if (this.emitting) return;
    this.emitting = true;
    this.emitFrom = at;
  }

  private hold(parts: Uint8Array[], from: number, to: number): void {
    if (to <= from) return;
    this.heldBytes += to - from;
    if (this.heldBytes > MAX_CAPTURE_BYTES) throw new CoverageFieldsTooLargeError('summary fields too large');
    parts.push(this.chunk.slice(from, to));
  }

  private take(parts: Uint8Array[], from: number, to: number): Uint8Array {
    this.hold(parts, from, to);
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}
