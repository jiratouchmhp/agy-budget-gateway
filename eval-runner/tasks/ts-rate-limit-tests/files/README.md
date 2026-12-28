# gate

Limits how often a client may call our public API.

- `src/limiter.ts` the limiter itself, described in `docs/limiter.md`
- `src/middleware.ts` turns a refusal into an HTTP 429
- `src/plans.ts` limits per plan
