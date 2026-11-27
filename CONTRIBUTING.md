# Contributing to jsonguard

Thanks for helping improve jsonguard. This project is in early development, so
small, focused changes and clear fixture coverage are especially useful.

## Development setup

Requirements:

- Node.js 18 or newer
- npm

Install the locked dependencies and build the generated JavaScript:

```sh
npm ci
npm run build
```

## Before opening a change

Run the same checks used by CI:

```sh
npm run typecheck
npm test
```

Do not commit generated `dist/` output, `node_modules/`, or files containing
real prompts, completions, credentials, or customer data.

## Changes to extraction, validation, or repair

- Preserve the original input and parsed value; repairs must produce a new
  value and a repair log.
- Keep candidate selection deterministic and fail closed on ambiguity.
- Never resolve schema references over the network.
- Keep issue codes stable and document user-visible changes in
  [`docs/SPEC.md`](docs/SPEC.md) and the README.
- Add or extend a small deterministic fixture when changing extraction,
  validation, or repair behavior.

## Pull requests

Use a focused branch and a descriptive commit or pull request title. Explain:

1. what user-visible behavior changed;
2. how the change was verified; and
3. any result-shape or compatibility implications.

Keep unrelated formatting or generated files out of the change.

## Reporting security issues

Do not include real model output or secrets in a public issue. Report a privacy
or security concern privately to the project maintainers and include a minimal
synthetic reproduction where possible.
