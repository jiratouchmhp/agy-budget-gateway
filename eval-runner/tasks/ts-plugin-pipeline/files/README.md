# Catalog importer

Small plugin pipeline for cleaning and checking product rows before saving them to the catalog.

## Layout

- `src/pipeline.ts` — pipeline runner (`runImport`, plus `createPipeline` per `docs/pipeline-v2.md`).
- `src/builtins.ts` — built-in legacy callback plugins (`trimFields`, `requireSku`, `normalizePrice`).
- `src/catalog.ts` — legacy helper (`importCatalog`) used by the nightly batch job.
- `src/errors.ts` — `PipelineError` and error codes.
- `src/scheduler.ts` — `TimerScheduler` interface and default `systemScheduler`.
- `src/types.ts` — shared TypeScript interfaces.
- `src/index.ts` — public package entry point.
- `docs/pipeline-v2.md` — specification for the async plugin refactor.

## Running tests

Requires Node 24 (no build step or external dependencies):

```sh
node --test
```
