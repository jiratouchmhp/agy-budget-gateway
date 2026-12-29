# class-bookings

Bookings for the evening classes of a few small studios: pottery, cooking, sewing. A member books one
to four places in a class, for themselves and their friends, and can give them back. Every studio runs
one server process with one data file.

- `src/bookings.ts` what members and the front desk do with a class
- `src/classes.ts` helpers that read one class from the data
- `src/store.ts` the data file. A change is saved as a whole or not at all
- `src/fees.ts` the fee for late cancellations and the monthly statement
- `src/reminders.ts` the evening job that reminds members of their class
- `docs/waiting-list.md` the rules for the waiting list, which is not built yet

`notify` hands a message to the mail queue and to the screen at the front desk. All times are
milliseconds since 1970 and come from the `clock` that is passed in.

Node 24 runs the TypeScript files directly: `node --test`.
