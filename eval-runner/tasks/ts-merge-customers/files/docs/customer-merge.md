# Merging customers

## Same email

Two customers are the same when both are not deleted and their emails match after removing spaces
at both ends and turning A-Z into a-z. An email that is empty after that counts as no email: store
it as `NULL`. Customers without an email are never merged.

## Which one stays

The one with the earliest `created_at`. When that is equal, the one with the lowest `id`. It keeps its
`id`, `name` and `created_at`.

## What the kept customer gets

- `phone`: its own. When it has none, the phone of the oldest duplicate that has one. "Oldest" always
  means the order described above.
- `credit_cents`: the sum over all merged customers.
- Everything that pointed to a duplicate points to the kept customer, in every table, also when the
  row that points there belongs to a deleted customer.
- A customer can never be referred by itself. If merging would cause that, `referred_by` becomes
  `NULL`.
- Newsletters: when several merged customers are on the same list, one row stays, with the earliest
  `subscribed_at`.
- Addresses: all of them move. A customer has at most one default address. It is the kept
  customer's own default if there is one, otherwise the default of the oldest duplicate that has one.
  The other addresses stay, but not as default.

The duplicates are then removed from `customers`.

## Afterwards

- Emails of all customers that are not deleted are stored without outer spaces and in lower case.
- Rows of deleted customers stay as they are, apart from links to merged customers.
- The database itself refuses a second customer with the same stored email, unless one of them is
  deleted. Several customers without email are fine.

## In the code

`createCustomer` and `changeEmail` clean the email in the same way before storing it, and throw
`EmailTakenError` when a customer that is not deleted has it. `findByEmail` finds a customer however the
email is written, and never returns a deleted one. Changing an email to a different spelling of the
same address is fine.
