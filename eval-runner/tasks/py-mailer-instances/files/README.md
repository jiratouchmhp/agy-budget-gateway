# mailer

Sends the mails of our shop.

```python
import mailer
import plugins.formats  # a plugin registers its handlers when it is imported

mailer.configure(sender="shop@example.com", transport="smtp")

@mailer.transport("smtp")
def smtp(message):
    ...

mailer.send("ann@example.com", "receipt", {"name": "Ann", "total": 1250})
```

- `mailer/` is the package. `docs/mailers.md` says how it will handle more than one mailer.
- `plugins/` holds handlers that other teams wrote.
- `shop/` sends mails and looks them up for support.

Run the tests with `python3 -m unittest`.
