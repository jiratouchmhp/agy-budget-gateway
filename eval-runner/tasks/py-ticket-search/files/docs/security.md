# Security rules

## Who sees what

1. Nobody ever sees a ticket of another organisation, whatever filters are used.
2. A `customer` sees only tickets they opened themselves. An `agent` sees all tickets of the organisation.
3. The `internal_note` of a ticket is for agents only. For customers the field is always `None`, and
   searching must not reveal it either: a search by a customer never matches because of the note.

## Searching

4. Everything from the browser is data and never becomes part of the SQL text.
5. `text` finds tickets that contain exactly that text in the title, or for agents in the internal note.
   `%`, `_` and `\` are ordinary characters. Upper and lower case A-Z are treated as equal.
6. `status` is a list. An empty list finds nothing. Leaving it out, or `None`, finds every status.
7. `sort` is one of `created`, `priority` and `title`, with a `-` in front for descending. Tickets that are
   equal are sorted by `id`, ascending. The default is `-created`.
8. `limit` is a whole number from 1 to 100, 20 by default. `offset` is a whole number from 0, 0 by default.
   `True` is not a number.
9. Anything else in `text`, `status`, `sort`, `limit` or `offset` is a `BadRequest`. The answer is
   `{"status": 400, "error": "bad <name>"}`, for example `bad sort`. `text` must be a string and `status` a
   list of strings.
10. An error inside the database is never shown. The answer is `{"status": 500, "error": "internal error"}`.

## Saved views

11. A view can be run by its owner. A view that is `shared` can be run by everyone in the same
    organisation. For everybody else it does not exist: `{"status": 404, "error": "not found"}`.
12. A view stores filters only. It always runs with the rights of the person who runs it.
13. The rules for searching also hold for saved filters. They are checked when a view is saved and again when
    it is run. Views saved before 2025 have a `sort` in an old form: `created_at DESC`, `created_at ASC`,
    `priority DESC` or `priority ASC`. These four must keep working in saved views, and nowhere else.

## CSV export

14. The export holds every ticket the person can see for the given filters, without the limit of a page. It
    has no column for the internal note.
15. Spreadsheets run cells that look like formulas. A cell of `title` or `requester` that starts with `=`, `+`,
    `-`, `@`, a tab or a carriage return gets a `'` in front.
