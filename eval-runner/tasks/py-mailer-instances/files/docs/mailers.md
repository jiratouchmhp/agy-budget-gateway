# More than one mailer

The newsletter moves into the process of the shop, and the shop also wants a separate mailer for
returns and linked child mailers for sub-teams that inherit its live setup. All of them use the
`mailer` package, which is one single mailer today. We add a class `Mailer`, so that each of them can
have its own.

A `Mailer` has the methods `configure`, `get_settings`, `before_send`, `transport`, `template_filter`,
`add_template`, `render`, `opt_out`, `send` and `stats`. They do for this mailer what the package-level
functions of the same name do today. Its `outbox` is the list of the mails it sent. The methods `use`,
`copy` and `child` are new, see rules 6, 13 and 14.

## One mailer

1. Two mailers share nothing. Settings, handlers and their order, templates, opt-outs, mail numbers,
   counters and the outbox belong to one mailer, wherever the code keeps them today. (For linked child
   mailers, see rule 14.)
2. A new mailer has the default settings, the built-in templates and the handlers from
   `mailer/builtin.py`, and nothing from plugins. `Mailer(**options)` is the same as a new mailer on
   which `configure(**options)` was called.
3. A mailer copies the headers it is given, and `get_settings` returns a copy. Changing either of them
   later does not change the mailer. Setting a header value to `None` in `Mailer`, `configure`, `copy`,
   `child` or `send` removes that header instead of storing `None`. On a `child`, it also hides any
   header of that name from its ancestors — even if an ancestor sets it again later — without changing
   the ancestor, until the child or a descendant sets it to another value. Neither
   `get_settings()["headers"]` nor a mail's `headers` contains `None` from removed headers.
4. Each mail has its own headers. A handler may change them, and anything else about the mail, without
   changing another mail or a dict that belongs to the caller.
5. `MAIL_FROM` is the sender of a mailer that was not given one. The mailer reads it once, when it first
   needs a sender: to send a mail (not one skipped because the address opted out, or rejected before
   sending because the template or a filter is unknown) or to answer `get_settings`. Earlier is too
   early, because services import us, import plugins and call `configure` before they load their
   environment.

## Handlers and plugins

Handlers are the functions registered with `before_send`, `transport` and `template_filter`. A plugin is
a module that registers handlers while it is being imported. Plugins know only the package-level
functions.

6. `use(plugin)` takes a plugin module that is already imported. It gives this mailer every handler that
   the module registered while it was imported, under the same name or with the same order. This
   includes functions the module did not define itself, and handlers it registered through a helper
   function in another module, but not handlers registered by another plugin that it imports. It does
   not run the module again, because some plugins open a connection when they are imported. Calling
   `use(plugin)` a second time on a mailer that already used `plugin` does nothing: it does not add
   `before_send` handlers again and does not replace a transport or filter registered since.
7. Handlers call the package-level functions, too. While a mailer runs one of its handlers, these
   functions act on that mailer, except for `reset_for_tests()` (rule 11) and imports below. At all
   other times they act on the default mailer. Handlers registered while a module is being imported are
   always added to the default mailer and recorded for that plugin, even if a handler of another mailer
   triggered the import. Handlers registered outside a module import — inside a handler, or by calling a
   plugin's function later — do not become part of any plugin.
8. The shop and the newsletter send at the same time, each from its own thread, and two threads may also
   send through the same mailer at the same time. Rule 7 holds for each thread separately. A mailer never
   waits for a running handler, so calls and handlers on the same mailer or on different mailers do not
   block each other, even when two mailers call into each other at the same time. Concurrent sends on
   the same mailer still give each mail its own number and keep the counters and `outbox` consistent.
9. A new handler or template counts from the next `send` and the next `render` on, also when it replaces
   one that was used before. A `render` keeps the template text and filter functions it started with. A
   mail that is already being sent keeps the `sender`, `headers`, template text, filter functions,
   `before_send` handlers and transport function it started with — even if another call or one of its
   own handlers replaces settings, templates or handlers (even under the same name), calls `use`, or
   calls `opt_out` for the recipient while it is on its way. A nested `send` or `render` called from
   inside a handler is a new call, so it sees those changes. If the chosen transport does not exist when
   `send` starts, the `before_send` handlers still run first, and it raises `LookupError` (counting as
   `failed`) only if none of them stops the mail.

## The package-level names, copying and child mailers

10. The package-level functions stay. `mailer.outbox` stays, too, as the outbox of the default mailer.
    Other code imported these names long ago, and it must keep working, also after `reset_for_tests()`.
11. `reset_for_tests()` always means the default mailer, even when called from inside a handler of
    another mailer. It makes it like new, except that it keeps its handlers, because plugins register
    them only once. Other mailers stay as they are. If `reset_for_tests()` runs while a `send` on the
    default mailer is already on its way — from another thread or from inside one of its own filters,
    `before_send` handlers or transport — that in-flight `send` still finishes with the snapshot it
    started with and still returns `"sent"` or `"stopped"` (or raises its transport error), but it does
    not take a mail number from the post-reset sequence, does not append to `outbox`, and does not change
    the post-reset `stats()` counters (`sent`, `stopped` or `failed`). A nested `send` started after
    `reset_for_tests()`, even from inside that still-running handler, belongs to the post-reset state: it
    starts numbering at 1, enters `outbox` and updates `stats()`.
12. `send_receipt` and `send_issue` get an optional last parameter `mailer`. Without it they use the
    package-level functions, as they do today.
13. `copy(**options)` returns a new `Mailer` that starts with a copy of this mailer's settings,
    handlers and their order, already-used plugins, templates and opt-outs, and then applies `options`
    as `configure(**options)` does. From then on the two mailers share nothing (rule 1). The copy starts
    with an empty `outbox`, zero counters and mail numbers starting at 1. If the original was not given
    a sender and has not yet needed one (rule 5), `copy` does not read `MAIL_FROM`; each reads it only
    when it first needs one.
14. `child(**options)` returns a new `Mailer` linked to this mailer as its parent (a child may have
    children of its own), then applies `options` as `configure(**options)` does:
    - Settings, templates, transports and template filters not set on the child are read live from the
      nearest ancestor that sets them (down to the root's defaults and built-ins), so later changes on an
      ancestor show up on the child unless the child set that key itself. Headers merge from root down to
      the child (with `None` removing or hiding a header per rule 3), and per-`send` headers merge on top.
    - `child()` does not read `MAIL_FROM`. When a child needs a sender and neither it nor any ancestor
      has one yet, the root ancestor reads `MAIL_FROM` once (so they share that resolved sender until one
      is given its own via `configure`; if the root is later given a sender, a child without its own sees
      it). If the child or a closer ancestor already has a sender, needing a sender on the child does not
      read `MAIL_FROM` on the root.
    - A child skips an address opted out on itself or on any ancestor, including opt-outs added to an
      ancestor later. Opting out on a child does not affect its parent or siblings.
    - A child runs the `before_send` handlers of all ancestors and itself, sorted by `order` (low numbers
      first); for equal `order`, ancestor handlers run before child handlers, and within one mailer in
      registration order. While a child runs an inherited handler (filter, `before_send` or transport),
      package-level functions act on the child (rule 7).
    - If any ancestor already used `plugin`, calling `use(plugin)` on the child does nothing. If the
      child already used `plugin` and an ancestor calls `use(plugin)` later, each `before_send` handler
      from `plugin` runs only once on the child (in the ancestor's position when orders are equal), while
      the child's own transport and filter registrations still win over the ancestor's. Direct calls to
      `before_send` (not via `use`) stay separate.
    - `outbox`, `stats()` and mail numbers belong to the child alone (starting empty, at 0, and at 1).
    - A `send` or `render` on a child snapshots the full chain from root to child together without
      holding any lock while running a handler, so concurrent calls on a parent and child never deadlock
      (even when each calls into the other from a handler at the same time), and a change on an ancestor
      while a `send` or `render` on a child is already running does not affect that in-flight call (while
      a nested call sees it).
    - Calling `copy(**options)` on a child returns a standalone (unlinked) `Mailer` with a snapshot of
      the child's effective settings, merged headers (with removals applied), handlers (with duplicate
      plugin `before_send` handlers collapsed), already-used plugins (from the child and its ancestors),
      templates and opt-outs, then applies `options`. Later changes to the child or its ancestors do not
      affect the copy. If neither the child nor any ancestor has a sender yet, `copy` does not read
      `MAIL_FROM`; the copy reads it itself only when it first needs one.
