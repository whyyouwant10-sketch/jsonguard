import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface GuardOptions {
  schema?: object;
  extraction?: "fenced-first" | "balanced-first" | "strict";
  maxInputChars?: number;
  maxDepth?: number;
  maxCandidates?: number;
  repair?: RepairOptions;
  schemaValidator?: SchemaValidator;
}

export interface RepairOptions {
  enabled: true;
  rejectDuplicateKeys?: boolean;
  normalizeUnicode?: boolean;
  removeBom?: boolean;
  allowTrailingCommas?: boolean;
  allowComments?: boolean;
  duplicateKeyPolicy?: "error" | "first" | "last";
}

export interface GuardResult {
  ok: boolean;
  input: string;
  candidate?: SourceSpan;
  originalValue?: JsonValue;
  value?: JsonValue;
  repaired: boolean;
  duplicateKeys: DuplicateKey[];
  issues: Issue[];
  schema?: SchemaReport;
  repairLog: RepairEntry[];
}

export interface SourceSpan {
  start: number;
  end: number;
  source: "fence" | "balanced";
  language?: string;
  text: string;
}

export interface DuplicateKey {
  key: string;
  occurrences: Array<{ start: number; end: number }>;
  jsonPointer: string;
}

export interface Issue {
  code:
    | "INPUT_TOO_LARGE"
    | "NO_JSON_CANDIDATE"
    | "AMBIGUOUS_JSON"
    | "MALFORMED_JSON"
    | "DUPLICATE_KEY"
    | "SCHEMA_INVALID"
    | "REPAIR_NOT_ALLOWED"
    | "REPAIR_FAILED"
    | "LIMIT_EXCEEDED";
  severity: "error" | "warning";
  message: string;
  start?: number;
  end?: number;
  jsonPointer?: string;
  details?: Record<string, unknown>;
}

export interface SchemaReport {
  valid: boolean;
  dialect?: string;
  errors: Array<{
    keyword: string;
    instancePath: string;
    schemaPath: string;
    message: string;
    params?: Record<string, unknown>;
  }>;
}

export interface RepairEntry {
  id: string;
  kind: "remove-bom" | "strip-comment" | "remove-trailing-comma" | "normalize-unicode" | "duplicate-key-policy";
  start?: number;
  end?: number;
  jsonPointer?: string;
  before: string;
  after: string;
  reason: string;
}

export interface SchemaValidator {
  validate(schema: object, value: JsonValue): SchemaReport;
}

type Candidate = SourceSpan;
type DuplicatePolicy = "error" | "first" | "last";

interface ParseResult {
  value: JsonValue;
  duplicateKeys: DuplicateKey[];
}

interface ParseFailure {
  position: number;
  message: string;
  limit?: boolean;
}

interface Attempt {
  candidate: Candidate;
  raw?: ParseResult;
  parsed?: ParseResult;
  parseFailure?: ParseFailure;
  repairFailure?: string;
  log: Omit<RepairEntry, "id">[];
  transformedText?: string;
}

const DEFAULTS = { maxInputChars: 1_000_000, maxDepth: 100, maxCandidates: 32 };
const HARD_LIMITS = { maxInputChars: 20_000_000, maxDepth: 1_000, maxCandidates: 1_000 };

function issue(code: Issue["code"], message: string, extra: Partial<Issue> = {}): Issue {
  return { code, severity: "error", message, ...extra };
}

function pointerToken(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function pointerChild(pointer: string, token: string): string {
  return `${pointer}/${pointerToken(token)}`;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

class JsonParseError extends Error {
  readonly failure: ParseFailure;
  constructor(failure: ParseFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

class DuplicateAwareParser {
  private readonly text: string;
  private readonly baseOffset: number;
  private readonly maxDepth: number;
  private readonly duplicatePolicy: DuplicatePolicy;
  private position = 0;
  private readonly duplicates = new Map<string, DuplicateKey>();

  constructor(text: string, baseOffset: number, maxDepth: number, duplicatePolicy: DuplicatePolicy) {
    this.text = text;
    this.baseOffset = baseOffset;
    this.maxDepth = maxDepth;
    this.duplicatePolicy = duplicatePolicy;
  }

  parse(): ParseResult {
    this.skipWhitespace();
    const value = this.parseValue("", 0);
    this.skipWhitespace();
    if (this.position !== this.text.length) this.fail("Unexpected characters after JSON value");
    return { value, duplicateKeys: [...this.duplicates.values()] };
  }

  private fail(message: string, limit = false): never {
    throw new JsonParseError({ position: this.baseOffset + this.position, message, limit });
  }

  private skipWhitespace(): void {
    while (this.position < this.text.length && /[\u0020\u0009\u000a\u000d]/.test(this.text[this.position]!)) {
      this.position += 1;
    }
  }

  private parseValue(pointer: string, depth: number): JsonValue {
    if (depth > this.maxDepth) this.fail(`Maximum JSON depth ${this.maxDepth} exceeded`, true);
    const char = this.text[this.position];
    if (char === "{") return this.parseObject(pointer, depth);
    if (char === "[") return this.parseArray(pointer, depth);
    if (char === '"') return this.parseString();
    if (char === "t" && this.text.startsWith("true", this.position)) {
      this.position += 4;
      return true;
    }
    if (char === "f" && this.text.startsWith("false", this.position)) {
      this.position += 5;
      return false;
    }
    if (char === "n" && this.text.startsWith("null", this.position)) {
      this.position += 4;
      return null;
    }
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) return this.parseNumber();
    this.fail("Expected a JSON value");
  }

  private parseObject(pointer: string, depth: number): JsonValue {
    this.position += 1;
    const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    const occurrences = new Map<string, Array<{ start: number; end: number }>>();
    let closed = false;
    this.skipWhitespace();
    if (this.text[this.position] === "}") {
      this.position += 1;
      return result;
    }
    while (this.position < this.text.length) {
      this.skipWhitespace();
      if (this.text[this.position] !== '"') this.fail("Object member name must be a JSON string");
      const keyStart = this.baseOffset + this.position;
      const key = this.parseString();
      const keyEnd = this.baseOffset + this.position;
      const list = occurrences.get(key) ?? [];
      list.push({ start: keyStart, end: keyEnd });
      occurrences.set(key, list);
      this.skipWhitespace();
      if (this.text[this.position] !== ":") this.fail("Expected ':' after object member name");
      this.position += 1;
      this.skipWhitespace();
      const child = pointerChild(pointer, key);
      const value = this.parseValue(child, depth + 1);
      if (!Object.prototype.hasOwnProperty.call(result, key) || this.duplicatePolicy === "last") result[key] = value;
      this.skipWhitespace();
      const next = this.text[this.position];
      if (next === "}") {
        this.position += 1;
        closed = true;
        break;
      }
      if (next !== ",") this.fail("Expected ',' or '}' after object member");
      this.position += 1;
      this.skipWhitespace();
      if (this.text[this.position] === "}") this.fail("Trailing comma is not valid JSON");
    }
    if (!closed) this.fail("Unterminated JSON object");
    for (const [key, ranges] of occurrences) {
      if (ranges.length > 1) {
        this.duplicates.set(`${pointer}\u0000${key}`, { key, occurrences: ranges, jsonPointer: pointer });
      }
    }
    return result;
  }

  private parseArray(pointer: string, depth: number): JsonValue {
    this.position += 1;
    const result: JsonValue[] = [];
    let closed = false;
    this.skipWhitespace();
    if (this.text[this.position] === "]") {
      this.position += 1;
      return result;
    }
    while (this.position < this.text.length) {
      this.skipWhitespace();
      result.push(this.parseValue(pointerChild(pointer, String(result.length)), depth + 1));
      this.skipWhitespace();
      const next = this.text[this.position];
      if (next === "]") {
        this.position += 1;
        closed = true;
        break;
      }
      if (next !== ",") this.fail("Expected ',' or ']' after array value");
      this.position += 1;
      this.skipWhitespace();
      if (this.text[this.position] === "]") this.fail("Trailing comma is not valid JSON");
    }
    if (!closed) this.fail("Unterminated JSON array");
    return result;
  }

  private parseString(): string {
    const start = this.position;
    this.position += 1;
    while (this.position < this.text.length) {
      const code = this.text.charCodeAt(this.position);
      if (code < 0x20) this.fail("Unescaped control character in JSON string");
      if (this.text[this.position] === "\\") {
        this.position += 1;
        if (this.position >= this.text.length) this.fail("Unterminated JSON escape");
        if (this.text[this.position] === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(this.text.slice(this.position + 1, this.position + 5))) this.fail("Invalid Unicode escape");
          this.position += 5;
        } else if (!/["\\/bfnrt]/.test(this.text[this.position]!)) {
          this.fail("Invalid JSON escape");
        } else {
          this.position += 1;
        }
      } else if (this.text[this.position] === '"') {
        this.position += 1;
        const literal = this.text.slice(start, this.position);
        let value: string;
        try {
          value = JSON.parse(literal) as string;
        } catch {
          this.fail("Invalid JSON string");
        }
        if (hasUnpairedSurrogate(value)) this.fail("Unpaired surrogate in JSON string");
        return value;
      } else {
        this.position += 1;
      }
    }
    this.fail("Unterminated JSON string");
  }

  private parseNumber(): number {
    const start = this.position;
    const match = this.text.slice(start).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u);
    if (!match) this.fail("Invalid JSON number");
    this.position += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.fail("JSON number must be finite");
    return value;
  }
}

function parseJson(text: string, baseOffset: number, maxDepth: number, duplicatePolicy: DuplicatePolicy): ParseResult {
  return new DuplicateAwareParser(text, baseOffset, maxDepth, duplicatePolicy).parse();
}

interface IndexedChar {
  char: string;
  offset: number;
}

function transformRepairSource(text: string, baseOffset: number, options: RepairOptions): { text: string; log: Omit<RepairEntry, "id">[] } {
  let chars: IndexedChar[] = [];
  let utf16Offset = 0;
  for (const char of text) {
    chars.push({ char, offset: utf16Offset });
    utf16Offset += char.length;
  }
  const log: Omit<RepairEntry, "id">[] = [];
  if (options.allowComments) {
    const kept: IndexedChar[] = [];
    let i = 0;
    let inString = false;
    let escaped = false;
    while (i < chars.length) {
      const char = chars[i]!.char;
      if (inString) {
        kept.push(chars[i]!);
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        i += 1;
        continue;
      }
      if (char === '"') {
        inString = true;
        kept.push(chars[i]!);
        i += 1;
        continue;
      }
      const next = chars[i + 1]?.char;
      if (char === "/" && next === "/") {
        const start = i;
        i += 2;
        while (i < chars.length && chars[i]!.char !== "\n" && chars[i]!.char !== "\r") i += 1;
        const last = chars[i - 1] ?? chars[start]!;
        log.push({ kind: "strip-comment", start: baseOffset + chars[start]!.offset, end: baseOffset + last.offset + last.char.length, before: chars.slice(start, i).map((item) => item.char).join(""), after: "", reason: "Comment removal was explicitly enabled." });
        continue;
      }
      if (char === "/" && next === "*") {
        const start = i;
        i += 2;
        let closed = false;
        while (i < chars.length) {
          if (chars[i]!.char === "*" && chars[i + 1]?.char === "/") {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) throw new JsonParseError({ position: baseOffset + chars[start]!.offset, message: "Unterminated comment" });
        const last = chars[i - 1]!;
        log.push({ kind: "strip-comment", start: baseOffset + chars[start]!.offset, end: baseOffset + last.offset + last.char.length, before: chars.slice(start, i).map((item) => item.char).join(""), after: "", reason: "Comment removal was explicitly enabled." });
        continue;
      }
      kept.push(chars[i]!);
      i += 1;
    }
    chars = kept;
  }
  if (options.allowTrailingCommas) {
    const kept: IndexedChar[] = [];
    let inString = false;
    let escaped = false;
    for (let i = 0; i < chars.length; i += 1) {
      const item = chars[i]!;
      if (inString) {
        kept.push(item);
        if (escaped) escaped = false;
        else if (item.char === "\\") escaped = true;
        else if (item.char === '"') inString = false;
        continue;
      }
      if (item.char === '"') {
        inString = true;
        kept.push(item);
        continue;
      }
      if (item.char === ",") {
        let next = i + 1;
        while (next < chars.length && /[\u0020\u0009\u000a\u000d]/.test(chars[next]!.char)) next += 1;
        if (chars[next]?.char === "]" || chars[next]?.char === "}") {
          log.push({ kind: "remove-trailing-comma", start: baseOffset + item.offset, end: baseOffset + item.offset + 1, before: ",", after: "", reason: "Trailing comma was explicitly enabled." });
          continue;
        }
      }
      kept.push(item);
    }
    chars = kept;
  }
  return { text: chars.map((item) => item.char).join(""), log };
}

function normalizeValue(value: JsonValue, pointer: string, log: Omit<RepairEntry, "id">[], duplicatePolicy: DuplicatePolicy, collisions: DuplicateKey[]): JsonValue {
  if (typeof value === "string") {
    const after = value.normalize("NFC");
    if (after !== value) log.push({ kind: "normalize-unicode", jsonPointer: pointer, before: value, after, reason: "Unicode NFC normalization was explicitly enabled." });
    return after;
  }
  if (Array.isArray(value)) return value.map((item, index) => normalizeValue(item, pointerChild(pointer, String(index)), log, duplicatePolicy, collisions));
  if (value !== null && typeof value === "object") {
    const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const [key, child] of Object.entries(value)) {
      const normalizedKey = key.normalize("NFC");
      if (normalizedKey !== key) log.push({ kind: "normalize-unicode", jsonPointer: pointer, before: key, after: normalizedKey, reason: "Unicode NFC normalization was explicitly enabled." });
      const childValue = normalizeValue(child, pointerChild(pointer, normalizedKey), log, duplicatePolicy, collisions);
      if (Object.prototype.hasOwnProperty.call(result, normalizedKey)) {
        collisions.push({ key: normalizedKey, occurrences: [{ start: -1, end: -1 }, { start: -1, end: -1 }], jsonPointer: pointer });
        if (duplicatePolicy === "first" || duplicatePolicy === "last") log.push({ kind: "duplicate-key-policy", jsonPointer: pointer, before: normalizedKey, after: "", reason: `Duplicate key policy '${duplicatePolicy}' was explicitly enabled after Unicode normalization.` });
        if (duplicatePolicy === "first") continue;
      }
      result[normalizedKey] = childValue;
    }
    return result;
  }
  return value;
}

function makeRepairLog(entries: Omit<RepairEntry, "id">[]): RepairEntry[] {
  return entries.map((entry, index) => ({ id: `repair-${String(index + 1).padStart(3, "0")}`, ...entry }));
}

function scanBalanced(text: string, allowComments: boolean, maxDepth: number, maxCandidates: number): { candidates: Candidate[]; limit?: Issue } {
  const candidates: Candidate[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char !== "{" && char !== "[") {
      i += 1;
      continue;
    }
    const start = i;
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    let comment: "line" | "block" | undefined;
    let closed = false;
    for (; i < text.length; i += 1) {
      const current = text[i]!;
      const next = text[i + 1];
      if (comment === "line") {
        if (current === "\n" || current === "\r") comment = undefined;
        continue;
      }
      if (comment === "block") {
        if (current === "*" && next === "/") {
          comment = undefined;
          i += 1;
        }
        continue;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (current === "\\") escaped = true;
        else if (current === '"') inString = false;
        continue;
      }
      if (current === '"') {
        inString = true;
        continue;
      }
      if (allowComments && current === "/" && next === "/") {
        comment = "line";
        i += 1;
        continue;
      }
      if (allowComments && current === "/" && next === "*") {
        comment = "block";
        i += 1;
        continue;
      }
      if (current === "{" || current === "[") {
        stack.push(current);
        if (stack.length > maxDepth) return { candidates, limit: issue("LIMIT_EXCEEDED", `Maximum JSON depth ${maxDepth} exceeded`, { start, end: i + 1 }) };
      } else if (current === "}" || current === "]") {
        const expected = current === "}" ? "{" : "[";
        if (stack.at(-1) !== expected) break;
        stack.pop();
        if (stack.length === 0) {
          const end = i + 1;
          candidates.push({ start, end, source: "balanced", text: text.slice(start, end) });
          if (candidates.length > maxCandidates) return { candidates, limit: issue("LIMIT_EXCEEDED", `Maximum candidate count ${maxCandidates} exceeded`) };
          i = end - 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) i = start + 1;
    else i += 1;
  }
  return { candidates };
}

interface FenceScan {
  recognized: Candidate[];
  unknown: Candidate[];
  anyFence: boolean;
  limit?: Issue;
}

function scanFences(text: string, maxCandidates: number): FenceScan {
  const recognized: Candidate[] = [];
  const unknown: Candidate[] = [];
  let cursor = 0;
  let anyFence = false;
  while (cursor < text.length) {
    const opening = text.indexOf("```", cursor);
    if (opening < 0) break;
    const lineStart = text.lastIndexOf("\n", opening - 1) + 1;
    if (text.slice(lineStart, opening).trim() !== "") {
      cursor = opening + 3;
      continue;
    }
    anyFence = true;
    const openingEnd = text.indexOf("\n", opening + 3);
    if (openingEnd < 0) break;
    const tag = text.slice(opening + 3, openingEnd).trim();
    const close = /^\s*```[ \t]*(?:\r?\n|$)/mu;
    close.lastIndex = openingEnd + 1;
    const tail = text.slice(openingEnd + 1);
    const match = close.exec(tail);
    if (!match || match.index === undefined) break;
    const contentStart = openingEnd + 1;
    const contentEnd = contentStart + match.index;
    const raw = text.slice(contentStart, contentEnd);
    const left = raw.search(/\S/u);
    const right = raw.search(/\s*$/u);
    const start = left < 0 ? contentStart : contentStart + left;
    const end = left < 0 ? contentStart : contentStart + right;
    const candidate: Candidate = { start, end, source: "fence", language: tag || undefined, text: text.slice(start, end) };
    const normalizedTag = tag.toLowerCase();
    if (normalizedTag === "" || normalizedTag === "json" || normalizedTag === "jsonc") recognized.push(candidate);
    else unknown.push(candidate);
    if (recognized.length + unknown.length > maxCandidates) return { recognized, unknown, anyFence, limit: issue("LIMIT_EXCEEDED", `Maximum candidate count ${maxCandidates} exceeded`) };
    cursor = contentStart + match.index + match[0].length;
  }
  return { recognized, unknown, anyFence };
}

function candidateWithoutText(candidate: Candidate): SourceSpan {
  return { ...candidate };
}

function schemaReport(schema: object, value: JsonValue, validator?: SchemaValidator): { report: SchemaReport; configurationError?: string } {
  if (validator) {
    try {
      return { report: validator.validate(schema, value) };
    } catch (error) {
      return { report: { valid: false, dialect: "2020-12", errors: [{ keyword: "configuration", instancePath: "", schemaPath: "", message: error instanceof Error ? error.message : String(error) }] }, configurationError: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false, addUsedSchema: false });
    const validate = ajv.compile(schema);
    const valid = validate(value);
    return {
      report: {
        valid: Boolean(valid),
        dialect: "2020-12",
        errors: (validate.errors ?? []).map((error: ErrorObject) => ({ keyword: error.keyword, instancePath: error.instancePath ?? "", schemaPath: error.schemaPath, message: error.message ?? "Schema validation failed", params: error.params as Record<string, unknown> }))
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { report: { valid: false, dialect: "2020-12", errors: [{ keyword: "configuration", instancePath: "", schemaPath: "", message }] }, configurationError: message };
  }
}

function normalizedOptions(options: GuardOptions): Required<Pick<GuardOptions, "extraction" | "maxInputChars" | "maxDepth" | "maxCandidates">> & GuardOptions {
  const result = {
    ...options,
    extraction: options.extraction ?? "fenced-first",
    maxInputChars: options.maxInputChars ?? DEFAULTS.maxInputChars,
    maxDepth: options.maxDepth ?? DEFAULTS.maxDepth,
    maxCandidates: options.maxCandidates ?? DEFAULTS.maxCandidates
  };
  if (!Number.isSafeInteger(result.maxInputChars) || result.maxInputChars < 1 || result.maxInputChars > HARD_LIMITS.maxInputChars) throw new TypeError("maxInputChars is outside the supported range");
  if (!Number.isSafeInteger(result.maxDepth) || result.maxDepth < 1 || result.maxDepth > HARD_LIMITS.maxDepth) throw new TypeError("maxDepth is outside the supported range");
  if (!Number.isSafeInteger(result.maxCandidates) || result.maxCandidates < 1 || result.maxCandidates > HARD_LIMITS.maxCandidates) throw new TypeError("maxCandidates is outside the supported range");
  return result;
}

function parseAttempt(candidate: Candidate, options: ReturnType<typeof normalizedOptions>, duplicatePolicy: DuplicatePolicy): Attempt {
  const attempt: Attempt = { candidate, log: [] };
  try {
    attempt.raw = parseJson(candidate.text, candidate.start, options.maxDepth, "last");
    attempt.parsed = parseJson(candidate.text, candidate.start, options.maxDepth, duplicatePolicy);
    return attempt;
  } catch (error) {
    if (!(error instanceof JsonParseError)) throw error;
    attempt.parseFailure = error.failure;
    const repair = options.repair;
    if (!repair?.enabled || (!repair.allowComments && !repair.allowTrailingCommas)) return attempt;
    try {
      const transformed = transformRepairSource(candidate.text, candidate.start, repair);
      attempt.transformedText = transformed.text;
      attempt.log.push(...transformed.log);
      attempt.parsed = parseJson(transformed.text, candidate.start, options.maxDepth, duplicatePolicy);
    } catch (repairError) {
      attempt.repairFailure = repairError instanceof Error ? repairError.message : String(repairError);
    }
  }
  return attempt;
}

function getCandidates(input: string, options: ReturnType<typeof normalizedOptions>): { candidates: Candidate[]; limit?: Issue; extractionIssue?: Issue } {
  if (options.extraction === "strict") {
    if (input.startsWith("```")) return { candidates: [], extractionIssue: issue("NO_JSON_CANDIDATE", "Strict mode does not accept fenced input") };
    const trimmedStart = input.search(/\S/u);
    const trimmedEnd = input.search(/\s*$/u);
    if (trimmedStart < 0) return { candidates: [], extractionIssue: issue("NO_JSON_CANDIDATE", "Input does not contain a JSON value") };
    const candidate = { start: trimmedStart, end: trimmedEnd, source: "balanced" as const, text: input.slice(trimmedStart, trimmedEnd) };
    return { candidates: [candidate] };
  }
  const fences = scanFences(input, options.maxCandidates);
  if (fences.limit) return { candidates: [], limit: fences.limit };
  if (options.extraction === "fenced-first" && fences.recognized.length > 0) return { candidates: fences.recognized };
  const balanced = scanBalanced(input, Boolean(options.repair?.enabled && options.repair.allowComments), options.maxDepth, options.maxCandidates);
  if (balanced.limit) return { candidates: [], limit: balanced.limit };
  if (options.extraction === "balanced-first" && balanced.candidates.length > 0) return { candidates: balanced.candidates };
  if (fences.recognized.length > 0) return { candidates: fences.recognized };
  if (fences.unknown.length > 0) return { candidates: fences.unknown };
  if (balanced.candidates.length > 0) return { candidates: balanced.candidates };
  const trimmedStart = input.search(/\S/u);
  const trimmedEnd = input.search(/\s*$/u);
  if (trimmedStart >= 0) {
    const scalar = input.slice(trimmedStart, trimmedEnd);
    if (/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|"(?:[^"\\]|\\.)*")$/u.test(scalar)) return { candidates: [{ start: trimmedStart, end: trimmedEnd, source: "balanced", text: scalar }] };
    if (scalar.startsWith("{") || scalar.startsWith("[")) return { candidates: [{ start: trimmedStart, end: trimmedEnd, source: "balanced", text: scalar }] };
  }
  return { candidates: [], extractionIssue: issue("NO_JSON_CANDIDATE", "No balanced or fenced JSON candidate was found") };
}

function duplicateIssues(duplicates: DuplicateKey[], severity: Issue["severity"] = "error"): Issue[] {
  return duplicates.map((duplicate) => ({ ...issue("DUPLICATE_KEY", `Duplicate object key ${JSON.stringify(duplicate.key)}`, { jsonPointer: duplicate.jsonPointer, start: duplicate.occurrences[1]?.start, end: duplicate.occurrences[1]?.end, details: { occurrences: duplicate.occurrences } }), severity }));
}

export function guard(input: string, rawOptions: GuardOptions = {}): GuardResult {
  if (typeof input !== "string") throw new TypeError("input must be a string");
  const options = normalizedOptions(rawOptions);
  const result: GuardResult = { ok: false, input, repaired: false, duplicateKeys: [], issues: [], repairLog: [] };
  if (input.length > options.maxInputChars) {
    result.issues.push(issue("INPUT_TOO_LARGE", `Input exceeds maximum size of ${options.maxInputChars} UTF-16 code units`));
    return result;
  }
  const repair = options.repair;
  let scanInput = input;
  const globalLog: Omit<RepairEntry, "id">[] = [];
  if (input.startsWith("\uFEFF") && !(repair?.enabled && repair.removeBom)) {
    result.issues.push(issue("MALFORMED_JSON", "A leading BOM is not valid JSON unless BOM removal is explicitly enabled", { start: 0, end: 1 }));
    return result;
  }
  if (repair?.enabled && repair.removeBom && input.startsWith("\uFEFF")) {
    scanInput = input.slice(1);
    globalLog.push({ kind: "remove-bom", start: 0, end: 1, before: "\uFEFF", after: "", reason: "One leading BOM was explicitly enabled for removal." });
  }
  const scanOptions = scanInput === input ? options : { ...options };
  const found = getCandidates(scanInput, scanOptions);
  if (found.limit) {
    result.issues.push(found.limit);
    return result;
  }
  if (found.candidates.length === 0) {
    result.issues.push(found.extractionIssue ?? issue("NO_JSON_CANDIDATE", "No JSON candidate was found"));
    return result;
  }
  const shiftedCandidates = found.candidates.map((candidate) => ({ ...candidate, start: candidate.start + (scanInput === input ? 0 : 1), end: candidate.end + (scanInput === input ? 0 : 1), text: input.slice(candidate.start + (scanInput === input ? 0 : 1), candidate.end + (scanInput === input ? 0 : 1)) }));
  const attempts = shiftedCandidates.map((candidate) => parseAttempt(candidate, options, repair?.duplicateKeyPolicy ?? "last"));
  const successful = attempts.filter((attempt) => attempt.parsed);
  if (successful.length > 1) {
    result.issues.push(issue("AMBIGUOUS_JSON", `Found ${successful.length} valid JSON candidates`));
    return result;
  }
  if (successful.length === 0) {
    const first = attempts[0]!;
    if (first.repairFailure) result.issues.push(issue("REPAIR_FAILED", first.repairFailure));
    if (first.parseFailure?.limit) result.issues.push(issue("LIMIT_EXCEEDED", first.parseFailure.message, { start: first.parseFailure.position }));
    else result.issues.push(issue("MALFORMED_JSON", first.parseFailure?.message ?? "Candidate is not valid JSON", { start: first.parseFailure?.position }));
    result.candidate = candidateWithoutText(first.candidate);
    result.repairLog = makeRepairLog(globalLog.concat(first.log));
    return result;
  }
  const selected = successful[0]!;
  result.candidate = candidateWithoutText(selected.candidate);
  const raw = selected.raw;
  const parsed = selected.parsed!;
  if (raw) {
    result.originalValue = raw.value;
  }
  result.duplicateKeys = raw?.duplicateKeys ?? parsed.duplicateKeys;
  const originalIssues = duplicateIssues(result.duplicateKeys);
  const duplicatePolicy = repair?.duplicateKeyPolicy ?? "error";
  const entries = globalLog.concat(selected.log);
  let value = parsed.value;
  if (result.duplicateKeys.length > 0) {
    if (repair?.enabled && !repair.rejectDuplicateKeys && (duplicatePolicy === "first" || duplicatePolicy === "last")) {
      result.issues.push(...duplicateIssues(result.duplicateKeys, "warning"));
      for (const duplicate of result.duplicateKeys) {
        const kept = duplicatePolicy === "first" ? duplicate.occurrences[0] : duplicate.occurrences.at(-1);
        for (const occurrence of duplicate.occurrences) {
          if (occurrence.start === kept?.start && occurrence.end === kept?.end) continue;
          entries.push({ kind: "duplicate-key-policy", start: occurrence.start, end: occurrence.end, jsonPointer: duplicate.jsonPointer, before: duplicate.key, after: "", reason: `Duplicate key policy '${duplicatePolicy}' was explicitly enabled; this occurrence was discarded.` });
        }
      }
    } else {
      result.issues.push(...originalIssues);
    }
  }
  const normalizedDuplicates: DuplicateKey[] = [];
  if (repair?.enabled && repair.normalizeUnicode) value = normalizeValue(value, "", entries, duplicatePolicy, normalizedDuplicates);
  if (normalizedDuplicates.length > 0) {
    result.duplicateKeys = result.duplicateKeys.concat(normalizedDuplicates);
    if (!(repair?.enabled && !repair.rejectDuplicateKeys && (duplicatePolicy === "first" || duplicatePolicy === "last"))) result.issues.push(...duplicateIssues(normalizedDuplicates));
  }
  let report: SchemaReport | undefined;
  let schemaConfigurationError: string | undefined;
  if (options.schema) {
    const validation = schemaReport(options.schema, value, options.schemaValidator);
    report = validation.report;
    schemaConfigurationError = validation.configurationError;
    result.schema = report;
  }
  const hasDuplicateError = result.issues.some((item) => item.code === "DUPLICATE_KEY" && item.severity === "error");
  const schemaOkay = !report || report.valid;
  if (schemaConfigurationError) result.issues.push(issue("SCHEMA_INVALID", schemaConfigurationError));
  if (!schemaOkay && !schemaConfigurationError) result.issues.push(issue("SCHEMA_INVALID", "Selected value does not satisfy the supplied JSON Schema", { details: { errors: report?.errors } }));
  const canUse = !hasDuplicateError && !schemaConfigurationError && schemaOkay;
  if (!canUse && entries.length > 0) {
    result.issues.push(issue("REPAIR_FAILED", "The repaired value did not pass all configured checks"));
    result.repaired = false;
  } else if (canUse) {
    result.value = value;
    result.repaired = entries.length > 0;
    result.repairLog = makeRepairLog(entries);
    result.ok = true;
  }
  if (entries.length > 0 && !result.ok) result.repairLog = makeRepairLog(entries);
  if (!result.ok && entries.length === 0) result.repairLog = [];
  return result;
}

export function defaultSchemaValidator(): SchemaValidator {
  return {
    validate(schema: object, value: JsonValue): SchemaReport {
      return schemaReport(schema, value).report;
    }
  };
}
