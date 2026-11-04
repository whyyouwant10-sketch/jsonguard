# jsonguard structured-output guard

**Status:** proposed contract  
**Audience:** implementers and callers of the TypeScript library/CLI  
**Scope:** safely extract one JSON value from model output, validate it against
JSON Schema, detect duplicate object member names, and optionally produce a
separately repaired value with an auditable repair log.

## 1. Goals and invariants

`jsonguard` is a boundary component between untrusted model text and an
application that consumes structured data. It MUST:

1. preserve the original input and parsed value;
2. use a JSON parser that can observe duplicate keys before any object is
   materialized into a JavaScript object;
3. select a JSON candidate deterministically, or fail closed when selection is
   ambiguous;
4. validate the selected value against the caller's JSON Schema;
5. make repairs opt-in, bounded, deterministic, and non-destructive; and
6. produce a machine-readable result and, when repairs are requested, a repair
   log that can be stored with the original response.

The guard MUST NOT execute model output, interpolate it into code, resolve
references over the network, or silently coerce schema-invalid data.

Non-goals are semantic completion, hallucination correction, schema generation,
general-purpose Markdown parsing, and recovery of arbitrary malformed JSON.

## 2. Terminology

- **Input**: the complete model response string.
- **Candidate**: a source span that is intended to contain exactly one JSON
  value.
- **Selected value**: the candidate chosen by the extraction policy.
- **Original value**: the value parsed from the selected candidate before any
  repair.
- **Repaired value**: a new value produced only when the caller enables a
  repair policy.
- **Issue**: a stable diagnostic with a code, location, severity, and message.
- **Repair**: a local transformation recorded in the repair log. It never
  changes `input` or `originalValue`.

## 3. TypeScript API

The public API SHOULD be exposed from `src/index.ts` and use the following
shape. Names may be adjusted to fit the package's implementation, but the
semantics and discriminated result shape are normative.

```ts
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | {
  [key: string]: JsonValue;
};

export interface GuardOptions {
  /** JSON Schema draft understood by the configured validator. */
  schema?: object;
  /** Defaults to "fenced-first"; see extraction policy below. */
  extraction?: "fenced-first" | "balanced-first" | "strict";
  /** Maximum UTF-16 code units accepted from the model. */
  maxInputChars?: number;
  /** Maximum candidate depth / total nesting while scanning. */
  maxDepth?: number;
  /** Maximum candidates considered before failing closed. */
  maxCandidates?: number;
  /** No repair unless this is supplied. */
  repair?: RepairOptions;
  /** Optional validator configuration; network-capable features are forbidden. */
  schemaValidator?: SchemaValidator;
}

export interface RepairOptions {
  enabled: true;
  /** If true, duplicate members are rejected rather than reduced. */
  rejectDuplicateKeys?: boolean;
  /** Default is false. */
  normalizeUnicode?: boolean;
  /** Default is false; only removes a UTF-8 BOM at the input boundary. */
  removeBom?: boolean;
  /** Default is false; strips only an allowed trailing comma. */
  allowTrailingCommas?: boolean;
  /** Default is false; permits only safe JSON5-style comments. */
  allowComments?: boolean;
  /** Default is "error"; never silently picks a duplicate member. */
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
  start: number; // inclusive UTF-16 offset in input
  end: number;   // exclusive UTF-16 offset in input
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
  id: string; // stable within one result, e.g. "repair-001"
  kind: "remove-bom" | "strip-comment" | "remove-trailing-comma" |
    "normalize-unicode" | "duplicate-key-policy";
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

export function guard(input: string, options?: GuardOptions): GuardResult;
```

`ok` is true only if a candidate was selected, parsing completed without
errors, duplicate policy passed, and the value selected for return passed the
schema (when a schema was supplied). A repaired result MUST still be schema
validated; a repair that does not validate is a failed result and MUST retain
the original diagnostics.

The API MUST never throw for ordinary untrusted input. It MAY throw for a
programmer error such as an invalid `GuardOptions` object or an unsupported
validator configuration. A convenience `assertGuard(...)` MAY throw a typed
error, but it is not the primary API.

## 4. CLI

The package SHOULD install a `jsonguard` executable. The CLI reads UTF-8 from
`--input <file>` or stdin (`-`), writes the selected JSON value to stdout only
on success, and writes diagnostics/repair records to `--report <file>` or
stderr. It MUST never mix a JSON value and report data on stdout.

```text
jsonguard [options]

  -i, --input <file>              Input file, or - for stdin (default: -)
  -s, --schema <file>             Local JSON Schema file
      --schema-dialect <dialect>  Draft 2020-12 (default) or configured draft
  -o, --output <file>             Repaired/selected JSON output (default: stdout)
  -r, --report <file>             JSON report; - means stderr (default: stderr)
      --extract <mode>            fenced-first | balanced-first | strict
      --repair                    Enable safe, opt-in repairs
      --allow-trailing-commas     Enable trailing-comma repair
      --allow-comments            Enable comment removal repair
      --normalize-unicode         Enable Unicode NFC normalization repair
      --remove-bom                Remove one leading UTF-8 BOM
      --duplicate-keys <policy>   error (default) | first | last
      --max-input-chars <n>       Input limit
      --max-depth <n>             Nesting limit
      --max-candidates <n>        Candidate limit
      --pretty                    Indent successful JSON output
      --version | --help
```

Exit codes:

| Code | Meaning |
|---:|---|
| 0 | Selected value is parsed and schema-valid. |
| 2 | Usage, option, or local schema-file error. |
| 3 | No candidate, ambiguous candidate, malformed JSON, duplicate-key error, or limit exceeded. |
| 4 | Candidate parsed but failed JSON Schema validation. |
| 5 | A requested repair could not be applied or the repaired value failed validation. |

The CLI's report is the same `GuardResult` representation, serialized as
UTF-8 JSON. Paths and source offsets are local to the supplied input; no
machine-specific absolute paths may be included in the report.

## 5. Extraction and parser safety

### 5.1 Limits and input handling

The default limits SHOULD be `maxInputChars = 1_000_000`, `maxDepth = 100`,
and `maxCandidates = 32`; all are configurable within implementation-defined
hard caps. The input is treated as text, never as HTML or executable content.
Inputs over the configured limit fail with `INPUT_TOO_LARGE` before scanning.
The scanner MUST be linear or bounded per candidate and MUST stop when a limit
is exceeded. A deeply nested or adversarial string MUST not cause unbounded
recursion, catastrophic regular-expression backtracking, or event-loop
blocking.

Offsets are UTF-16 code-unit offsets because that is what JavaScript string
indices use. The implementation MUST preserve the exact source text in the
candidate and report.

### 5.2 Fenced candidates

The scanner recognizes Markdown-style triple-backtick fences with a matching
closing fence. A fence's optional language tag is trimmed and compared
case-insensitively. `json`, `jsonc`, and an empty tag are JSON candidates;
other tags are ignored unless no recognized candidate exists and the content
itself is a valid JSON value under the selected policy. Fences may not nest.
An unclosed fence is not a candidate.

In the default `fenced-first` mode, recognized fenced candidates are attempted
in source order. Prose before or after a valid fence is allowed. If more than
one candidate parses successfully, the result is `AMBIGUOUS_JSON`; the guard
does not guess based on length, proximity to the end, or model wording.

### 5.3 Balanced candidates

When fences are absent (or `balanced-first` is requested), the scanner finds
balanced `{...}` and `[...]` spans using a small lexical state machine:

- braces and brackets count only outside strings;
- strings honor JSON escapes, including `\\` and `\"`;
- a slash is ordinary JSON text unless a repair mode explicitly enables
  comments;
- candidate boundaries are recorded without evaluating the text;
- scalar roots (`string`, `number`, `true`, `false`, `null`) are accepted only
  in `strict` mode or when the entire trimmed input is that scalar.

Every candidate is parsed independently with the duplicate-aware parser. Text
such as `{"a": 1} and {"b": 2}` is ambiguous even if both values are valid.
Prose containing brace-like characters inside quoted prose must not create a
candidate. A valid candidate embedded in a JavaScript-looking expression is
still just data; it is never evaluated.

`strict` mode accepts only an input whose trimmed contents are exactly one JSON
value (plus an optional BOM when `removeBom` is enabled). It rejects prose,
multiple values, and fences.

### 5.4 Duplicate-aware parsing

The parser MUST tokenize object member names and retain every occurrence before
materializing an object. Native `JSON.parse` alone is insufficient because it
silently keeps the last duplicate. For each object, the parser records the
member name, source range, and RFC 6901 JSON Pointer of the object containing
it. Pointer tokens MUST escape `~` as `~0` and `/` as `~1`.

Duplicate detection is independent at every nesting level and includes keys
that become equal after JSON escape decoding (for example, `"a"` and `"\\u0061"`).
The default policy is `error`: the parse can be represented for diagnostics,
but `ok` is false and the value is not returned as schema-valid. Duplicate
keys are never silently collapsed.

The parser MUST reject invalid JSON syntax, invalid Unicode escape sequences,
unescaped control characters, non-finite numbers, `NaN`, `Infinity`, and
surrogate code points that do not form valid JSON Unicode escapes according to
the selected parser's documented policy. It MUST not invoke getters, setters,
constructors, prototypes, or user code while building values. Object values
SHOULD be created with a null prototype or an equivalent safe map.

## 6. JSON Schema behavior

The default schema dialect is JSON Schema 2020-12. A supplied schema is data,
not an instruction: it is parsed locally, validated as a schema by the chosen
validator, and never fetched or executed. The validator MUST support the
declared dialect's standard validation keywords and report errors in stable
`instancePath`/`schemaPath` form.

Validation applies after parsing and again after repair. It is performed on the
selected JSON value, never on the source string. `additionalProperties`,
`unevaluatedProperties`, `required`, type, format, and custom keywords follow
the configured validator's documented dialect behavior. `format` MUST be
annotation-only unless the caller explicitly supplies a local validator that
enables assertion behavior.

Schema `$ref`, `$dynamicRef`, and `$id` resolution is restricted to the
provided schema document and explicitly supplied in-memory schemas. Remote
URLs, file URLs, network fetches, DNS, redirects, and custom URI loaders are
forbidden. An unresolved reference is a schema/configuration error, not a
reason to fetch a resource.

If no schema is supplied, `schema` is omitted and syntactic/duplicate-key
checks still apply. Schema errors are warnings only when validation succeeds;
an invalid instance is an error and makes `ok` false.

## 7. Repair policy

Repairs are disabled unless `repair.enabled === true` or `--repair` is given.
The original `input`, candidate text, parse diagnostics, duplicate list, and
`originalValue` are immutable in the result. Repair creates a new source/value
and a new `repairLog`; it MUST NOT overwrite the input file or mutate an object
owned by the caller.

Only these local transformations are eligible:

| Repair | Opt-in flag | Rule |
|---|---|---|
| Remove BOM | `removeBom` | Remove exactly one leading U+FEFF before scanning. |
| Remove comments | `allowComments` | Remove `//` to line end and `/*...*/` only outside strings; unterminated comments fail. |
| Remove trailing commas | `allowTrailingCommas` | Remove a comma immediately before `]` or `}` outside strings/comments. |
| Normalize Unicode | `normalizeUnicode` | Apply NFC to decoded string values and keys; log every changed location. |
| Duplicate policy | `duplicateKeyPolicy` | `first` or `last` may select one occurrence, explicitly and recursively. Default is `error`. |

Repairs MUST be applied in a fixed order: BOM, comments, trailing commas,
duplicate policy, then Unicode normalization. A repair MUST NOT add a field,
invent a value, rename a key, coerce a type, change a number, merge arrays,
or infer missing syntax. A comment or comma repair is allowed only when the
result is unambiguously parseable. A duplicate-key policy of `first` or `last`
is inherently lossy and therefore MUST produce a warning-level repair entry;
callers that need losslessness should use `error`.

After repair, the guard re-runs candidate parsing, duplicate detection, and
schema validation. If any step fails, `repaired` is false for the returned
usable value, `REPAIR_FAILED` is added, and the original result remains
available for inspection. Repairs must be idempotent: applying the same policy
to an already repaired candidate produces no additional entries.

## 8. Report and repair-log format

The report is UTF-8 JSON with this top-level shape:

```json
{
  "version": 1,
  "ok": true,
  "repaired": true,
  "candidate": {
    "start": 42,
    "end": 83,
    "source": "fence",
    "language": "json"
  },
  "duplicateKeys": [],
  "issues": [],
  "schema": {"valid": true, "dialect": "2020-12", "errors": []},
  "repairLog": [
    {
      "id": "repair-001",
      "kind": "remove-trailing-comma",
      "start": 77,
      "end": 78,
      "before": ",",
      "after": "",
      "reason": "Trailing comma was explicitly enabled."
    }
  ]
}
```

The report MUST include `version`, `ok`, `repaired`, `duplicateKeys`,
`issues`, and `repairLog` even when the arrays are empty. `originalValue` and
`value` MAY be included for API callers but the CLI SHOULD keep them in the
output file rather than duplicate large payloads in the report. Secrets and
arbitrary input text are not redacted or transformed by the guard; callers
must choose where to store reports. Implementations SHOULD provide a report
size limit and truncate only diagnostic message details, never offsets or
issue codes.

Repair entries are append-only, ordered by application order, and must contain
enough source information for an operator to understand the change. The log is
not a patch format and must not be replayed against a different input.

## 9. Fixtures

The repository SHOULD contain fixture files under `fixtures/` grouped by
behavior. Each fixture has a `.input` file, an optional `.schema.json`, and an
expected `.report.json` (or an equivalent table-driven representation).

Minimum fixture set:

| Fixture | Expected behavior |
|---|---|
| `fenced-prose` | One ` ```json ` candidate surrounded by prose succeeds. |
| `fenced-two-candidates` | Two valid fences fail with `AMBIGUOUS_JSON`. |
| `balanced-object` | Unfenced object containing braces inside a string succeeds. |
| `strict-scalar` | A complete `true`, number, and string succeed in strict mode. |
| `multiple-roots` | Two adjacent roots fail; no concatenation occurs. |
| `duplicate-simple` | `{"a":1,"a":2}` reports one duplicate and fails by default. |
| `duplicate-escaped` | `"a"` and `"\\u0061"` are reported as the same key. |
| `duplicate-nested` | Duplicates in separate nested objects have distinct pointers. |
| `malicious-string` | Braces, backticks, and JavaScript text inside strings are inert. |
| `deep-limit` | Input over the configured nesting limit fails boundedly. |
| `trailing-comma-off` | Trailing comma fails when repair is disabled. |
| `trailing-comma-on` | Explicit repair succeeds and writes one log entry. |
| `comment-on` | Comments are removed only outside strings and are logged. |
| `repair-schema-fail` | A syntactically repaired value can still fail schema validation. |
| `schema-valid` | A valid value returns `ok: true` and an empty schema error list. |
| `schema-invalid` | Missing required/type mismatch returns stable schema errors. |
| `ref-no-network` | Remote `$ref` is rejected without any network attempt. |
| `unicode-normalize` | NFC repair changes a string only when explicitly enabled. |
| `bom` | BOM is preserved by default and removed only with opt-in repair. |
| `large-input` | Input limit fails before unbounded scanning/allocation. |

Fixtures MUST assert that the input remains byte-for-byte unchanged, repairs
are deterministic, output JSON is valid, and a failed repair retains original
diagnostics.

## 10. Acceptance criteria

An implementation is acceptable when all of the following are demonstrated:

- [ ] TypeScript API and CLI expose the options and result fields in this spec.
- [ ] Prose/fence extraction is deterministic and ambiguous candidates fail
      closed.
- [ ] Parsing never uses `eval`, `Function`, unsafe deserialization, or a
      regex-only balanced-JSON heuristic.
- [ ] Duplicate keys, including escaped-equivalent names at nested pointers,
      are detected before object collapse.
- [ ] Native JSON syntax errors and configured size/depth/candidate limits
      yield stable issue codes without hangs or uncontrolled memory growth.
- [ ] JSON Schema validation occurs on the original selected value and again
      after every requested repair; schema errors include paths and keywords.
- [ ] No repair occurs by default. Each enabled repair is local, deterministic,
      logged, and leaves the input/original value unchanged.
- [ ] Duplicate `first`/`last` behavior is explicit, recursive, and logged;
      the default remains an error.
- [ ] CLI stdout contains only successful selected JSON; reports go to the
      configured report stream/file and exit codes are stable.
- [ ] The fixture set covers all cases in Section 9, including no-network
      `$ref` behavior.
- [ ] Automated tests verify that no network/file loader is called while
      resolving schemas or processing model output.

## 11. No-network boundary

`jsonguard` is an offline parser and validator. During extraction, parsing,
repair, schema compilation, validation, report generation, and CLI execution,
the implementation MUST NOT perform network I/O of any kind. This includes
HTTP(S), WebSocket, DNS, proxy discovery, remote `$ref`, telemetry, update
checks, and package-manager actions. It MUST NOT read arbitrary paths named by
the model. The only permitted file reads are explicit CLI input/schema paths
and the only permitted writes are explicit CLI output/report paths.

Any dependency that can load remote schemas or formats MUST be configured with
a throwing loader, or omitted. Tests SHOULD install a network sentinel that
fails on socket/DNS calls and verify the `ref-no-network` fixture. An unresolved
or remote reference produces a local schema/configuration diagnostic; it never
causes a fetch or fallback to a weaker validation mode.
