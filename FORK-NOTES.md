# Fork notes

Private fork of [rsomani95/logseq-reference-manager](https://github.com/rsomani95/logseq-reference-manager)
v0.3.0 (MIT). Upstream remains the reference; this file records only what changed
here and why, so the diff stays explainable.

## 1. PDFs are copied into the graph instead of linked from Zotero

**Files:** `src/services/materialize-pdf-asset.ts` (new),
`src/services/handle-zot-db.ts`, `src/services/asset-url.ts`,
`src/services/find-pdf-asset.ts`

Upstream creates an asset block whose `:logseq.property.asset/external-url` points
at Zotero's storage file and never writes anything into the graph. Logseq's sync
worker queues an `:update-asset` op for every asset block that gains a checksum
(`worker/sync/asset_db_listener.cljs`) and then reads `assets/<uuid>.<ext>` to
upload it (`process-asset-op!` in `worker/sync/assets.cljs`). With no local file
that read fails on every pass, so a synced graph accumulates a permanent
"missing asset files" row per imported PDF and other devices never receive the
file. Only the *download* path exempts external-url assets
(`remote-asset-download-candidates`); the upload path does not.

This fork instead:

1. reads the PDF bytes from Zotero's copy,
2. writes them to the graph's own `assets/<uuid>.pdf` via the host's
   `write_assetsdir_file` API (reached through the same
   `logseq._execCallableAPIAsync` bridge `@benjypng/logseq-request` uses for
   `exper_request`),
3. creates the asset block with `customUUID`, `type`/`size`/`checksum` (SHA-256
   of the **bytes**, matching Logseq's own algorithm) plus the
   `logseq.class/Asset` tag.

The result is an ordinary asset: sync uploads it, records `remote-metadata`, and
the missing-file row never appears. Annotation discovery resolves native assets
from the graph dir and still understands older external-url pages.

Deliberate limits:

- **Desktop filesystem graphs only.** Elsewhere `App.getCurrentGraph().path` is
  `memory://…` and the host's binary-write branch is skipped, so the PDF falls
  back to a plain markdown link (no asset, no annotations).
- **No external-url fallback.** Any failure (non-desktop, unreadable file, over
  Logseq's 200 MiB `max-asset-size`, host API unavailable) yields a plain link
  plus one warning toast. Re-creating an external-url asset would restore exactly
  the state that cannot sync.
- **Existing pages are not migrated.** Pages imported before this change keep
  their external-url asset blocks and their missing-file rows; annotation sync
  still works on them. Re-import does not rewrite existing pages, so converting
  them means deleting the page (and purging it from Recycle) and importing again.

## 2. Re-entrant picks in the search popup are ignored

**File:** `src/features/search-item/index.tsx`

The import popup stays interactive while an import is in flight, so a second
click/Enter could re-enter `handlePick` and write the page ref twice
(`[[uuid]][[uuid]]` in the source block). An `importInFlightRef` guard, released
in `finally`, prevents overlapping picks. This is defensive only: the root cause
of the observed doubled ref was never confirmed, and nothing here fixes an
already-doubled block.

## Verified live

2026-12-10, Logseq 2.0.4 desktop, synced DB graph, Zotero 7+:

- Imported one annotated paper. Block `85fd4bef-56cc-4311-95e8-41b971737747` produced
  `<graph>/assets/85fd4bef-56cc-4311-95e8-41b971737747.pdf` — 5,510,410 bytes,
  SHA-256 `578b4f33…bd257`, **byte-identical** to the Zotero original in
  `~/Zotero/storage/6E6NNXUB/`. So the host write channel is reachable, the file
  lands at the uuid Logseq expects, and the checksum Logseq stores is the file's.
- PDF opens in Logseq's viewer with the imported highlights drawn on the page.
- Sync completed with no "missing asset files" row.

Still unverified: download on a second device (never observed), and a write that
exceeds the SDK bridge's 10 s timeout (large PDF → falls back to a plain link).

## Verifying a build

```sh
bun install
./node_modules/.bin/tsc --noEmit   # NOT `bunx tsc`: it pulls TS 7, which rejects tsconfig baseUrl
./node_modules/.bin/biome check src
bun test
bun run build                      # -> dist/
```

Then Logseq → Settings → Advanced → Developer mode → Plugins → **Load unpacked
plugin** → this directory. Plugin id is unchanged (`logseq-reference-manager`), so
existing settings and the `:plugin.property.logseq-reference-manager/*` namespace
carry over.

Smoke test after loading: import one item with an annotated PDF and confirm

- exactly one `[[…]]` ref in the source block,
- the PDF block opens in Logseq's viewer with the highlight blocks drawn on the page,
- the file exists at `<graph>/assets/<block-uuid>.pdf`,
- the sync panel shows no "missing asset files" row for it,
- on a second device (or after a sync round-trip) the PDF downloads and opens.
