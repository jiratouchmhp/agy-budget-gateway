# Changelog

## 3.1.0

- `toMinorUnits` is exported.

## 3.0.0

- Calls go through a session. Open one with `client.openSession()` and close it when you are done.
- The SDK no longer retries. Look at `error.retryable`.
- `cursor` is now `pageToken`, `limit` is now `pageSize`.
- `amountCents` is gone. `amount` is a decimal text in the main unit of the currency.
- Page tokens are valid for a few minutes only.
