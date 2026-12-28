# Security rules for the file service

Each customer ("tenant") has a folder below the root: `<root>/<tenant>/`. Tenant names look like `acme`
and `acme-labs`.

## Paths

1. A request only ever reaches files inside the folder of its tenant. This holds for downloads, uploads
   and share links.
2. Symbolic links are allowed in a tenant folder, because customers use them. A link that leads out of
   the tenant folder counts as not found, also when a folder on the way is such a link.
3. The path in a URL is percent-decoded exactly once. A file called `100% sure.txt` is requested as
   `/files/100%25%20sure.txt`. A path that cannot be decoded counts as not found.
4. Names that start with a dot, for files and for folders, are for internal use. Web routes treat them
   as not found, for reading, writing and sharing. The nightly export reads its settings from
   `.export.json`.
5. "Not found" is always the same answer: status 404 with `{ "error": "not found" }`. Nobody can learn from
   the answer that a file exists somewhere else. Folders are not found either.

## Uploads

6. An upload never replaces anything that exists. The answer is then 409 with `{ "error": "exists" }`.
   Missing folders are created.

## Share links

7. A link gives access to one file of one tenant until a certain time. Nobody can change any of these
   three without making the link invalid.
8. A link stops working at the moment it expires, not later. It may be valid for 1 second up to 7 days,
   given in whole seconds as `expiresIn`. The default is one day. Any other value is answered with 400
   and `{ "error": "bad expiry" }`.
9. A link that is invalid or expired is answered with 403 and `{ "error": "bad link" }`, whatever is wrong
   with it. Text that is not a link at all gets the same answer.
10. Signatures are compared in constant time.
11. Users can only share files that they could download themselves.

## Answers

12. Files are always sent as `attachment` with `x-content-type-options: nosniff` and content type
    `application/octet-stream`, so that a browser never shows them on our domain.
13. `content-disposition` has the form
    `attachment; filename="<simple>"; filename*=UTF-8''<encoded>`. In `<simple>`, every character other than
    `A-Z a-z 0-9 . _ -` and space is replaced by `_`. `<encoded>` is the name with every character other
    than `A-Z a-z 0-9 . _ -` percent-encoded as UTF-8.
14. Requests without a user get 401, except for share links.
