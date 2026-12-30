# @qodalis/server-plugin-filesystem

Pluggable file storage plugin for [Qodalis server (Node.js)](https://github.com/qodalis-solutions/server-node). Defines the `IFileStorageProvider` interface and ships two built-in providers: in-memory and OS filesystem.

## Install

```bash
npm install @qodalis/server-plugin-filesystem
```

## Quick Start

```typescript
import { createQdServer } from '@qodalis/server-node';
import {
    FileSystemModule,
    InMemoryFileStorageProvider,
    OsFileStorageProvider,
} from '@qodalis/server-plugin-filesystem';

const { app } = createQdServer({
    configure: (builder) => {
        builder.addModule(new FileSystemModule());

        // Use the in-memory provider (volatile, data lost on restart)
        builder.setFileStorageProvider(new InMemoryFileStorageProvider());

        // Or use the OS filesystem provider with path whitelisting
        builder.setFileStorageProvider(
            new OsFileStorageProvider({
                allowedPaths: ['/home/user/data'],
            }),
        );
    },
});
```

## Providers

| Provider | Name | Persistence | Description |
|---|---|---|---|
| `InMemoryFileStorageProvider` | `in-memory` | None (volatile) | Tree structure held in memory; fast but lost on restart |
| `OsFileStorageProvider` | `os` | Disk | Delegates to the host OS filesystem with path-traversal protection |

### OS Provider Options

| Option | Type | Description |
|---|---|---|
| `allowedPaths` | `string[]` | Absolute directory paths the provider is allowed to access |

The OS provider validates every path against the allowlist using `realpath` resolution, preventing symlink-based path traversal attacks.

An allowed root itself can be listed and written into, but never removed, moved or used as a move target: `remove`, and `move` whose source or destination is an allowed root (after `realpath`, so a symlink to the root counts too), throw `PermissionDeniedError` (`403` on `DELETE /api/qd/fs/rm`). Entries inside the root are unaffected.

## IFileStorageProvider Interface

All providers implement the `IFileStorageProvider` interface:

| Method | Description |
|---|---|
| `list(path)` | List entries in a directory |
| `readFile(path)` | Read file contents as UTF-8 |
| `writeFile(path, content)` | Create or overwrite a file |
| `stat(path)` | Get file or directory metadata |
| `mkdir(path, recursive?)` | Create a directory |
| `remove(path, recursive?)` | Remove a file or directory |
| `copy(src, dest)` | Copy a file or directory tree |
| `move(src, dest)` | Move (rename) a file or directory |
| `exists(path)` | Check whether a path exists |
| `getDownloadStream(path)` | Get a readable stream for file download |
| `uploadFile(path, content)` | Upload raw bytes to a file path |

### Optional members

The members below are optional: a storage with only the ones above keeps working, the filesystem API takes the defaults from one helper,
`storageOps(provider)` (`provider-defaults.ts`). Implement one when your storage can do it cheaper than the default. A storage that
implements `etag` must put the same value in the `etag` of its `list` entries and `stat`.

| Method | Default when missing |
|---|---|
| `roots()` | one writable root `/` |
| `etag(path)` | `stat.etag`, else hex SHA-256 of `"<size>:<modified ISO>"`, first 32 characters (never a hash of the content). An etag is an opaque token; the built-in storages do better: S3 uses the object's own ETag, json and sqlite a change counter per file (every write changes it, `stat` and `list` read no content), OS the size and the mtime to the finest precision, in-memory a write counter |
| `readRange(path, start, end)` (inclusive) | the full stream, skipped and cut |
| `readBytes(path, max)` | the first bytes of the stream |
| `writeFileIf(path, content, { ifMatch?, ifNoneMatch? })` | compare the etag, then write, under a per-path lock of this process; throws `WriteConflictError` or `FileExistsError` (S3 uses its own `If-Match` / `If-None-Match`) |
| `search(root, q, { limit, maxVisited, timeoutMs })` | a bounded breadth-first walk over `list` that never enters an entry marked `symlink` |

`FileEntry` and `FileStat` have `etag` and `mime` (files only; the mime type comes from the extension, one table, `mimeOf` / `MIME_TABLE`,
unknown: `application/octet-stream`) and `FileEntry.symlink`. Bytes that are not text are stored unchanged by every built-in storage.

## HTTP API (`/api/qd/fs`)

Every route goes through the storage's path validation, the permission (`files:read` or `files:write` on a protected server) and
publishes `fs:changed` for changes. Errors are `{ error, code }` with a stable `code`. The exact behaviour, every case and the limits are in
[`CONTRACT.md`](./CONTRACT.md) (the Python and .NET servers are ported from it; the tests are `src/__tests__/fs-contract*.test.ts`).

| Route | Does |
|---|---|
| `GET /roots` | the top-level folders `{ items: [{ path, name, writable }] }` |
| `GET /ls?path` | `{ entries }`; with `page`/`size`: `{ items, total }`, `q`, `sort=name\|size\|modified\|type`, `dir`, `kind=all\|file\|directory\|image\|video\|audio\|font\|document`, `hidden=0\|1` (folders first) |
| `GET /stat?path`, `GET /cat?path` | metadata with `etag` and `mime`; text (413 over `maxTextBytes`, 415 not UTF-8), both with an `ETag` header |
| `PUT /write?path` | raw bytes or `{ content }`; `If-Match: "<etag>"` (412 `conflict`) or `If-None-Match: *` (409 `exists`); neither: 428 |
| `POST /rename`, `POST /move`, `POST /copy` | `{ path, name }`; `{ from[], to, overwrite? }` with per item results |
| `GET /download?path[&inline=1\|&attachment=1]` | `ETag`, `Accept-Ranges`, one `Range` (206 / 416), `If-None-Match` (304), `If-Range`; `inline=1` is `inline` with `nosniff` and a sandbox CSP (a PDF gets the same policy without `sandbox`, browsers refuse to show a sandboxed PDF); `attachment=1` forces a download |
| `POST /upload` | several `file` parts, `path` = folder, `conflict=fail\|replace\|rename`, `relativePath` per file for folder uploads; one file with no `conflict` is the old form; limits are enforced while the bytes stream (`maxUploadBytes` per file, `maxUploadTotalBytes` for the request: 413 `too_large`, nothing stored) |
| `POST /zip` | `{ paths, name? }`, streams a zip (limits checked before the first byte; symbolic links are never followed) |
| `GET /search?path&q&page&size` | recursive name search, `{ items, total, truncated }` (stops at `maxVisited` entries or 5 s) |
| `POST /ticket` | `{ ticket, expiresIn: 300 }`: a 5 minute ticket that only `GET /download?path&ticket=` accepts, with exactly one of `inline=1` (`<img>`, `<video>`, PDF in a tab; ranges work) or `attachment=1` (a plain download link); neither or both: 400 `invalid_request`; wrong, expired or ended: 401 `invalid_ticket`; permission and session re-checked on every use |
| `POST /usage` | `{ paths }` → where each file is used by other plugins |
| `DELETE /rm?path`, `POST /rm` | delete; a used file is 409 `in_use` unless `force=1` |
| `POST /mkdir` | create a folder (and parents) |

Batch routes (`move`, `copy`, `POST /rm`, `upload`) answer `{ results: [...] }`, one entry per item in request order (`{ from, path?, ... }` or
`{ from, error, code }`); 200 when at least one worked. Names (create, rename, upload, zip) are 1 to 255 characters without `/`, `\`, control
characters (U+0000-001F, U+007F-009F), `.`/`..`, edge spaces or a trailing dot: 400 `invalid_name`.

Every route that changes something writes one audit entry (`fs.write`, `fs.upload`, `fs.mkdir`, `fs.rename`, `fs.move`, `fs.copy`,
`fs.delete`) with the paths, never the content.

Settings (`config get filesystem`, live): `maxUploadBytes` (100 MiB), `maxTextBytes` (2 MiB), `maxUploadFiles` (50), `maxUploadTotalBytes`
(1 GiB), `maxZipEntries` (10 000), `maxZipBytes` (1 GiB), `maxVisited` (20 000), `searchTimeoutMs` (5000). In code: `setFileStorageProvider(provider, { ...limits })`.

The logic is one `FileService` (`src/filesystem/file-service.ts` of `@qodalis/server-node`), shared by the routes and the MCP tools
(`fs_list`, `fs_stat`, `fs_read`, `fs_search`, `fs_usage`, `fs_write` with `ifMatch` / `createOnly`, `fs_mkdir`, `fs_delete` with `force`,
`fs_rename`, `fs_move`, `fs_copy`); plugins get it as the service `filesystem.files`.

## File usage (for plugins that link to files)

A plugin that keeps links to files (a site's media, an article's cover) registers a usage provider, so Files can warn before breaking a used
file and the links follow a move or a rename:

```typescript
import { registerFileUsageProvider } from '@qodalis/server-plugin-filesystem';

const unregister = registerFileUsageProvider({
    plugin: 'site',
    // where each of these files is used (leave out the unused ones)
    usages: async (paths) => new Map([['/media/a.png', [{ plugin: 'site', label: 'Site Blog: 3 pages', link: '/sites/1/media' }]]]),
    // optional: every used file below a folder (else the API walks the folder and calls `usages`)
    usagesUnder: async (folder) => new Map(),
    onMoved: async (from, to) => { /* follow the file */ },
    onRemoved: async (path) => { /* mark the link missing */ },
    onChanged: async (path) => { /* refresh the link */ },
});
```

`DELETE /rm`, `POST /rm`, `move`, `rename` and overwriting writes consult it. A provider that throws never blocks an operation: it goes
through with `warning: 'usage_unknown'`. The registry is also the plugin service `filesystem.usage`. Changes made outside the API (someone
edits the disk or the bucket) are not seen.

## Custom Providers

Implement `IFileStorageProvider` to create your own storage backend (the original members are enough, see Optional members). See the companion packages for examples:

- `@qodalis/server-plugin-filesystem-json` -- JSON file persistence
- `@qodalis/server-plugin-filesystem-s3` -- Amazon S3 storage
- `@qodalis/server-plugin-filesystem-sqlite` -- SQLite database storage

## Console page

The Qodalis Console's Filesystem page is `@qodalis/console-module-filesystem`, copied into this package at build
(`console/`, `npm run copy-console`: the sibling `qodalis-console/modules/filesystem/dist`,
else the npm package) and served at `/qd/modules/filesystem` (outside the API, so the Console loads it without a token); it shows for
users with `files:read`. The server registers it when a file storage provider is set (it serves the filesystem API). `builder.setConsoleModuleDir('filesystem', dir)` serves another build, `false` leaves the page out.

## Terminal commands

No server-side command: the web CLI drives `/api/qd/fs/*` (the MCP `fs_*` tools and a future command use the same `FileService`) (`files:read` for reading, `files:write` for changes on a
protected server) through [`@qodalis/cli-scp`](https://www.npmjs.com/package/@qodalis/cli-scp):

| Command | Permission | Does |
|---|---|---|
| `scp ls <server> <path>`, `scp cat <server> <path>`, `scp stat <server> <path>` | `files:read` | Lists a directory, prints a file, shows its details |
| `scp download <server> <remote> [local]` (`get`), `scp <server>:<remote> [local]` | `files:read` | Downloads into the virtual file system (`--save`: through the browser) |
| `scp upload <server> <local> <remote>` (`put`), `scp <local> <server>:<remote>` | `files:write` | Uploads from the virtual file system (`--local`: a file you pick) |
| `scp mkdir <server> <path>`, `scp rm <server> <path>` | `files:write` | Creates a directory, deletes a file |

The `ls`, `cat`, `cd`, ... commands of `@qodalis/cli-files` work on the browser's own file system, not the server's.
Allowed paths are a setting too: `config get filesystem` (core `config` command).

## Install from the Console

Installable at runtime from the Qodalis Console's Plugin store tab (Server plugins) or `admin plugins install filesystem`
([admin plugin](../admin/README.md#server-plugins-from-the-plugin-store)): the server installs the npm package into `<dataDir>/server-plugins` and loads it at the next
start, no code ([runtime plugins](../../README.md#server-plugins-installed-at-runtime)). Its entry (`qodalis.entry`, `dist/plugin.js`) sets the filesystem API's storage to folders of the server's disk (an `OsFileStorageProvider`), wrapped read-only unless `readOnly` is off.

| Setting | Type | Default | |
|---|---|---|---|
| `roots` | string[] | `[]` | Absolute folders served; none: nothing is served |
| `readOnly` | boolean | `true` | Uploads, new folders and deletes are refused (403) |

The settings are the provider `filesystem-os` (`config set filesystem-os.settings.roots '["/srv/files"]'`), not
`filesystem`: that one is the server's own description of the storage in use. Every setting needs a restart. Refused
when the host (or another plugin) already set the storage. `readOnlyFileStorage(provider)` wraps any storage in code too.

## License

MIT
