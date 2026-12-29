# Carts

Keeps the shopping carts of the web shop while customers fill them.

- `src/` holds the carts. The shop front uses what `src/index.ts` exports.
- `plugins/` holds additions by other teams. They read the carts, and one of them also changes them.
- `jobs/` holds nightly jobs of the data team. They read the saved texts.
- `docs/cart.md` says how a cart behaves.

Run the tests with `node --test`.
