# Filesystem API contract (`/api/qd/fs`)

The exact behaviour of the filesystem API, from the Node server (the reference). The Python and .NET servers are ported from this file;
every case below has the same id in the Node tests (`src/__tests__/fs-contract*.test.ts`, `fs-minimal-provider.test.ts`,
`fs-s3-members.test.ts`, `fs-misc.test.ts`), which the ports mirror. Spec: `web-cli/docs/superpowers/specs/2026-12-30-files-and-media-design.md`
(Part A).

Terms: **storage** is the `IFileStorageProvider` behind the API; **path** is a `/`-separated string of that storage (for the OS storage a
real absolute path); **folder** is a directory. "Writable storage" means every storage but the read-only wrapper.

## 1. Conventions

### Errors

Every error is JSON `{ "error": <message>, "code": <code>, ...extra }`, `Content-Type: application/json`, no download headers.

| `code` | Status | Meaning |
|---|---|---|
| `invalid_request` | 400 | missing or malformed parameter or body field (extra: `field`), a bad `page`/`size`/`sort`/`dir`/`kind`/`hidden`/`conflict`, a malformed multipart body, a `GET /download` with a `ticket` and not exactly one of `inline=1` / `attachment=1` (§3 ticket) |
| `invalid_name` | 400 | name rules (§1 Name rules); also a name the underlying OS storage refuses as too long (Linux counts 255 bytes per name, the contract 255 code points: `ENAMETOOLONG`, `PathTooLongException`, the .NET "File name too long" IOException), for every operation that creates a name, with the message "Invalid name: the storage does not take a name this long", nothing half done; also an upload whose multipart part header is malformed because a file name has a raw control character (busboy refuses the header: the name cannot be read back, so the whole request is refused) |
| `invalid_target` | 400 | move/copy of a folder into itself or below itself (also through a symbolic link or a case variant the storage resolves); move/copy with `overwrite` where the destination **is, or contains, the source** (§3 move); zip of the root `/` or of a symbolic link; move/copy/delete of the root |
| `not_a_directory` | 400 | a folder was needed, a file was given |
| `is_a_directory` | 400 | a file was needed, a folder was given; or a non-recursive delete of a folder with content |
| `too_many_files` | 400 | more `file` parts than `maxUploadFiles` |
| `forbidden` | 403 | outside the storage's allowed paths, or the storage is read-only; a path with a `.` or `..` segment (every storage, §1 Paths) |
| `not_found` | 404 | the path (or the target folder) does not exist |
| `exists` | 409 | the target name is taken (rename, move, copy never, upload `conflict=fail`, write `If-None-Match: *`) |
| `in_use` | 409 | a delete would remove a file that another plugin uses (extra: `usages`, §6) |
| `conflict` | 412 | `If-Match` differs from the current etag, or the file is gone (extra: `etag`, the current one, `null` when gone) |
| `too_large` | 413 | over `maxUploadBytes` (extra `limit`), `maxTextBytes`, `maxZipEntries`, `maxZipBytes`, `maxUploadTotalBytes` |
| `not_text` | 415 | `cat` of bytes that are not valid UTF-8 |
| `range_not_satisfiable` | 416 | §3 download |
| `invalid_ticket` | 401 | §3 ticket: `GET /download?...&ticket=` with a wrong, malformed, expired or ended ticket |
| `precondition_required` | 428 | `PUT /write` with neither `If-Match` nor `If-None-Match` |
| `internal` | 500 | anything else. The message is always the generic `Internal server error`: the storage's own text (absolute paths, SQL, SDK messages) goes to the server log only (also for the MCP tools) |

Storage errors map: not found → `not_found`; access denied / read-only → `forbidden`; not a directory → `not_a_directory`; is a directory →
`is_a_directory`; already exists → `exists`.

Permissions (a protected server): `files:read` for `GET` (and `HEAD`) `roots|ls|cat|stat|download|search` and `POST zip|usage|ticket`; `files:write` for everything
else (`PUT write`, `POST rename|move|copy|upload|mkdir|rm`, `DELETE rm`). The `fs:changed` event (`{ action, path, newPath? }`, audience
`files:read`; actions `upload mkdir delete write move copy`) is published per storage call: a conditional write or an upload is a
`write`/`upload`, a rename is `move`.

### Audit (`audit-1` ... `audit-6`)

Every route that changes something writes **one audit entry per request** (after the change was made; refused or fully failed requests write
none; reads, `zip`, `usage` and `ticket` write none), in the server's audit log (the sign-in provider's, the one the Audit page lists), with
`event`, the caller's user name as `username`/`actor` (`anonymous` on an unprotected server) and a `details` string of at most 500 characters
(longer is cut to 497 + `...`). Details never carry file content or a ticket.

| Route | `event` | `details` |
|---|---|---|
| `PUT /write` | `fs.write` | `<path> (<size> bytes)` |
| `POST /upload`, legacy form | `fs.upload` | `<path> (<size> bytes)` |
| `POST /upload`, new form | `fs.upload` | `<n> of <m> files into <folder>: <path>, <path>, ...` (`n` stored, `m` sent; only when `n` > 0) |
| `POST /mkdir` | `fs.mkdir` | `<path>` |
| `POST /rename` | `fs.rename` | `<path> -> <new path>` |
| `POST /move` | `fs.move` | `<n> of <m> into <to>: <from>, <from>, ...` (the sources that worked; only when `n` > 0) |
| `POST /copy` | `fs.copy` | same as move |
| `DELETE /rm` | `fs.delete` | `<path>` |
| `POST /rm` | `fs.delete` | `<n> of <m>: <from>, <from>, ...` (only when `n` > 0) |

### Batches

`move`, `copy`, `rm` (POST) and `upload` answer `{ "results": [ ... ] }`, one result per input in the input order. A result is
`{ from, path?, size?, etag?, deleted?, error?, code?, warning?, usages? }`; a failed item has `error` and `code` and no `path`. The HTTP status is
**200 when at least one item worked, else the status of the first item's error**. An empty or non-list input is 400 `invalid_request`
(at most 1000 paths per call).

### Name rules (`rename`, `mkdir`, uploads, `write`)

A name is 1 to 255 **code points** (not UTF-16 units), has no `/`, `\`, NUL or control character (U+0000-U+001F, U+007F-U+009F), is not `.` or
`..`, has no leading or trailing space and no trailing dot. Violation: 400 `invalid_name`. For `write` (and the legacy upload form) the rule applies to the last
segment of the path **and to every parent folder that does not exist yet and would be created by the write** (an existing folder is not checked, whatever its name); for `mkdir` to **every** segment of the path (the ones that do not exist yet are created with that name); for `rename`
to `name`; for a zip to `name`; for an upload to the file name or, with `relativePath`, to **every** segment of it. A raw control character in a
multipart file name is refused by the multipart parser before the name can be read: 400 `invalid_name` for the whole request. `move`/`copy` take
no new name (the destination keeps the source's name and `to` must already exist), so they have no name check; `to` absent or not a string is 400 `invalid_request` (`field: "to"`), a `to` that does not exist is 404.

### Paths (canonical form, every storage)

Every route, MCP tool and command takes a path through one canonicalization before any storage call: runs of `/` collapse to one, a trailing `/`
is dropped (the root stays `/`), and a path with a **`.` or `..` segment is refused with 403 `forbidden`** on **every** storage (memory, JSON,
SQLite, S3 as well as OS; the OS storage's own resolution is no longer relied on). Names that merely contain dots (`a..b`, `...`) are fine. Per-path
locks are keyed by the canonical path. The refusal is made before the storage is touched, so `/a/x/../d` never reaches a provider. Case is never
folded by the API (paths are case-sensitive strings); a storage whose volume folds case (macOS, Windows) can still make two spellings one entry,
which is why "same entry" checks (move/copy into itself, overwrite) also compare the storage's own identity of both paths when it has one
(`identityOf`, OS: the real path with symbolic links resolved and the volume's case; others: the canonical path itself).

### Path helpers (used for joins and comparisons only)

`normalize`: collapse runs of `/` to one and drop a trailing `/` (the root stays `/`). `parent` of `/a/b` is `/a`, of `/a` is `/`. A
destination is `join(folder, basename(source))`. "Inside": `child == parent` or `child` starts with `parent + "/"` (every path is inside `/`).
**Numbered name** (`copy`, upload `rename`): `name (n)` with `n` starting at 2, inserted before the extension for files: the extension starts
at the last `.` that is not the first character (`a.txt` → `a (2).txt`, `.env` → `.env (2)`, `archive.tar.gz` → `archive.tar (2).gz`);
folders get ` (n)` appended. The first free `n` (up to 10 000) is used.

### Limits (settings of the `filesystem` config provider, read per request)

| Setting | Default | Used by |
|---|---|---|
| `maxUploadBytes` | 104 857 600 (100 MiB) | `PUT /write` body, each uploaded file |
| `maxTextBytes` | 2 097 152 (2 MiB) | `GET /cat`, and the JSON body of `PUT /write` (the content is a string held in memory twice: 413 `too_large` with `limit` above `min(maxUploadBytes, maxTextBytes)` bytes of content) |
| `maxUploadFiles` | 50 | `file` parts of one upload |
| `maxUploadTotalBytes` | 1 073 741 824 (1 GiB) | all files of one upload together: counted **on the bytes while they stream** (413 `too_large`, `limit`, as soon as the sum passes it; nothing is stored, the files before are not either); a declared `Content-Length` above it + 1 MiB (multipart framing) is refused early |
| `maxZipEntries` | 10 000 (setting capped at 65 535) | files and folders in one zip |
| `maxZipBytes` | 1 073 741 824 (1 GiB) (setting capped at 4 GiB) | summed size of the files of one zip |
| `maxVisited` | 20 000 | entries one search looks at (also the cap of the folder walk that finds used files below a folder) |
| `searchTimeoutMs` | 5 000 | longest search |

The zip writer has no ZIP64, so whatever the settings say the **effective** limits are at most **65 535 entries** and **4 GiB − 64 MiB** of file
bytes (the 64 MiB leave room for the headers; 32-bit offsets). Multipart **text fields** (`path`, `conflict`, `relativePath`, any other name) are
limited to **4096 bytes** each; a longer one is 400 `invalid_request` and nothing is stored (the number of fields stays `2 × maxUploadFiles + 10`).

### ETag and media type of an entry

**etag** (files only): an **opaque** token of letters, digits, `.`, `_` and `-` (a client only compares it, never parses it). By default the
first 32 hex characters of SHA-256 of the UTF-8 string `"<size>:<modified ISO>"` (`size` in bytes, `modified` exactly as the storage reports
it, ISO 8601). Never a hash of the content: `stat`, `list` and `etag()` never read the file. A storage may do better, and the Node ones do:
S3 the object's own ETag without quotes; the OS storage hashes `size` and the mtime in sub-millisecond precision; the in-memory storage adds a
write counter; the **json** storage keeps one counter for the whole tree, saved with it (`{ "counter", "root" }`), and gives a file the next
number on every write or copy (etag = `<generation>-<number in hex>`, the generation made when the storage is created and saved with the tree; files saved before counters existed are numbered when the file is loaded); the
**sqlite** storage has a `Revision` column (migration `3`, `qd-filesystem`, raised by every write) and the etag is `<generation>-<row id hex>-<revision hex>` (the generation is the creation time of the root row in hex, so a database made again does not repeat an etag;
ids are never reused, so a deleted and re-created file does not get its old etag back). A native etag changes with **every** write, even one that
keeps the size and lands in the same millisecond. Whatever the storage does, it must report the same value in `list`, `stat`, `etag()`, `search`
and every response. In headers an etag is a quoted string
(`ETag: "<etag>"`); in `If-Match`, `If-None-Match` and `If-Range` the quotes and a `W/` prefix are accepted and ignored for matching
(`If-Match` and `If-None-Match` of `PUT /write` take exactly one value; `If-None-Match` of `GET /download` a comma separated list or `*`).

**mime** (files only, in `ls`, `stat`, `search` entries and `Content-Type` of downloads): from the file name, one table for the three servers:
take the text after the **last** `.`, lower-cased; a name with no `.`, with the only `.` as its first character (`.env`), or ending in `.`
has no extension; no extension or an extension not in the table gives `application/octet-stream`. The table
(`plugins/filesystem/mime.ts`, `MIME_TABLE`, 83 extensions):

| Media type | Extensions |
|---|---|
| `application/gzip` | `gz` |
| `application/json` | `json` |
| `application/msword` | `doc` |
| `application/octet-stream` | `bin` |
| `application/pdf` | `pdf` |
| `application/rtf` | `rtf` |
| `application/sql` | `sql` |
| `application/toml` | `toml` |
| `application/vnd.ms-excel` | `xls` |
| `application/vnd.ms-fontobject` | `eot` |
| `application/vnd.ms-powerpoint` | `ppt` |
| `application/vnd.oasis.opendocument.presentation` | `odp` |
| `application/vnd.oasis.opendocument.spreadsheet` | `ods` |
| `application/vnd.oasis.opendocument.text` | `odt` |
| `application/vnd.openxmlformats-officedocument.presentationml.presentation` | `pptx` |
| `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` | `xlsx` |
| `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | `docx` |
| `application/vnd.rar` | `rar` |
| `application/wasm` | `wasm` |
| `application/x-7z-compressed` | `7z` |
| `application/x-tar` | `tar` |
| `application/xml` | `xml` |
| `application/yaml` | `yaml`, `yml` |
| `application/zip` | `zip` |
| `audio/aac` | `aac` |
| `audio/flac` | `flac` |
| `audio/mp4` | `m4a` |
| `audio/mpeg` | `mp3` |
| `audio/ogg` | `ogg`, `oga` |
| `audio/opus` | `opus` |
| `audio/wav` | `wav` |
| `font/otf` | `otf` |
| `font/ttf` | `ttf` |
| `font/woff` | `woff` |
| `font/woff2` | `woff2` |
| `image/avif` | `avif` |
| `image/bmp` | `bmp` |
| `image/gif` | `gif` |
| `image/heic` | `heic` |
| `image/jpeg` | `jpg`, `jpeg` |
| `image/png` | `png` |
| `image/svg+xml` | `svg` |
| `image/tiff` | `tif`, `tiff` |
| `image/webp` | `webp` |
| `image/x-icon` | `ico` |
| `text/calendar` | `ics` |
| `text/css` | `css` |
| `text/csv` | `csv` |
| `text/html` | `html`, `htm` |
| `text/javascript` | `js`, `mjs`, `jsx` |
| `text/markdown` | `md`, `markdown` |
| `text/plain` | `txt`, `log`, `ini` |
| `text/tab-separated-values` | `tsv` |
| `text/typescript` | `ts`, `tsx` |
| `text/x-c` | `c`, `h` |
| `text/x-c++` | `cpp` |
| `text/x-csharp` | `cs` |
| `text/x-go` | `go` |
| `text/x-java` | `java` |
| `text/x-php` | `php` |
| `text/x-python` | `py` |
| `text/x-ruby` | `rb` |
| `text/x-rust` | `rs` |
| `text/x-shellscript` | `sh` |
| `video/mp4` | `mp4`, `m4v` |
| `video/ogg` | `ogv` |
| `video/quicktime` | `mov` |
| `video/webm` | `webm` |
| `video/x-matroska` | `mkv` |
| `video/x-msvideo` | `avi` |

**kind** groups (the `kind` filter of `ls`), by media type: `image` = `image/*` (SVG included); `video` = `video/*`; `audio` = `audio/*`;
`font` = `font/*` and `application/vnd.ms-fontobject`; `document` = `application/pdf`, `application/rtf`, `application/msword`,
`application/vnd.ms-excel`, `application/vnd.ms-powerpoint`, `application/vnd.openxmlformats-officedocument.*`,
`application/vnd.oasis.opendocument.*`, `text/plain`, `text/markdown`, `text/csv`. Anything else belongs to no group.

`Content-Type` of a download is the media type, with `; charset=utf-8` added for `text/*`.

## 2. Provider contract (`IFileStorageProvider`)

The original members (`list`, `readFile`, `writeFile`, `stat`, `mkdir`, `remove`, `copy`, `move`, `exists`, `getDownloadStream`,
`uploadFile`) are unchanged and required. New members are **optional**; the one helper `storageOps(provider)` supplies the default of every
missing one, so a third-party storage with only the original members works (case `min-*`).

| Member | Default when the storage lacks it |
|---|---|
| `roots()` → `[{ path, name, writable }]` | `[{ path: "/", name: "/", writable: true }]`; the read-only wrapper answers `writable: false` for the roots of its inner storage; the OS storage answers its allowed paths (`name` = last segment) |
| `etag(path)` | `stat.etag` when the storage fills it, else the default rule above; a folder is `is_a_directory`. json and sqlite: the change counter (§1 ETag); no content read |
| `identityOf(path)` → the path as the storage really holds it | the canonical path itself. The OS storage answers the real path (symbolic links resolved, the case the volume keeps, also for a path whose last segments do not exist yet). Used only to tell that two path strings are one entry (move/copy into itself, overwrite onto the source) |
| `readRange(path, start, end)` (both inclusive, `end < size`) | the full download stream, skipped and cut |
| `writeStream(path, readable, size)` | the stream is collected into a buffer and written with `uploadFile` (only a storage that cannot stream pays this); the OS storage streams into a temporary file beside the target (`<name>.<random>.qdtmp`) and renames it, removing it on failure; S3 sends the stream with `ContentLength: size` |
| `readBytes(path, max)` | the first `max` bytes of the download stream |
| `writeFileIf(path, content, { ifMatch?, ifNoneMatch? })` → `{ etag }` | json and sqlite check and write in one step (sqlite: one immediate transaction) with their counter; otherwise under a per-path lock of this process: read the current etag (a missing file is "gone"); `ifNoneMatch: "*"` and the file exists → `exists`; `ifMatch` set and (gone or different) → `conflict` with the current etag or `null`; then `writeFile`, then the new etag. A storage with a native condition uses it (S3 `If-Match` / `If-None-Match: *`; a 412 or 409 from S3 becomes `conflict` / `exists`) |
| `search(root, q, { limit, maxVisited, timeoutMs })` → `{ items, truncated }` | breadth-first walk over `list` from `root`: a name matches when it contains `q` (case-insensitive); entries marked `symlink` are never entered; stops when `maxVisited` entries were looked at, when `limit` hits are held (and one more matches) or when `timeoutMs` passed, and then says `truncated: true`; an unreadable folder below the root is skipped, the root must exist |

`list` of a storage with pages (S3: at most 1000 keys per request) must return **every** entry of the folder: the S3 storage follows
`NextContinuationToken` until the folder is complete (directories from `CommonPrefixes` and files from `Contents`, each name once); the API's own
`page`/`size` then slice the whole list (`s3-6`).

`FileEntry`/`FileStat` gain `etag` and `mime` (files only), and `FileEntry.symlink: true` for a symbolic link (OS storage: the type is the
target's; zip and search never follow it). The API fills `etag` (default rule) and `mime` when the storage leaves them out.

Storages must keep bytes unchanged: the in-memory storage keeps a `Buffer`; the JSON file storage stores text as text and any other bytes
as base64 with `"encoding": "base64"` on the node; SQLite stores text as TEXT and other bytes as a BLOB. `size` is always the byte length.

### Bodies are streamed, never held (`stream-1` ... `stream-9`)

Upload files and raw `PUT /write` bodies are spooled to a temporary file under the OS temp folder (one folder per request, always removed
before the answer is sent, also after an error or when the client aborts) while they arrive, with the limits enforced **on the bytes as
they stream**: `maxUploadBytes` per file (413 `too_large`, `limit`), `maxUploadTotalBytes` over the whole request (413), the declared
`Content-Length` is only an early refusal. The file is then given to the storage as a stream (`writeStream`). `PUT /write` without a
condition is refused 428 before its body is read. A raw body up to 8 MiB is read back into memory and written with the storage's own conditional
write; a larger one is written with `writeStream` after the condition was checked under the per-path lock of the process (so an S3 storage
loses its native condition for those). JSON `{ "content" }` bodies are parsed in memory (limit `min(maxUploadBytes, maxTextBytes)`). Cases: stream-1 multi-file
streamed + temp folder empty; stream-2 legacy form; stream-3 per-file limit; stream-4 total limit on the stream; stream-5 client abort leaves
nothing; stream-6 big `PUT /write` with `If-None-Match` 409 / stale `If-Match` 412 / success; stream-7 413 while streaming and 428 before the
body; stream-8 OS `writeStream` atomic, failing stream leaves the old file and no temp file; stream-9 storage with only the original members.

## 3. Routes

All paths are query values or JSON fields as named. `path` missing or empty is 400 `invalid_request` (`field: "path"`) unless stated.

### `GET /roots`  (cases `roots-1`)

200 `{ "items": [ { "path", "name", "writable" } ] }` from `roots()`.

### `GET /ls?path&page&size&q&sort&dir&kind&hidden`  (`ls-1` … `ls-8`)

- **Without `page`** (as before): 200 `{ "entries": [...] }` in the storage's order. `q` (case-insensitive part of the name) applies; `kind`, `sort`,
  `dir` and `hidden` apply **only when given**; dot names are included unless `hidden=0` is given.
- **With `page`**: 200 `{ "items": [...], "total": <after filters> }`; `page` ≥ 1, `size` 1 to 100 (default 20); defaults `sort=name`,
  `dir=asc`, `kind=all`, `hidden=0` (names starting with `.` are left out unless `hidden=1`).
- `sort` ∈ `name|size|modified|type`, `dir` ∈ `asc|desc`, `kind` ∈ `all|file|directory|image|video|audio|font|document`, `hidden` ∈ `0|1`; any other
  value, or a bad `page`/`size`, is 400 `invalid_request`.
- **Order**: folders always first (also with `dir=desc`); within the two groups by the key, then by name: `name` = names lower-cased,
  compared by code unit (ties: the exact names); `size` numeric; `modified` the ISO strings (`""` first); `type` the lower-cased extension
  (`""` for none; same rule as the mime table), `desc` reverses the key, the name tie-break stays ascending.
- **kind**: `file` only files; `directory` only folders; a media group keeps **all folders** and the files of that group; `all` everything.
- Entries: `{ name, type: "file"|"directory", size, modified, permissions?, etag?, mime?, symlink? }`; `etag` and `mime` only on files.
- Errors: path missing → `invalid_request`; unknown → `not_found`; a file → `not_a_directory`.

### `GET /stat?path`  (`stat-1` … `stat-3`)

200 `{ name, type, size, created, modified, permissions?, etag?, mime? }`; files add `etag`, `mime` and the header `ETag: "<etag>"`; folders have
neither. The etag is the same in `ls`, `stat`, `cat`, `download`, `search` and `write` answers (`stat-2`).

### `GET /cat?path`  (`cat-1` … `cat-4`)

200 `{ "content": <text> }` with header `ETag` (taken from the stat **before** reading, so a file that changes meanwhile fails the next
`If-Match`). File larger than `maxTextBytes` (checked on the size first, and on the bytes read, `maxTextBytes + 1` at most): 413 `too_large`
(`limit`). Bytes that are not valid UTF-8 (a BOM is kept; NUL is valid): 415 `not_text`. A folder: 400 `is_a_directory`.

### `PUT /write?path`  (`write-1` … `write-11`)

Body: raw bytes (any content type except JSON, e.g. `application/octet-stream`; no body = an empty file) **or** JSON `{ "content": <string> }`
(`Content-Type: application/json`; no string `content`: 400 `invalid_request`, `field: "content"`). Body larger than `maxUploadBytes`: 413
`too_large`, nothing written (a JSON body: `maxTextBytes`, see Limits). The last segment of `path` and any new parent folder follow the name rules. **A write whose parent folders are missing creates them** (on every storage: the service makes them with `mkdir` recursive before the write; the same for the legacy upload form, the streamed write, MCP `fs_write` and the flow step; a conditional write that fails its condition creates nothing). The new-form upload `POST /upload` with a missing target folder `path` stays 404 (`up-7`); only its `relativePath` folders are created.

Conditions (header values are one etag, quoted/weak/bare):

| Request | Result |
|---|---|
| neither `If-Match` nor `If-None-Match` | 428 `precondition_required`, nothing written |
| `If-None-Match: *` | the file must not exist, else 409 `exists`; creates it |
| `If-None-Match` with any other value | 400 `invalid_request` |
| `If-Match: <etag>` | the file must exist and have that etag, else 412 `conflict` with `etag` = the current one (`null` when gone) |
| `If-Match: *` | the file must exist (the condition is its current etag) |
| more than one value in either header | 400 `invalid_request` |

A folder as target: 400 `is_a_directory`. Success: 200 `{ "etag", "size", "modified" }` and header `ETag: "<etag>"` (the etag of the new content,
different from the old one because the size or the modified time changed). The compare-and-write is atomic per path inside one server
process (`write-10`: two writers with the same `If-Match` → one 200, one 412). An overwritten file that another plugin uses gets `onChanged` (§6).

### `POST /mkdir` `{ path }`  (`mkdir-1`)

Creates the folder and missing parents; 200 `{ "path": <as given> }`. **Every** segment follows the name rules (like §1 Name rules).

### `POST /rename` `{ path, name }`  (`rename-1` … `rename-3`)

New name in the same folder. 200 `{ "path": <new path>, "warning"? }`. Same name: 200, nothing done. Name taken: 409 `exists`. Bad name: 400
`invalid_name`; `name` not a string: 400 `invalid_request`. Missing source: 404. Used files below follow the move (§6).

### `POST /move` `{ from: string[], to, overwrite? }`  (`move-1` … `move-5`)  and  `POST /copy`  (`copy-1` … `copy-4`)

`to` is a folder (missing: 404; a file: 400 `not_a_directory`; resolved once, before the items). For each source, in order: the destination is
`join(to, basename(source))`; result `{ "from": <as given>, "path": <destination>, "warning"? }` or `{ from, error, code }`.

- **move**: destination equal to the source: success, nothing done. A folder moved into itself or below itself (`to` inside the source):
  `invalid_target`. Destination exists: `exists` unless `overwrite: true` (the destination is deleted, recursive, first, but never when it **is
  the source or contains it**: then 400 `invalid_target`, nothing is deleted, the source survives). The root is `invalid_target`. Usage hooks `onMoved`
  for every used file moved (§6). The deletion of the destination is guarded like a delete (§6): a destination **file** that another plugin uses is
  replaced and the provider hears `onChanged`; a destination **folder** with a used file inside is 409 `in_use` (item error, nothing deleted), else its
  used files get `onRemoved`. A `usage_unknown` warning of any of these steps stays on the item.
- Same-entry checks use the canonical paths **and** the storage's identity (§1 Paths): on the OS storage a symbolic-link alias or case variant of the
  source folder counts as the source.
- **copy**: the source stays. A folder into itself or below: `invalid_target`. Destination exists: without `overwrite` the destination is the first
  free **numbered name** (so copying into the source's own folder gives `a (2).txt`); with `overwrite: true` the destination is deleted first
  (copying a file onto itself is numbered instead), under the same two rules as move: never when it is or contains the source (400 `invalid_target`),
  and with the delete guard of §6 (used folder: 409 `in_use`; a warning stays on the item).
- Statuses per §1 Batches (`from` not a non-empty list of strings, `to` missing: 400 `invalid_request`).

### `GET /download?path[&inline=1|&attachment=1]`  (`dl-1` … `dl-9`, `dl-8b`)

Headers on every successful answer (200, 206, 304): `ETag: "<etag>"`, `Accept-Ranges: bytes`, `Last-Modified` (HTTP date of `modified`),
`Content-Type` (§1), and either
- no `inline`, `inline` ≠ `1`, or `attachment=1` (which wins over `inline=1`): `Content-Disposition: attachment; filename="<name>"`. The name is the last path segment; when it has any
  character outside printable ASCII or has `"` or `\`, the value is `attachment; filename="<name with each such character replaced by _>"; filename*=UTF-8''<percent-encoded name>`
  (percent-encoding as `encodeURIComponent`, plus `' ( ) *`).
- `inline=1` (without `attachment=1`): exactly these three headers and no other disposition: `Content-Disposition: inline`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`. HTML, SVG, XML and
  everything else are only ever inline under this policy. **Exception, PDF** (media type `application/pdf`, i.e. extension `pdf`, any case):
  the same three headers but the policy is `default-src 'none'; style-src 'unsafe-inline'` **without** `sandbox`, because browsers' PDF viewers
  refuse to render a sandboxed document (`dl-8b`).

A request that carries a `ticket` (§ `POST /ticket`) must have exactly one of `inline=1` / `attachment=1`, else 400 `invalid_request`, before any
file access; and it gets `Cache-Control: private, max-age=300` and `Referrer-Policy: no-referrer` on 200, 206 and 304 (not on errors).

Order of evaluation: the file must exist and not be a folder (404 / 400 `is_a_directory`) → **`If-None-Match`** (a listed etag or `*`, weak
compare) → 304, no body → **`Range`** → body.

**Range** (single range, strict): `bytes=<a>-<b>`, `bytes=<a>-`, `bytes=-<n>`, digits only (1 to 15), no spaces, nothing else. Unit other than
`bytes` (`items=1-2`): ignored, 200 with the whole file. Otherwise unsatisfiable → 416 JSON `range_not_satisfiable` with header
`Content-Range: bytes */<size>` (and no `Content-Type` of the file, no disposition): more than one range (a comma), any other syntax (`bytes=`, `bytes=-`,
`bytes=1-2-3`, `bytes=1-2x`, `bytes= 1-2`, no `=`), `a > b`, `a ≥ size`, `-0`, any range on an empty file. Satisfiable: `b` is clamped to `size-1`;
`-n` with `n ≥ size` is the whole file. 206 with `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end-start+1>`, the bytes (from the
storage's `readRange`). **`If-Range`**: if present and not equal to the quoted etag (a weak `W/"…"` never matches) or to the exact
`Last-Modified` string, the `Range` is ignored: 200, whole file. 200 has `Content-Length: <size>`.

### `POST /upload` (multipart)  (`up-1` … `up-8`)

Parts: `path` (text), any number of `file` parts (at most `maxUploadFiles`, more: 400 `too_many_files`; a part with another name: 400
`invalid_request`), optional text parts `conflict` and `relativePath` (also accepted in the query). Each file at most `maxUploadBytes`
(else the whole request is 413 `too_large`, nothing written); a declared `Content-Length` above `maxUploadTotalBytes + 1 MiB`: 413.
No `path`: 400; no file: 400 `invalid_request`.

- **Legacy form** (kept): exactly one `file` part, **no** `conflict` and no `relativePath`. `path` is the file's **own path**; the file is
  written there, replacing what is there; 200 `{ "path": <path>, "size": <bytes> }`. The last segment of `path` follows the name rules.
- **New form** (anything else): `path` is a **folder** (must exist and be a folder, else 404 / 400 `not_a_directory`). `conflict` ∈ `fail` (default)
  | `replace` | `rename` (else 400). `relativePath`: either absent, or given **once per file part, in the order of the files** (else 400 `invalid_request`);
  it is the file's path **below `path`, including the file's name**, `a/b/c.png`: no leading, trailing or empty segment, no backslash, every
  segment under the name rules (else that file is `invalid_name`); the folders are created. Without it the file name of the part is the name
  (name rules → `invalid_name`). Per file: if the destination exists: `fail` → `exists`; `replace` → overwritten (`onChanged`); `rename` → first free
  numbered name. Success item: `{ from: <relativePath or file name>, path, size, etag }`. Status per §1 Batches (all failed → first error's status).

### `POST /zip` `{ paths: string[], name? }`  (`zip-1` … `zip-4`, `sym-2`)

Plans first, streams after. The plan: for each path (a folder recursively; symbolic links inside are skipped; a selected path that is a link:
400 `invalid_target`; `/`: 400 `invalid_target`; missing: 404) collects entries; **before the first byte**, more than `maxZipEntries`
entries (files and folders) or more than `maxZipBytes` of file bytes is 413 `too_large` (JSON, `limit`). Entry names are relative to the
**common folder**: the longest folder that contains the parent of every selected path; a selected folder keeps its own name as the first
segment; folders are entries with a trailing `/` (empty ones too); duplicates are dropped. Response 200: `Content-Type: application/zip`,
`Content-Disposition: attachment; filename="<name>"` (§ attachment rule), `Cache-Control: no-store`, no `Content-Length`. File name: `name`
(name rules; `.zip` appended unless it already ends in `.zip`, any case), else `<basename>.zip` for a single path, else `files.zip`. The zip
has stored (uncompressed) entries, UTF-8 names, a data descriptor after each file, and is aborted (connection closed) if the files turn
out larger than planned. **No ZIP64**: the effective limits are the ones under Limits (65 535 entries, 4 GiB − 64 MiB). **Entry names are made safe to
unpack**: a `\` in a name becomes `_`, and `.`, `..` and empty segments are dropped (a name that ends up empty is skipped); a trailing `/` of a folder entry stays.

### `GET /search?path&q&page&size`  (`search-1` … `search-4`, `sym-3`)

Always paged (`page` default 1, `size` default 20, max 100). `q` missing or blank: 400 `invalid_request`. 200
`{ "items": [ { "path", ...entry } ], "total", "truncated" }` — hits (files **and** folders) below `path` (not `path` itself) from the
storage's `search`, sorted by the lower-cased full path, then paged; `truncated: true` when the walk stopped at `maxVisited`,
`searchTimeoutMs` or the hit cap (10 000).

### `POST /ticket`  (`ticket-1` ... `ticket-9`)

Needs `files:read`. 200 `{ "ticket": <64 hex characters: 256 random bits>, "expiresIn": 300 }`. The server keeps only a hash of the ticket (the
shared cache when several copies run, so any copy accepts it) together with who it was issued to; the value is never logged or audited. A ticket is
valid 300 s and **reusable** within that time.

Accepted **only** by `GET /download?path&ticket=<t>` (also `HEAD`, which needs `files:read` with or without a ticket) with **exactly one** of `inline=1` or `attachment=1`, in place of the usual
sign-in (a ticket in the header is not a thing). `inline=1` shows the file under the sandbox headers (`<img>`, `<video>`, `<audio>`, a PDF in a
new tab); `attachment=1` forces `Content-Disposition: attachment` (a plain link or a large download straight to the browser). With neither, both,
or `inline=0`: **400** `invalid_request` before the ticket is even looked up and before any file access (on a protected server the gate answers it; on a server without sign-in the route does, before it looks at the file: a missing file with a bad flag is 400, not 404). Any other route or another method
ignores the ticket: the request is authenticated normally (401 when it carries no sign-in). On every request with a ticket:
- the ticket is looked up; wrong, malformed, longer than 256 characters, expired, or its session ended / its user disabled
  (the sign-in provider re-validates the identity, as for a shell socket): **401** `{ "error", "code": "invalid_ticket" }`;
- the access to the server and `files:read` are checked afresh on the live identity (revoked after issue): **403**;
- then the download runs as usual (path validation, 404, 400 `is_a_directory`, 304, `Range` / 206 / 416) with the inline sandbox headers (or the
  attachment disposition for `attachment=1`) and, because a ticket was used, `Cache-Control: private, max-age=300` and `Referrer-Policy: no-referrer` (also on 206 and 304). A normal sign-in download carries neither.
  Error answers carry neither header.

On an unprotected server (no sign-in provider) the route exists: it answers a ticket and the download needs none (the headers above are still set when
a `ticket` is given). An identity that the provider cannot re-validate later (a host auth adapter's callers without a session) gets 401 `invalid_ticket`.

**How tickets are stored and re-validated** (a port follows this): the ticket is 32 random bytes as 64 hex characters. The key in the server's cache is
the SHA-256 (hex) of the ticket, in a **private cache namespace `fs-download-tickets`** (private: no admin page lists it); the value is
`{ expiresAt: <epoch ms>, ctx: <the caller's identity as the sign-in provider gave it> }`, stored with a 300 s TTL (and `expiresAt` checked again on
read). On an unprotected server nothing is stored. A ticket is **not bound to a path**: until it expires it opens any file its user may read, and any
number of times; a later logout, a revoked API token or a disabled user ends it at the next use because `resolve` asks the provider to
`revalidate(ctx)` and answers "no identity" (401) when that fails or throws. With a **shared cache** (several server copies) the identity is serialized
into the cache, so every copy accepts the ticket; an identity that cannot be serialized (a host auth adapter's callers) fails closed (401). Permissions
are never taken from the stored identity: `files:read` and the server access are checked afresh on the revalidated one. The in-memory cache keeps the
issuing request's identity object alive for the 300 s.

### `POST /usage` `{ paths }`  (`usage-1`, `usage-2`)

200 `{ "items": [ { "path", "usages": [ { "plugin", "label", "link"? } ] } ], "warning"? }`, one per requested path in order; a folder
answers for the used files below it (merged, duplicates removed); an unused path has `[]`. A missing path: 404. A provider that fails: its
usages are left out and `"warning": "usage_unknown"` is set (also when a folder below the path has more than `maxVisited` entries, so used files may not have been seen). The spec only names `{ items }`; `warning` is an addition of this API.

### `DELETE /rm?path[&recursive][&force]` and `POST /rm` `{ paths, recursive?, force? }`  (`rm-1` … `rm-3`, `usage-3` … `usage-5`)

`recursive` defaults to **true** (what `DELETE /rm` always did; `0`/`false` makes a folder with content `is_a_directory`); `force` to false (`1`/`true`
to set). Without `force`, a file that another plugin uses, or a folder with such a file inside, is 409 `in_use` with
`usages: [ { path, usages: [...] } ]` (the used files), nothing deleted. With `force` the files are deleted and the providers get `onRemoved`
for each. `DELETE` answers 200 `{ "deleted": <path>, "warning"? }`; `POST` answers per item `{ from, path, deleted: true, warning? }` or the
error (an `in_use` item carries `usages`), status per §1 Batches. **Deleting the root `/` is 400 `invalid_target` on every storage** (before anything is looked up; so
an S3 prefix or a SQLite storage can never be wiped or broken that way); deleting an allowed root of the OS storage is `forbidden`.

## 4. Limits of the read-only wrapper (`ro-1`)

`readOnlyFileStorage(inner)`: `list`, `readFile`, `stat`, `exists`, `getDownloadStream`, `etag`, `readRange`, `readBytes`, `search` go to the
inner storage; `writeFile`, `mkdir`, `remove`, `copy`, `move`, `uploadFile`, `writeFileIf` throw access denied (403 `forbidden`); `roots`
say `writable: false`. Operations that change nothing (a `move` into the file's own folder) still answer 200.

## 5. Symbolic links (OS storage, `sym-1` … `sym-3`, `fs-1`)

Every path goes through the storage's validation (the OS storage resolves it with `realpath` and checks it is inside an allowed path, `..`
included): a path outside is 403 on every route. `ls` marks links `symlink: true`. Reading through a link that leaves the allowed paths is 403.
Zip and search never enter or include a link (also one that stays inside the root); selecting a link for zip is `invalid_target`.

## 6. File usage registry

The filesystem plugin holds a registry; `registerFileUsageProvider(provider)` (Node: also the plugin service `filesystem.usage`) adds one per
plugin id (the same id replaces). A provider:

| Member | Called |
|---|---|
| `usages(paths) → Map<path, Usage[]>` | by `usage`, `rm`, `move`, `rename`, and before `onChanged`, for files; paths are normalised, exactly as the API holds them |
| `usagesUnder?(folder) → Map<path, Usage[]>` | instead of `usages` for a folder (prefix query); without it the API walks the folder (symbolic links skipped, at most `maxVisited` entries) and calls `usages` with every file; a walk that stops at `maxVisited` before it has seen everything counts as a failed provider: the operation goes through and the item carries `usage_unknown` (logged) |
| `onMoved?(from, to)` | after a successful `move` or `rename`, for **every used file** moved (a moved folder: each used file below it, `to` = new folder path + the rest of the old path) |
| `onRemoved?(path)` | after a successful delete (with `force`, or when nothing blocked), for every used file removed |
| `onChanged?(path)` | after a file that provider reports as used was overwritten (`write`, upload `replace`, `move`/`copy` with `overwrite`) |

`Usage` = `{ plugin, label, link? }`. A provider that throws (in `usages` or a hook) is logged and **never blocks** the operation: it goes
through, the item's result (`DELETE /rm`, `rename`, `move`, `copy`, `upload`) carries `"warning": "usage_unknown"`. With no provider registered
none of this costs a call. Changes made outside the API are not seen.

## 7. Commands and MCP

The HTTP routes, the MCP `fs_*` tools and any server command call one `FileService` (no HTTP between them). Node has no server-side file
commands to extend (the Console and the web CLI's `files` plugin use the HTTP API); the MCP tools: `fs_list`, `fs_stat`, `fs_read`
(`files:read`), `fs_search {path, q, limit?}`, `fs_usage {paths}` (`files:read`), `fs_write {path, content, ifMatch?, createOnly?}` (no
precondition = overwrite as before; `ifMatch` → conflict; `createOnly` → exists; answers the new `etag`), `fs_mkdir`, `fs_delete {path,
recursive?, force?}` (usage guard), `fs_rename {path, name}`, `fs_move {from[], to, overwrite?}`, `fs_copy {from[], to, overwrite?}`
(`files:write`). A tool whose batch failed entirely is an error result; otherwise it lists the per item results.

## 8. Cases

Ids as in the tests (`describe` of the storage → `it('<id>: …')`). "W" = runs on os, in-memory, json and sqlite storages; "all" = also read-only.

| Id | Runs on | Route | Input → expected |
|---|---|---|---|
| roots-1 | all | `GET /roots` | one root `{ path: <base>, name, writable }`, `writable: false` read-only |
| ls-1 | all | `GET /ls?path` | `{ entries }` with dot names; files have `etag` (opaque token) and `mime` (`.PNG` → `image/png`, `.md` → `text/markdown`, unknown/no/leading-dot extension → octet-stream); folders neither |
| ls-2 | all | `GET /ls?page=1&size=100` | `{ items, total: 11 }`; folders first, then case-insensitive name; dot names left out |
| ls-3 | all | `GET /ls?page=2&size=3` | the 3 items after the first 3; `total` the whole |
| ls-4 | all | `GET /ls?sort=size|type|modified&dir=desc` | folders stay first; sizes descending; extensions ascending for `type` |
| ls-5 | all | `GET /ls?kind=image|video|audio|font|document|directory|file|all` | folders kept (except `file`, `directory` = only folders); files of the group |
| ls-6 | all | `GET /ls?hidden=1` | dot names shown (`total` 12); unpaged `hidden=0&kind=file` hides them |
| ls-7 | all | `GET /ls?q=ZETA` (paged or not) | case-insensitive name part |
| ls-8 | all | bad `sort`/`dir`/`kind`/`hidden`/`page=0`/`size=101`/`page=x`; no path; unknown; a file | 400 `invalid_request` ×; 400; 404 `not_found`; 400 `not_a_directory` |
| stat-1 | all | `GET /stat` | file: `etag`, `mime`, header `ETag`; folder: none |
| stat-2 | all | stat, ls, cat, download | the same etag; stable unchanged; different after a write (W) |
| stat-3 | all | missing / no path | 404 / 400 |
| cat-1 | all | `GET /cat` | `{ content }` (UTF-8 text) + `ETag` |
| cat-2 | all | `maxTextBytes=100`: 101 / 100 byte files | 413 `too_large` (`limit` 100) / 200 |
| cat-3 | all | bytes `ff fe 00 80 81` | 415 `not_text` |
| cat-4 | all | folder / missing / no path | 400 `is_a_directory` / 404 / 400 |
| dl-1 | all | `GET /download` | 200, bytes, `Accept-Ranges: bytes`, `Content-Length`, `Content-Type: text/plain; charset=utf-8`, `attachment; filename="r.txt"`, `ETag`; no CSP |
| dl-2 | all | all 256 byte values | returned unchanged; `application/octet-stream` |
| dl-3 | all | `Range` `2-4`, `7-`, `-4`, `8-999`, `-999`, `0-0` on `0123456789` | 206; `bytes 2-4/10`, `7-9/10`, `6-9`, `8-9/10`, whole, `0` |
| dl-4 | all | range `250-255` of the 256 bytes | exactly those bytes |
| dl-5 | all | `10-`, `20-30`, `5-2`, `-0`, `0-1,3-4`, `abc`, empty, `1-2x`, ` 1-2`, `1 -2`, `-`, `1-2-3`, `0x1-2`, 20-digit start, `nonsense` | 416 + `Content-Range: bytes */10` + code; `items=1-2` → 200 whole |
| dl-6 | all | `If-None-Match` etag / `W/etag` / `*` / other / list with it | 304 (no body, `ETag`) / 304 / 304 / 200 / 304 |
| dl-7 | all | `Range` + `If-Range` etag / stale / `W/etag` | 206 / 200 whole / 200 whole |
| dl-8 | all | `inline=1` on html, svg, xml, txt; without; `inline=0` | the three inline headers exactly; attachment otherwise, no CSP |
| dl-8b | all | `inline=1` on `doc.pdf` / `doc.PDF`; `inline=1&attachment=1` | `application/pdf`, `Content-Disposition: inline`, `nosniff`, CSP `default-src 'none'; style-src 'unsafe-inline'` (no `sandbox`); with `attachment=1` an attachment and no CSP |
| dl-9 | all | name `ünï "q".txt`; folder; missing; no path | `attachment; filename="_n_ _q_.txt"; filename*=UTF-8''%C3%BCn%C3%AF%20%22q%22.txt`; 400 `is_a_directory`; 404; 400 |
| search-1 | all | `GET /search?q=report` | `{ items:[{path,…entry}], total: 3, truncated:false }`, sorted by lower-cased path; entry has size/mime/etag; paging |
| search-2 | all | `maxVisited=3` | `truncated: true` |
| search-3 | all | no `q` / no path / unknown root | 400 / 400 / 404 |
| search-4 | all | root `docs` | only below it |
| ro-1 | read-only | every change route | 403 `forbidden`, nothing changed; reads, ranges, search work |
| write-1 | W | no condition | 428 `precondition_required`, nothing written |
| write-2 | W | `If-None-Match: *`, raw 256 bytes | 200 `{etag,size:256,modified}` + `ETag`; bytes unchanged; same etag in stat |
| write-3 | W | `If-None-Match: *` on existing | 409 `exists`, unchanged |
| write-4 | W | `If-Match` current, raw then JSON `{content}` | 200, new etag ≠ old, content replaced, size in bytes |
| write-5 | W | stale `If-Match` | 412 `conflict`, `etag` = current, file untouched |
| write-6 | W | `If-Match` on a gone file | 412 `conflict`, `etag: null`, not created |
| write-7 | W | `maxUploadBytes=100`: 101 / 100 bytes | 413 `too_large` (`limit` 100) nothing written / 200 |
| write-8 | W | names `trailing.`, ` lead`, `trail `, `a\b`, `..` | 400 `invalid_name` |
| write-9 | W | JSON without `content`; folder target; `If-Match: "a", "b"`; no path | 400 `invalid_request`; 400 `is_a_directory`; 400; 400 |
| write-10 | W | two concurrent writes, same `If-Match` | one 200, one 412 |
| write-11 | W | `If-Match` as `"e"`, `W/"e"`, `e` | each 200 |
| mkdir-1 | W | `POST /mkdir` | creates parents, `{path}`; `bad.` → `invalid_name`; no path → 400 |
| rename-1 | W | file and folder | `{ path }`, old gone, content kept; same name → 200 |
| rename-2 | W | taken name; missing | 409 `exists` unchanged; 404 |
| rename-3 | W | 14 bad names (`""`, `.`, `..`, `a/b`, `a\b`, NUL, BEL, LF, DEL, leading/trailing space, trailing dot, 256 × `x`, 256 × 😀) / 255 `x`, 100 😀, `with space.txt`, `.dotfile`, `ünï.txt` | 400 `invalid_name` / 200; no `name` → 400 `invalid_request` |
| move-1 | W | file + folder into folder | `results: [{from,path}]`, 200, contents moved |
| move-2 | W | one missing + one ok / all missing | 200 with `not_found` item / 404 |
| move-3 | W | folder into itself / below itself | 400, item `invalid_target`, nothing moved |
| move-4 | W | clash; `overwrite`; same folder | 409 `exists` item; replaced; 200 no-op |
| move-5 | W | `to` missing / a file; bad bodies | 404 / 400 `not_a_directory`; 400 `invalid_request` |
| copy-1 | W | file + folder | copies, source stays |
| copy-2 | W | clash twice for `a.txt`, `docs`, `.env` | `a (2).txt`, `a (3).txt`; `docs (2)`, `docs (3)`; `.env (2)`, `.env (3)` |
| copy-3 | W | `overwrite` | replaced |
| copy-4 | W | folder into itself / below; missing | 400 `invalid_target` item; 404 |
| rm-1 | W | `DELETE /rm` file, folder, again, no path | `{deleted}`; folder gone; 404; 400 |
| rm-2 | W | `recursive=0` on a folder with content | 400 `is_a_directory`, intact |
| rm-3 | W | `POST /rm` with a missing path in the list | 200 with per item results; all missing → 404; `[]` → 400 |
| up-1 | W | legacy: `path` = file path, `file` | `{path,size}`, replaced, bytes unchanged |
| up-2 | W | two files, no `conflict`, twice | per file results with `etag`; second time 409 with `exists` ×2; partial → 200 |
| up-3 | W | `conflict=replace` / `rename` | overwritten / `a (2).txt` |
| up-4 | W | `relativePath` `pics/2026/a.png`, `pics/b.png`; bad ones (`../x.png`, `a/../x.png`, `./x.png`, `/abs/x.png`, `a//x.png`, `a/ b/x.png`, `a/b./x.png`, `a\b.png`, `dir/`, NUL segment) | folders created, `from` = the relative path; bad → 400, item `invalid_name`, nothing outside written |
| up-5 | W | `relativePath` for 1 of 2 files | 400 `invalid_request` |
| up-6 | W | `maxUploadFiles=2` with 3 files; `maxUploadBytes=4` with a big file | 400 `too_many_files`; 413 `too_large`; nothing written |
| up-7 | W | missing folder / a file as folder / `conflict=merge` / no path / no file / name `bad.` | 404; 400 `not_a_directory`; 400; 400; 400; 400 item `invalid_name` |
| up-8 | W | 256 byte values | stored unchanged (download equal, size 256) |
| zip-1 | W | a file, binary file, folder, empty folder | `application/zip`, `files.zip`; entries `a.txt, bin.dat, dir/, dir/inner.txt, dir/sub/, dir/sub/deep.txt, empty/`; bytes and CRC right |
| zip-2 | W | common folder; single folder; `name` | relative to the closest common folder; `dir.zip`; `my archive.zip`; `named.ZIP` kept |
| zip-3 | W | `maxZipEntries=3`, `maxZipBytes=100` | 413 JSON `too_large` (`limit`) before any zip byte; within limits 200 |
| zip-4 | W | `[]`; missing; name `bad/name`; `/` | 400; 404; 400 `invalid_name`; 400 |
| fs-1 | os | paths outside the root on every route, `..` | 403, nothing changed |
| sym-1 | os | links in a folder | `symlink: true`; reading through an outside link 403 |
| sym-2 | os | zip with links | links and what they point to left out; selecting a link 400 `invalid_target` |
| sym-3 | os | search through a linked folder | not entered |
| ticket-1 … ticket-9, ticket-5b | sign-in provider (fake) | `POST /ticket`, `GET /download?inline=1&ticket=` | issue (200, 64 hex, 300); open without sign-in with the sandbox headers + `Cache-Control: private, max-age=300` + `Referrer-Policy: no-referrer`, reuse x3; wrong / long / empty → 401 `invalid_ticket`; expiry at 300 s (fake clock); ignored on other routes and on POST → 401 without code; on `/download` neither / `inline=0` / both of `inline=1` and `attachment=1` → 400 `invalid_request`; `attachment=1` → attachment disposition, no CSP, still `Cache-Control` + `Referrer-Policy` (ticket-5b); permission revoked → 403; ended session → 401 `invalid_ticket`; `Range` → 206, missing 404, folder 400; unprotected server accepts |
| ticket-u1 … ticket-u3 | the real users plugin | sign in, `POST /ticket`, download without a session | file opens with `inline=1` and (other path) `attachment=1`, reuse, missing path 404, a path outside the storage ≥ 400, no session no ticket 401; no / `inline=0` / both flags → 400 `invalid_request` even for a missing file; ticket on `stat`/`cat` → 401; unknown ticket 401 `invalid_ticket`; after `DELETE /sessions/current` the ticket is 401 `invalid_ticket` |
| audit-1 … audit-6 | in-memory + server audit store | §1 Audit | write (no content in the entry; a refused write writes none), upload (single, multi, fully failed), mkdir + rename, copy + move (partial, all failed), delete (single, batch), reads and ticket write none |
| etag-n1 … etag-n5 | json, sqlite | native counters | `etag()` = `stat` = `list`; directories none; every write changes it (also same size); reads and `mkdir` do not; delete + re-create and copy get new ones; `stat`/`list`/`etag()` read no content; survive a restart; native `writeFileIf` (conflict, gone, `*`, success) |
| stream-4b | in-memory | total limit over 3 files | 413 `too_large` with `limit`, folder stays empty, no temp files; exactly at the limit 200 |
| s3-6 | S3 (fake bucket, 4 entries per S3 page) | `list`, `GET /ls?page&size` | the continuation token is followed (`[undefined, '4', '8']`), 30 entries over 8 S3 pages through the API's pages, `total` 30, folders first, no duplicates |
| name-1 … name-3 | in-memory, os | every code point U+0000–001F and U+007F–009F | refused (`invalid_name`) by `mkdir` (last and an intermediate segment), `write`, `rename`, single and `relativePath` uploads, zip `name`; a multipart name with a raw control byte is 400 `invalid_name`; U+0020, U+00A0 inside a name and ordinary Unicode are fine; `move`/`copy` into a missing folder with such a name is 404 |
| batch-1 … batch-6 | in-memory, os | move, copy, `POST /rm`, upload | `{ results }` only key; one entry per input in order, `from` as sent (upload: `relativePath` or file name), duplicates are two entries; ok items have `path` and no `error`, failed ones `error` + `code` and no `path`; mixed → 200, all failed → first error's status; bad lists (missing, `[]`, string, empty string, number, 1001 items) → 400 `invalid_request` without `results`; 1000 accepted |
| usage-1 … usage-10 | W | §6 | see the test names: `POST /usage`, `usagesUnder`, delete guard (file, folder), batch delete, rename and move hooks, copy / write / upload `onChanged`, a failing provider, several providers |
| min-1 … min-8 | in-memory behind a provider with only the original members | defaults | roots, etag rule, ranges, 304, cat, conditional write, lock, search + `maxVisited` + timeout, zip, rename, copy, move, upload, rm |
| s3-1 … s3-5 | S3 (SDK mock) | native members (s3-5: `writeStream` sends the stream with `ContentLength`) | ETag without quotes in `etag`/`stat`/`list`; ranged GET `bytes=2-4`; `IfMatch: "<etag>"` / `IfNoneMatch: *`; 412 → `exists` / `conflict` with the current etag; missing key → `conflict` `null` |
| mime-1, mime-2 | — | mime table, kind groups | §1 |
| events-1 | in-memory | `fs:changed` | `mkdir, write, upload, move (rename), mkdir, move, copy, delete`, `newPath` on move |
| gate-1 | — | permissions | §1 |
| mcp-1 | in-memory | MCP tools | §7 |
| bytes-1 | json | non-text bytes | base64 + `encoding`, unchanged after a reload |

## 9. Storage rules a port must copy

- **Subtrees (SQL-backed storages).** "Everything below folder `F`" is the rows whose path is **strictly longer than `F` and starts with `F + "/"`, compared
  as exact, case-sensitive text** — never a pattern match. `LIKE` (SQLite) and `ILIKE`/default collations (PostgreSQL, SQL Server) are wrong: they ignore
  case or read `%` and `_` as wildcards, so `/Docs` would take `/docs/*` with it and a folder named `%` would take everything. Use a prefix comparison on
  the text (`substr(path, 1, length(F) + 1) = F || '/'`, `starts_with`, or `LIKE` with every `%`, `_` and the escape character escaped **and** a case-sensitive
  collation). Applies to delete, copy and move; the tests use `/a_b` next to `/acb`, `/Docs` next to `/docs` and a folder named `%`. Storages that keep
  a tree (memory, JSON) and S3 (a literal, case-sensitive `Prefix`) have no such pattern.
- **S3 `CopySource`** is a URL path: percent-encode **each key segment** (join with `/`), or `%`, `+`, `#`, `?`, spaces and non-ASCII names break, and a key
  that ends in `?versionId=X` would copy that old version. Keys never contain `.` or `..` segments (refused centrally, §1 Paths).
- **OS storage**: a symbolic link whose target does not exist (dangling) is refused (403 `forbidden`) wherever a path is resolved, because it cannot be
  checked against the allowed paths and a write would follow it out of them; writes open with `O_NOFOLLOW` as well. `write`, `writeFileIf`, `uploadFile`,
  MCP and flow writes all go through that path check. Reading, deleting or moving a *working* link acts on its target (the validation resolves it).
- **JSON storage**: a `move` keeps each file's revision (so its etag), a `copy` gives the copy a new one.
- **Flow step `filesystem.write`** writes through the file service when the host gives it one (name rules, canonical paths, usage hooks); without one it writes
  straight to the storage (the storage's own path rules only).

## 10. Known limits (documented, not changed)

- **Lost-update windows (L2).** The per-path lock and the etag check are **per server process**. A big write (over 8 MiB, `writeStreamed`) checks its condition
  under that lock, but a small conditional write on JSON, SQLite or S3 uses the storage's native condition without the lock, so one may land between the
  big write's check and its write. Upload `conflict=fail`, `rename` and `move`/`copy` without `overwrite` do `exists()` and then write: two concurrent
  requests can both pass. With several server copies the lock does not span them (only S3's native condition does).
- **Case and Unicode (L4).** A case-only rename (`a.txt` → `A.txt`) is 409 `exists` on a case-insensitive volume (the destination "exists"). Names are not
  Unicode-normalized: NFC and NFD spellings of one name are two entries on Linux and on S3 (visually identical names are possible) and one on APFS.
- **Windows (L5).** The OS storage is built for `/`-separated paths; a drive path such as `C:\data\x.txt` fails the name rule (backslash). Windows is not a
  supported platform for the filesystem API.
- **Tickets (L8)** are not bound to a path (§3 ticket); the stored identity of an in-memory cache keeps the issuing request object for 300 s.

## Changes after the review of 2026-12-30

One line per behaviour change (the Python and .NET ports follow these; the review is `wt-site/_reviews/files-node-review-2026-12-30.md`):

1. **SQLite subtrees** (delete, copy, move) match an exact, case-sensitive prefix; `%` and `_` are literal (§9).
2. **Paths are canonicalized centrally**: duplicate slashes collapse; a `.` or `..` segment is 403 `forbidden` on every route and storage (§1 Paths); locks use the canonical path.
3. **Overwrite never deletes the source**: move/copy with `overwrite` where the destination is or contains the source is 400 `invalid_target`; the "into itself" check also catches symbolic-link aliases and case variants on the OS storage (new optional provider member `identityOf`).
4. **OS storage**: a dangling symbolic link is 403 `forbidden`; no write goes through a link out of the root (also `uploadFile`, MCP, flows).
5. **Deleting `/`** is 400 `invalid_target` in `DELETE /rm` and `POST /rm` on every storage.
6. **S3 `CopySource`** is percent-encoded per key segment (§9).
7. **Truncated folder walk** (more than `maxVisited` entries, provider without `usagesUnder`): delete and move go through and the item carries `usage_unknown` (logged), like a provider that fails; `POST /usage` sets `warning`.
8. **Overwrite in move/copy** runs the delete guard on a destination folder (409 `in_use`, `onRemoved`), tells a provider that uses a replaced file (`onChanged`), and keeps the `usage_unknown` warning on the item.
9. **Multipart text fields** are limited to 4096 bytes (400 `invalid_request`); a JSON `PUT /write` body is limited to `min(maxUploadBytes, maxTextBytes)` (413 `too_large`).
10. **Zip**: effective limits 65 535 entries and 4 GiB − 64 MiB (settings capped, no ZIP64); entry names are sanitized (`\` → `_`, `.`/`..`/empty segments dropped).
11. **`write` and the legacy upload** apply the name rules to every parent folder they create; the MCP `fs_write` does too (it uses the same service). The flow step does when the host passes a writer.
12. **`HEAD /download`** needs `files:read` (with or without a ticket).
13. **A ticket without exactly one of `inline=1` / `attachment=1`** is 400 before any file access also on a server without sign-in.
14. **500 answers** carry the generic message `Internal server error` (`code: "internal"`); the detail is logged. The MCP tools do the same.
15. **JSON storage `move`** keeps the etag.
16. **Contract text**: `mkdir` checks every segment (§3 contradicted §1); `to` missing is 400, a `to` that does not exist is 404; `POST /usage` documents `warning`; ticket storage and re-validation are described; known limits (§10) written down.
17. **JSON and SQLite etags carry a generation** (the storage's creation: a value saved with the JSON tree, the root row's creation time in SQLite), so a storage made again (its file deleted or corrupt, counters back at 0) never gives a path the etag of other bytes; existing etags change once on the first start after the upgrade.
18. **A write to a path with missing parent folders creates them** on every storage (in-memory, JSON and SQLite answered 404 before; OS and S3 already did); case `write-parents`.
