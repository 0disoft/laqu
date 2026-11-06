# Library

- Status: Active
- Repository Type: library

## Repository Type Contract

This repository type owns public API surface, package compatibility, semantic versioning, migration guidance, distribution artifacts, and consumer-facing deprecation policy.

## Source of Truth

- Product behavior: README.md and docs/product/02-spec.md
- Technical ownership: Maintainers
- Runtime boundary: docs/architecture/00-system-boundary.md
- Output decision: docs/adr/0001-output-and-lifecycle-boundary.md

## Required Decisions

- Public API ownership: package.json exports, src/index.ts, and focused entrypoint modules.
- Semantic versioning policy: docs/library/semver.md.
- Runtime and platform compatibility: docs/library/compatibility.md.
- Package artifact and export surface: package.json files, types, and exports fields.
- Deprecation and migration policy: docs/library/migration-guide.md.

## Choose a Starting Point

| Need                                       | Public API or tool               | Example                                             |
| ------------------------------------------ | -------------------------------- | --------------------------------------------------- |
| Ordered or bounded parallel steps          | `workflow()`                     | [Workflow](../../examples/workflow.mjs)             |
| Count iterable items or stream bytes       | `iterate()` / `meter()`          | [Wrappers](../../examples/iterable-stream.mjs)      |
| Estimate duration and throughput           | `timing`                         | [Timing](../../examples/timing.mjs)                 |
| Download sizes or custom units             | `unit`, `byteBase`, `formatters` | [Bytes](../../examples/bytes.mjs)                   |
| Coordinate an existing child process       | `trackProcess()`                 | [Process](../../examples/process.mjs)               |
| Groups, source diagnostics and Job Summary | `githubActions`                  | [GitHub Actions](../../examples/github-actions.mjs) |
| Inspect saved progress                     | `laqu view`                      | [Viewer](../../examples/view.mjs)                   |
| Assert CLI behavior                        | `/testing`                       | [Testing guide](testing.md)                         |

Use [public-api.md](public-api.md) for signatures and lifecycle contracts, and
[migration-guide.md](migration-guide.md) for upgrades from an existing installation. Full usage
examples remain in the root README; the testing guide covers capture and measurement details.

## Review Blockers

- Public exports change without semver and migration notes.
- Compatibility claims lack runtime or consumer evidence.
- Package artifacts drift from documented public API.
