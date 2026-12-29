# order-desk

The order list of our back office. Orders are kept in SQLite.

```ts
const db = openDb({ file: 'orders.db' });
const handle = createApp({ db, secret: process.env.ORDER_DESK_SECRET });
handle({ method: 'GET', url: '/orders?page=1&status=open', user });
```

`docs/order-list.md` says how the list has to behave. Run the tests with `node --test`.
