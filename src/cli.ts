#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { guard, type GuardOptions, type GuardResult } from "./index.js";

const VERSION = "0.1.0";

function help(): string {
  return `jsonguard ${VERSION}

Usage: jsonguard [options]
  -i, --input <file>              Input file, or - for stdin (default: -)
  -s, --schema <file>             Local JSON Schema file
      --schema-dialect <dialect>  Draft 2020-12 (default)
  -o, --output <file>             Selected JSON output (default: stdout)
  -r, --report <file>             JSON report; - means stderr (default: stderr)
      --extract <mode>            fenced-first | balanced-first | strict
      --repair                    Enable safe, opt-in repairs
      --allow-trailing-commas     Enable trailing-comma repair
      --allow-comments            Enable comment removal repair
      --normalize-unicode         Enable Unicode NFC repair
      --remove-bom                Remove one leading UTF-8 BOM
      --duplicate-keys <policy>   error (default) | first | last
      --max-input-chars <n>       Input limit
      --max-depth <n>             Nesting limit
      --max-candidates <n>        Candidate limit
      --pretty                    Indent successful JSON output
      --version | --help
`;
}

function take(args: string[], index: number, option: string): [string, number] {
  const value = args[index + 1];
  if (!value || (value.startsWith("-") && value !== "-")) throw new Error(`${option} requires a value`);
  return [value, index + 1];
}

function parseArgs(args: string[]): { input: string; output?: string; report: string; pretty: boolean; options: GuardOptions; schemaFile?: string; schemaDialect: string } {
  let input = "-";
  let output: string | undefined;
  let report = "-";
  let pretty = false;
  let schemaFile: string | undefined;
  let schemaDialect = "2020-12";
  let extraction: GuardOptions["extraction"];
  let repairEnabled = false;
  const repair: { enabled: true; allowTrailingCommas?: boolean; allowComments?: boolean; normalizeUnicode?: boolean; removeBom?: boolean; duplicateKeyPolicy?: "error" | "first" | "last" } = { enabled: true };
  const options: GuardOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(help());
      process.exit(0);
    }
    if (arg === "--version") {
      process.stdout.write(`${VERSION}\n`);
      process.exit(0);
    }
    if (arg === "-i" || arg === "--input") [input, i] = take(args, i, arg);
    else if (arg === "-o" || arg === "--output") [output, i] = take(args, i, arg);
    else if (arg === "-r" || arg === "--report") [report, i] = take(args, i, arg);
    else if (arg === "-s" || arg === "--schema") [schemaFile, i] = take(args, i, arg);
    else if (arg === "--schema-dialect") [schemaDialect, i] = take(args, i, arg);
    else if (arg === "--extract") [extraction, i] = take(args, i, arg) as [GuardOptions["extraction"], number];
    else if (arg === "--repair") repairEnabled = true;
    else if (arg === "--allow-trailing-commas") repair.allowTrailingCommas = true;
    else if (arg === "--allow-comments") repair.allowComments = true;
    else if (arg === "--normalize-unicode") repair.normalizeUnicode = true;
    else if (arg === "--remove-bom") repair.removeBom = true;
    else if (arg === "--duplicate-keys") [repair.duplicateKeyPolicy, i] = take(args, i, arg) as ["error" | "first" | "last", number];
    else if (arg === "--max-input-chars") {
      const [value, next] = take(args, i, arg); options.maxInputChars = Number(value); i = next;
    } else if (arg === "--max-depth") {
      const [value, next] = take(args, i, arg); options.maxDepth = Number(value); i = next;
    } else if (arg === "--max-candidates") {
      const [value, next] = take(args, i, arg); options.maxCandidates = Number(value); i = next;
    } else if (arg === "--pretty") pretty = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!['fenced-first', 'balanced-first', 'strict'].includes(extraction ?? 'fenced-first')) throw new Error(`Invalid extraction mode: ${extraction}`);
  if (!['2020-12'].includes(schemaDialect)) throw new Error(`Unsupported schema dialect: ${schemaDialect}`);
  options.extraction = extraction;
  if (repairEnabled) options.repair = repair;
  return { input, output, report, pretty, options, schemaFile, schemaDialect };
}

function reportValue(result: GuardResult): Record<string, unknown> {
  const report: Record<string, unknown> = { version: 1, ...result };
  delete report.input;
  if (report.candidate && typeof report.candidate === "object") {
    const candidate = { ...(report.candidate as Record<string, unknown>) };
    delete candidate.text;
    report.candidate = candidate;
  }
  delete report.originalValue;
  delete report.value;
  return report;
}

function exitCode(result: GuardResult): number {
  if (result.ok) return 0;
  if (result.issues.some((item) => item.code === "REPAIR_FAILED")) return 5;
  if (result.issues.some((item) => item.code === "SCHEMA_INVALID") && result.schema && !result.schema.valid) return 4;
  if (result.issues.some((item) => item.code === "INPUT_TOO_LARGE" || item.code === "LIMIT_EXCEEDED" || item.code === "NO_JSON_CANDIDATE" || item.code === "AMBIGUOUS_JSON" || item.code === "MALFORMED_JSON" || item.code === "DUPLICATE_KEY")) return 3;
  return 2;
}

function main(): void {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help()}`);
    process.exitCode = 2;
    return;
  }
  let input: string;
  try {
    input = parsed.input === "-" ? readFileSync(0, "utf8") : readFileSync(parsed.input, "utf8");
    if (parsed.schemaFile) parsed.options.schema = JSON.parse(readFileSync(parsed.schemaFile, "utf8")) as object;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const result = guard(input, parsed.options);
  const report = JSON.stringify(reportValue(result), null, 2) + "\n";
  try {
    if (parsed.report === "-") process.stderr.write(report);
    else writeFileSync(parsed.report, report, "utf8");
    if (result.ok) {
      const output = JSON.stringify(result.value, null, parsed.pretty ? 2 : undefined) + "\n";
      if (parsed.output) writeFileSync(parsed.output, output, "utf8");
      else process.stdout.write(output);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  process.exitCode = exitCode(result);
}

main();
