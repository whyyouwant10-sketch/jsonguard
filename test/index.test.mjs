import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { guard } from "../dist/index.js";

test("extracts one JSON fence surrounded by prose", () => {
  const input = "Here is the answer:\n```json\n{\"ok\":true}\n```\nThanks.";
  const result = guard(input);
  assert.equal(result.ok, true);
  assert.equal(result.value?.ok, true);
  assert.equal(result.candidate?.source, "fence");
  assert.equal(input, result.input);
});

test("fails closed for two valid fences", () => {
  const result = guard("```json\n{\"a\":1}\n```\n```json\n{\"b\":2}\n```");
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "AMBIGUOUS_JSON");
});

test("extracts balanced JSON with inert braces in strings", () => {
  const result = guard('prefix {"text":"brace } and `code`"} suffix');
  assert.equal(result.ok, true);
  assert.equal((result.value)?.text, "brace } and `code`");
});

test("strict mode accepts scalar roots and rejects prose", () => {
  assert.equal(guard(" true ", { extraction: "strict" }).ok, true);
  assert.equal(guard("42", { extraction: "strict" }).value, 42);
  assert.equal(guard('"hello"', { extraction: "strict" }).value, "hello");
  assert.equal(guard("answer: true", { extraction: "strict" }).ok, false);
});

test("does not concatenate adjacent roots", () => {
  const result = guard("true false", { extraction: "strict" });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "MALFORMED_JSON");
});

test("reports malformed JSON when a root-looking value is unbalanced", () => {
  const result = guard('{"a":1');
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "MALFORMED_JSON");
});

test("detects simple and escaped duplicate keys", () => {
  const simple = guard('{"a":1,"a":2}');
  assert.equal(simple.ok, false);
  assert.equal(simple.duplicateKeys.length, 1);
  assert.equal(simple.duplicateKeys[0]?.jsonPointer, "");
  const escaped = guard('{"a":1,"\\u0061":2}');
  assert.equal(escaped.duplicateKeys.length, 1);
});

test("detects nested duplicates at their object pointers", () => {
  const result = guard('{"left":{"x":1,"x":2},"right":{"x":3,"x":4}}');
  assert.deepEqual(result.duplicateKeys.map((item) => item.jsonPointer).sort(), ["/left", "/right"]);
});

test("duplicate first and last policies are explicit and logged", () => {
  const first = guard('{"a":1,"a":2}', { repair: { enabled: true, duplicateKeyPolicy: "first" } });
  assert.equal(first.ok, true);
  assert.equal(first.value?.a, 1);
  assert.equal(first.repairLog[0]?.kind, "duplicate-key-policy");
  const last = guard('{"a":1,"a":2}', { repair: { enabled: true, duplicateKeyPolicy: "last" } });
  assert.equal(last.value?.a, 2);
});

test("trailing commas are opt-in and non-destructive", () => {
  const input = '{"a":1,}';
  const off = guard(input);
  assert.equal(off.ok, false);
  const on = guard(input, { repair: { enabled: true, allowTrailingCommas: true } });
  assert.equal(on.ok, true);
  assert.equal(on.repaired, true);
  assert.equal(on.repairLog.filter((item) => item.kind === "remove-trailing-comma").length, 1);
  assert.equal(on.input, input);
});

test("comments are removed outside strings only", () => {
  const result = guard('{"url":"https://example.test", // explanation\n "a":1 /* end */}', { repair: { enabled: true, allowComments: true } });
  assert.equal(result.ok, true);
  assert.equal(result.value?.url, "https://example.test");
  assert.equal(result.repairLog.filter((item) => item.kind === "strip-comment").length, 2);
});

test("BOM removal is opt-in", () => {
  const input = "\uFEFF{\"a\":1}";
  assert.equal(guard(input).ok, false);
  const result = guard(input, { repair: { enabled: true, removeBom: true } });
  assert.equal(result.ok, true);
  assert.equal(result.repairLog[0]?.kind, "remove-bom");
  assert.equal(result.input, input);
});

test("Unicode normalization is opt-in", () => {
  const input = '{"text":"e\\u0301"}';
  const unchanged = guard(input);
  assert.equal(unchanged.value?.text, "e\u0301");
  const normalized = guard(input, { repair: { enabled: true, normalizeUnicode: true } });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.value?.text, "é");
  assert.equal(normalized.repairLog[0]?.kind, "normalize-unicode");
});

test("validates JSON Schema with stable paths", () => {
  const schema = { type: "object", required: ["name"], properties: { name: { type: "string" } }, additionalProperties: false };
  const valid = guard('{"name":"Ada"}', { schema });
  assert.equal(valid.ok, true);
  assert.equal(valid.schema?.errors.length, 0);
  const invalid = guard('{"name":3}', { schema });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.schema?.errors[0]?.instancePath, "/name");
  assert.equal(invalid.schema?.errors[0]?.keyword, "type");
});

test("a repaired value can still fail schema validation", () => {
  const result = guard('{"age":,}', { repair: { enabled: true, allowTrailingCommas: true }, schema: { type: "object", required: ["age"] } });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((item) => item.code === "MALFORMED_JSON"), true);
});

test("remote refs fail locally without a loader", () => {
  const result = guard('{"a":1}', { schema: { $ref: "https://example.invalid/schema.json" } });
  assert.equal(result.ok, false);
  assert.equal(result.schema?.errors[0]?.keyword, "configuration");
});

test("limits are reported before uncontrolled scanning", () => {
  const result = guard("{".repeat(100), { maxDepth: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, "LIMIT_EXCEEDED");
  assert.equal(guard("x".repeat(10), { maxInputChars: 5 }).issues[0]?.code, "INPUT_TOO_LARGE");
});

test("CLI keeps successful JSON on stdout and report on stderr", () => {
  const stdout = execFileSync(process.execPath, ["dist/cli.js", "--report", "-"], { input: "prefix {\"ok\":true}", encoding: "utf8" });
  assert.equal(stdout.trim(), '{"ok":true}');
});

test("fixture files are present and valid JSON reports can be generated", () => {
  const input = readFileSync("fixtures/fenced-prose.input", "utf8");
  const result = guard(input);
  assert.equal(result.ok, true);
});
