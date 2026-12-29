# Parity fixtures: what each server writes and the others read

Three servers share the vault's files. Each one writes a folder of demo files with a generator; the other two read it with their real code and compare it with `manifest.json`.

| Folder | Written by | Read by | Where |
|---|---|---|---|
| `node-written/` | Node (`scripts/generate-node-written.ts`, `npx tsx scripts/generate-node-written.ts <folder>`) | Python, .NET | kept in `cli-server-python/tests/fixtures/node-written/` (copy it into .NET's tests too) |
| `python-written/` | Python | Node (`src/__tests__/secrets-parity-read.test.ts`), .NET | `src/__tests__/fixtures/python-written/` here |
| `dotnet-written/` | .NET | Node (same test), Python | `src/__tests__/fixtures/dotnet-written/` here |

A folder that is not here is skipped by the Node test (visible as skipped). Demo values only.

## Layout of a folder (same names for all three servers)

```
manifest.json
store/secrets.json                 a file secrets store
export/secrets-export.qcli         the export file of that store, with the history, sealed with the passphrase
journal-writing/secrets.json       a folder rename cut in the phase "writing"   ($rename-journal folder)
journal-deleting/secrets.json      a folder rename cut in the phase "deleting"
connections/connections.json       a stored connection main-db (postgres) ...
connections/secrets.json           ... and its managed secret connection:main-db:password
secrets-usage.json                 the use counters of two secrets
mounts/mounts.json                 optional: a mount record (`{ "format": 1, "items": [...], "meta": {} }`)
```

Keys given to the reader: the master key is `manifest.masterKeyHex` (32 bytes of `0x07`), handed to the store as the environment variable `QCLI_SECRETS_KEY` (no `secrets.key` file, nothing generated); the export passphrase is `manifest.passphrase` (`demo-passphrase-123`). Time is fixed at `2026-12-29T10:00:00.000Z`. Secret values are made up.

## `manifest.json` (exactly the shape of `node-written/manifest.json`)

```
node | python | dotnet     the commit/version that wrote the folder (informational)
masterKeyHex, passphrase
store: names (sorted), apiKey ("demo/api-key" value), dbUsername, dbPassword (current), dbVersion, dbPasswordV1, dbPasswordV2,
       dbProdVersion, dbProdPassword ("demo/db@prod", environment value, version 1), folderRules (rules of folder "demo": [{subject, actions}]),
       types? (optional: { name: type } for every secret)
export: names (sorted, "name@environment" for environment values), count
journal-writing / journal-deleting: phase, names (sorted, in the file), folders (sorted, in the file, "$rename-journal" included),
       recovered: { names, folders, valueOfFirst } = what a server that starts on the file ends with (recovery completes the rename:
       "writing" rolls back to old/*, "deleting" finishes at new/*); valueOfFirst = value of the first recovered name
connections: name, type, kind, connectionString, settings, managedSecret: { name, managed, value }
usage: { "<secret>": [[consumer, count], ...] }   in the order the counters are listed
mounts?: { file: "mounts/mounts.json", ids: [mount ids] }   optional
```

The demo data (what the generator writes): `demo/api-key` text `api-demo-1`; `demo/db` login `app-demo` / `pw-demo-1`, then password `pw-demo-2` (version 2); `demo/db@prod` `app-prod` / `pw-prod-1`; folder `demo` with the rule `group readers: read`; journals over `old/a` = `value-of-a-demo-1`, `old/b` = `value-of-b-demo-1` renamed to `new`; connection `main-db` with password `pw-demo-conn-1`; usage `demo/api-key` by `flow:nightly` (2) and `setting:weather/api/apiKey` (1), `demo/db` by `connection:main-db` (1).
