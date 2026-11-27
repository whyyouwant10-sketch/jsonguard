# jsonguard

> **Early development:** `jsonguard` is a 0.1.x project. The API and CLI are
> useful today, but the contract may evolve before a stable release.

`jsonguard` is a boundary component between untrusted model text and an
application that consumes structured data. It extracts exactly one JSON value
from a response, rejects ambiguous candidates, validates the result against a
JSON Schema, detects duplicate object keys, and can apply bounded, auditable
repairs.

The guard is deterministic and local. It never executes model output, never
resolves schema references over the network, and never silently coerces
schema-invalid data.

## Features

- Deterministic candidate selection: `fenced-first`, `balanced-first`, or
  `strict`.
- Duplicate-key detection before objects are materialized.
- JSON Schema validation (Draft 2020-12) through Ajv, with network-capable
  features disabled.
- Opt-in repairs for trailing commas, comments, a leading UTF-8 BOM, Unicode
  normalization, and duplicate-key policy.
- A machine-readable report and a separate repair log.
- Stable issue codes and predictable CLI exit codes.

## Install

`jsonguard` requires Node.js 18 or newer.

```sh
npm install jsonguard
```

For a checkout:

```sh
git clone https://github.com/whyyouwant10-sketch/jsonguard.git
cd jsonguard
npm ci
npm run build
npm test
```

## CLI

```console
$ printf 'Answer:\n```json\n{"name":"Ada"}\n```\n' | node dist/cli.js --pretty
{
  "name": "Ada"
}
```

Validate against a local schema:

```console
$ node dist/cli.js -i fixtures/schema-valid.input -s fixtures/schema-valid.schema.json
```

Common options:

| Option | Description |
| --- | --- |
| `-i, --input <file>` | Input file, or `-` for stdin (default). |
| `-s, --schema <file>` | Local JSON Schema file. |
| `-o, --output <file>` | Write the selected JSON value here. |
| `-r, --report <file>` | Write the JSON report here (`-` means stderr). |
| `--extract <mode>` | `fenced-first`, `balanced-first`, or `strict`. |
| `--repair` | Enable safe, opt-in repairs. |
| `--allow-trailing-commas` | Repair trailing commas. |
| `--allow-comments` | Remove comments during repair. |
| `--normalize-unicode` | Apply Unicode NFC normalization. |
| `--remove-bom` | Remove one leading UTF-8 BOM. |
| `--duplicate-keys <p>` | `error` (default), `first`, or `last`. |

Exit codes: `0` success, `2` usage error, `3` extraction/limit/duplicate-key
failure, `4` schema-invalid, `5` repair failure.

## Library

```ts
import { guard } from "jsonguard";

const result = guard('The answer is:\n```json\n{"name":"Ada"}\n```', {
  schema: {
    type: "object",
    required: ["name"],
    properties: { name: { type: "string" } },
  },
});

if (result.ok) {
  console.log(result.value);
} else {
  console.error(result.issues);
}
```

Repairs are never implicit. Enable them only when the caller can store the
original value and the repair log:

```ts
const repaired = guard(input, {
  repair: { enabled: true, allowTrailingCommas: true, normalizeUnicode: true },
});
```

## Safety model

- Input and parsed values are preserved; repairs produce a new value.
- Ambiguous candidate selection fails closed.
- Schema `$ref` values are resolved only from the supplied in-memory document.
- Report output can omit the raw input for privacy-sensitive logs.

The normative behavior and full contract live in [`docs/SPEC.md`](docs/SPEC.md).

## Development

```sh
npm ci
npm run typecheck
npm test
```

Tests cover extraction modes, duplicate keys, schema validation, repair
policies, limits, and CLI exit codes.

## License

MIT. See [`LICENSE`](LICENSE).
