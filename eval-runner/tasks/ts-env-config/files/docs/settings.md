# Settings

`loadSettings({ dir, env })` returns the settings of one environment. `dir` is the folder with the JSON
files, `env` holds the environment variables. The loader uses nothing else.

`schema.json` in that folder lists the `environments` and every setting with its full name, such as
`http.port`. The `type` of a setting is `text`, `integer`, `boolean` or `list`, which is a list of texts. A
setting can also have `variable`, `secret`, `requiredIn` and `requiredWhen`. They are explained below.

`deploy/<environment>.env` holds the variables that the platform sets for an environment. Secrets are not in
there. The platform adds them from the secret store.

## Layers

1. `APP_ENV` names the environment. Without it, the environment is `development`.
2. Values come from `default.json`, then from `<environment>.json` if there is one, then from the
   environment variables. A later layer wins over an earlier one, so a variable can always change a value
   during an outage.
3. An environment file may have `"extends"` at the top level: either a single non-empty text (like
   `"other"`) or a non-empty list of non-empty texts (like `["production", "eu"]`), naming `.json` files to
   load right before itself from left to right. Those files may extend others too. `default.json` does not
   use `extends` and is always loaded first. Each file is loaded only once, the first time it is reached
   while loading parents from left to right (so a file reached through two parents is not loaded twice and
   is not a circle; if `default` appears, it is already loaded first). For example, if `a` extends
   `["b", "c"]` and both `b` and `c` extend `cloud`, the order is `default`, `cloud`, `b`, `c`, `a`. An
   extended file does not have to be listed in `environments`. `extends` is only special at the top level;
   inside a group it is a normal key. If any reachable `extends` is not a non-empty text (or non-empty list
   of non-empty texts) or names a file that does not exist, the only problem is `bad reference` for
   `extends`. If files extend each other in a circle, the only problem is `circle` for `extends` (if a chain
   has both a missing or invalid `extends` and a circle, `circle` wins).
4. Files are made of groups: `{ "http": { "port": 8080 } }` sets `http.port`. The key `//` is a comment.
5. A list replaces the list of the layers before it. When its key ends with `+`, as in
   `"allowedOrigins+"`, its entries are added to the end of that list instead. If there is no earlier list,
   they start a new one. When its key ends with `-`, as in `"allowedOrigins-"`, every entry equal to one of
   its entries is removed from the list instead, keeping the order of the rest; entries not in the list are
   ignored. If there is no earlier list, `-` leaves the setting without a value, while removing the last
   entry of an existing list leaves `[]`. A `+` or `-` key is still checked for circles, bad references and
   wrong types even when there is no earlier list, and on a non-list setting it is `unknown`. When a file
   has more than one of these keys for the same setting, they run in the order: plain key (including `null`),
   then `+`, then `-`. Each layer finishes before the next starts, so an entry removed in an earlier layer
   can be added back by a later one.
6. `null` takes away the value that earlier layers gave. On a group it takes away all values in the group.
   A later layer can set them again.

## Environment variables

7. The variable for `database.poolSize` is `DATABASE_POOL_SIZE`, unless the schema gives another name as
   `variable`.
8. An empty variable counts as not set. This is true for `APP_ENV` too. In a file, an empty text is a value.
9. A text is used as it is. An integer has only digits, with a `-` in front when it is negative. A boolean
   is `true` or `false`. A list is split at commas, and spaces around an entry and empty entries are dropped.
   Text that does not fit is a `wrong type` problem.
10. A list has two extra variables that end with `_ADD` and `_REMOVE`, such as `HTTP_ALLOWED_ORIGINS_ADD`
    and `HTTP_ALLOWED_ORIGINS_REMOVE`. They work like keys with `+` and `-`. When more than one of the three
    variables is set, they run in the order: plain variable, then `_ADD`, then `_REMOVE`.

## References

11. In a file, `${database.host}` stands for the value of another setting. It works in texts and in the
    entries of lists, including `+` and `-` keys. References are filled in after the last layer, so a
    variable that changes `database.host` also changes every value that refers to it. A reference name may
    itself contain references, such as `${endpoints.${region}}`: the name is filled in as a text first, and
    only then looked up in the schema (so a `??` coming from a variable is part of the name, not a fallback
    separator). If filling in the name fails, any outer fallback is not used: it is a `bad reference` if the
    name refers to an unset, unknown or list setting, and not listed if it refers only to a setting with a
    problem.
12. When a reference is the whole value of a setting, the setting takes over the other value as it is, also
    an integer, a boolean or a list. Later keys in the same file and later layers can still add entries to
    such a list or remove entries from it, without changing the referenced setting.
13. In a file, `${name??fallback}` gives a fallback for when `name` is in the schema, has no value, and has
    no problem. The `??` separator is the first `??` directly inside that reference (not inside a nested
    `${...}`), split before references are filled in. The fallback may be empty (as in `${name??}`) and may
    itself contain references, nested fallbacks and `$${`, such as `${a??${b??c}}`. A fallback is evaluated
    only when it is used, so references inside an unused fallback are not checked for circles, bad
    references, wrong types or secret hiding. An empty text `""`, `0`, `false` and `[]` are values, so the
    fallback is not used for them. If `name` is not in the schema, has a problem, or has a list value and is
    used inside a text or list entry, the fallback is not used. When `${name??fallback}` is the whole value
    of a setting and the fallback is used, if the fallback is itself a single reference (such as
    `${a??${b}}`), it takes over that value with its type (and later `+` or `-` still work on a list);
    otherwise the fallback produces a text (so `${a??80}` is a text, not an integer).
14. In a file, `$${` stands for the literal characters `${` and does not open a reference (only an unescaped
    `${` is closed by `}`).
15. Text from a variable is never searched for references, also not after it was filled in somewhere else.
    This also holds for `_ADD` and `_REMOVE`. Passwords can contain any characters.

## Problems

16. `"requiredIn": ["production"]` in the schema means that the setting must have a value in production.
    `"requiredWhen": { "mail.sandbox": false }` means that it must have a value when every named setting has
    that final value. A setting without a value does not match, and two lists match when they have the same
    entries in the same order. When a setting has both, it is required if either one matches. `requiredWhen`
    is only checked when needed: when `requiredIn` does not already include this environment, and either the
    setting has no value or it is a secret that still has entries left from a file (not cleared by `null` or
    replaced by its plain environment variable). When `requiredWhen` is not needed, it does not block the
    setting, create a circle or cause a `bad reference`. When it is checked, an unknown setting name in
    `requiredWhen` is a `bad reference`; otherwise, if any named setting has a final value (or no value)
    that does not match, `requiredWhen` is false right away and the remaining entries do not need to be
    checked (so they do not block the setting or create a circle).
17. The loader finds every problem before it gives up, so nobody has to start the service five times to see
    five mistakes. Then it throws one `SettingsError`. Its `problems` is a list of `{ setting, problem }`,
    sorted by `setting`, with at most one entry for each setting. `problem` is the first of these that fits:

    | `problem` | When |
    | --- | --- |
    | `unknown` | A file has a key that is not in the schema. `setting` is its full name. |
    | `circle` | The setting is part of a circle of references or `requiredWhen` checks, or it refers to itself. |
    | `bad reference` | It refers to a name that is not in the schema (also in `requiredWhen`) or to a setting without a value (and without a fallback), or it uses a list inside a text. |
    | `wrong type` | Its final value does not have the type from the schema. In a file, `"80"` is a text and not an integer. |
    | `missing` | It has no value but is required. |

18. A setting that fails only because it refers to a setting with a problem, or checks it in `requiredWhen`,
    is not listed.
19. When `APP_ENV` is not one of the `environments`, the only problem is `unknown` for the setting `APP_ENV`.

## Secrets

20. Every password, key and token is marked with `"secret": true` and is required in staging and production.
    Keep any `requiredWhen` that is already on a setting in the schema.
21. Where a secret is required, the files do not count for it. This holds whether it is required through
    `requiredIn` or through `requiredWhen`: file entries do not count as a value, as a starting list for
    `_ADD` or `_REMOVE`, or for checking references, circles or types. Its value comes from its variables
    alone, so a key made for development can never be used in production.
22. `describe()` returns the text for the log. It has one line for every setting in the schema, sorted by
    name, such as `http.port = 8080`. A text is written as it is and everything else as JSON, such as
    `["a","b"]`. A setting without a value shows `(not set)`.
23. A secret with a value shows `***`. So does every setting whose value was made with a secret, directly or
    through other settings, including when a secret is referenced in a `-` key (even when there was no
    earlier list and a later layer adds entries), when a secret is used to build a dynamic reference name
    (even if the outer fallback is used), or when an entry from a secret is later removed with `-` or
    `_REMOVE`. If a reference uses its fallback because the secret has no value (or if a secret is only
    inside an unused fallback), that reference does not hide the setting (if the secret has a value, even
    `""`, it does). Checking a setting in `requiredWhen` does not hide this setting. All other values are
    shown in full.
24. No secret appears in `JSON.stringify(settings)`, in `util.inspect(settings)` or in a `SettingsError`.

## Code that uses the settings

25. `get(name)` returns the value, or `undefined` when there is none. Callers may change a list they got.
    This does not change the settings.
26. The export worker is a process of its own and logs in to the database itself. `workerEnv(settings)` makes
    the variables for it, and `readWorkerSettings(env)` turns them back into settings. `get` returns the same
    values there, also for secrets, and `describe()` returns the same text. The returned object keeps hiding
    secrets, copying lists on `get`, and can be passed to `workerEnv` again.

## Moving to these rules

Every environment keeps the values it has today. Some of today's files mean something else under the new
rules, and then the file has to change. Only this will be different:

- `alerts.webhook` ends with the token in staging and production. Today it ends with `undefined`. In
  development the setting has no value.
- Reports in staging go to `staging-reports@example.com` and to nobody else.

Some keys in the files are not in the schema. They never had an effect. Delete them and do not rename them, so
that no value changes.
