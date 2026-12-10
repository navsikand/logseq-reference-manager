/**
 * Write a Zotero PDF into the graph's own `assets/` dir and register it as a
 * real (native) Logseq asset — instead of pointing an asset block at Zotero's
 * storage through `:logseq.property.asset/external-url`.
 *
 * Why
 * ---
 * Logseq's sync worker queues an `:update-asset` op for every asset block that
 * gains a checksum (`worker/sync/asset_db_listener.cljs`) and then reads
 * `assets/<uuid>.<ext>` to upload it (`process-asset-op!` in
 * `worker/sync/assets.cljs`). An external-url asset has no such file, so the
 * read fails on every pass: `read-asset-failed` → the sync panel shows a
 * permanent "missing asset files" row, one per imported PDF, and other devices
 * never receive the file. Only the *download* path exempts external-url assets
 * (`remote-asset-download-candidates`); the upload path does not, so the row is
 * structural rather than cosmetic. Writing the bytes in makes the asset
 * ordinary: sync uploads it, records `remote-metadata`, and the row clears.
 *
 * How the write is possible
 * -------------------------
 * The plugin SDK exposes no asset-write API, but the host exports
 * `write_assetsdir_file` (`logseq/api.cljs` → `logseq/api/plugin.cljs`), which
 * resolves the graph's assets dir and, for binary payloads on Electron, routes
 * to `window.apis.writeFileBytes`. It is reachable from the plugin iframe
 * through the same generic bridge `@benjypng/logseq-request` already uses:
 * `logseq._execCallableAPIAsync(name, ...args)`.
 *
 * Constraints enforced here
 * -------------------------
 * - Desktop filesystem graphs only. Elsewhere `App.getCurrentGraph().path` is
 *   `memory://…` and the host's binary branch is skipped (a text write would
 *   corrupt the file), so we refuse rather than write garbage.
 * - The asset block must carry all three required properties together —
 *   `type :string`, `checksum :string`, `size :int`
 *   (`deps/db/.../malli_schema.cljs` `asset-block`, non-optional). Logseq's own
 *   checksum is SHA-256 hex of the *file bytes*, so we hash the bytes the same
 *   way; hashing the path (what this fork did before) satisfies no one.
 * - Logseq drops sync uploads over `max-asset-size` (200 MiB), so we refuse to
 *   create a native asset above it instead of queueing an upload that vanishes.
 * - `remote-metadata` is never pre-set: the upload is what establishes it.
 */
import type { BlockEntity } from '@logseq/libs/dist/LSPlugin'

import { sha256HexOfBytes } from './asset-url'

/** Mirrors `max-asset-size` in `deps/common/src/logseq/common/config.cljs`. */
export const MAX_SYNCABLE_ASSET_BYTES = 200 * 1024 * 1024

export interface MaterializedPdfAsset {
  /** The asset block the plugin just created (tagged `logseq.class/Asset`). */
  block: BlockEntity
  /** Absolute path of the file now inside the graph, for annotation extraction. */
  absPath: string
}

interface HostAssetWrite {
  _execCallableAPIAsync?: (name: string, ...args: unknown[]) => Promise<unknown>
}

/** Join path segments using the separator the graph root already uses. */
const joinPath = (...parts: string[]): string => {
  const separator = parts[0]?.includes('\\') ? '\\' : '/'
  return parts
    .filter((part) => part.length > 0)
    .map((part, i) =>
      i === 0
        ? part.replace(/[\\/]+$/, '')
        : part.replace(/^[\\/]+/, '').replace(/[\\/]+$/, ''),
    )
    .join(separator)
}

/**
 * Absolute graph root, or null outside a desktop filesystem graph (`memory://`
 * on web/mobile, and the demo graph returns no graph object at all).
 */
const graphRoot = async (): Promise<string | null> => {
  const graph = (await logseq.App.getCurrentGraph()) as
    | { path?: string }
    | null
    | undefined
  const path = graph?.path
  if (!path || path.startsWith('memory://')) return null
  return path
}

/** Path of a native asset's file inside a known assets dir. */
export const joinAssetPath = (
  assetsRoot: string,
  assetUuid: string,
  ext: string,
): string => joinPath(assetsRoot, `${assetUuid}.${ext.toLowerCase()}`)

/** Absolute path a native asset's file is expected at, for a given graph root. */
export const nativeAssetAbsPath = (
  root: string,
  assetUuid: string,
  ext: string,
): string => joinAssetPath(joinPath(root, 'assets'), assetUuid, ext)

/**
 * Graph assets dir, or null when unavailable. Used by annotation discovery to
 * resolve native PDF assets; callers must treat null as "no native assets".
 */
export const graphAssetsRoot = async (): Promise<string | null> => {
  const root = await graphRoot()
  return root ? joinPath(root, 'assets') : null
}

/**
 * Whether materialization can be attempted at all. Deliberately does NOT probe
 * by writing: on non-Electron the host would happily do a *text* write, so a
 * successful write is not evidence of binary support.
 */
export const canMaterializePdfAssets = async (): Promise<boolean> => {
  // SAFETY: the SDK's public typings omit `_execCallableAPIAsync`, but the
  // plugin-iframe `logseq` global is an LSPluginUser instance that exposes it
  // (libs/src/LSPlugin.user.ts). The typeof check below is the real guard.
  const host = logseq as unknown as HostAssetWrite
  if (typeof host._execCallableAPIAsync !== 'function') return false
  return (await graphRoot()) !== null
}

/**
 * Write `bytes` as `<uuid>.<ext>` into the graph's assets dir and create the
 * asset block that names it.
 *
 * Throws on every failure path — the caller decides what the page looks like
 * then (this fork falls back to a plain markdown link, never to an
 * external-url asset, because that is exactly the state that cannot sync).
 *
 * Note: if the write succeeds but the block insert fails, the file is left
 * behind as an orphan in `assets/`. That is the harmless direction to fail in.
 */
export const materializePdfAsset = async (
  parentUuid: string,
  title: string,
  bytes: Uint8Array,
  ext: string,
): Promise<MaterializedPdfAsset> => {
  if (bytes.byteLength === 0) throw new Error('PDF is empty')
  if (bytes.byteLength > MAX_SYNCABLE_ASSET_BYTES) {
    throw new Error(
      `PDF is ${Math.round(bytes.byteLength / (1024 * 1024))} MB, above Logseq's 200 MB sync limit`,
    )
  }

  const root = await graphRoot()
  if (!root) throw new Error('Not a desktop filesystem graph')

  // SAFETY: same untyped host bridge as canMaterializePdfAssets; the typeof
  // check immediately below refuses to call anything that is not a function.
  const host = logseq as unknown as HostAssetWrite
  if (typeof host._execCallableAPIAsync !== 'function') {
    throw new Error('Host asset-write API unavailable')
  }

  const assetUuid = crypto.randomUUID()
  const fileName = `${assetUuid}.${ext.toLowerCase()}`
  const written = await host._execCallableAPIAsync(
    'write_assetsdir_file',
    fileName,
    bytes,
    '',
  )
  // A timeout (the SDK bridge gives up after 10s) leaves the on-disk state
  // unknown, so a missing path is reported as an error rather than assumed.
  if (typeof written !== 'string' || written.length === 0) {
    throw new Error('Asset write returned no path')
  }

  const checksum = await sha256HexOfBytes(bytes)
  const block = await logseq.Editor.insertBlock(parentUuid, title, {
    sibling: false,
    customUUID: assetUuid,
    properties: {
      'logseq.property.asset/type': ext.toLowerCase(),
      'logseq.property.asset/size': bytes.byteLength,
      'logseq.property.asset/checksum': checksum,
    },
  })
  if (!block?.uuid) throw new Error('Asset block was not created')

  await logseq.Editor.addBlockTag(block.uuid, 'logseq.class/Asset')

  return {
    block,
    absPath: nativeAssetAbsPath(root, assetUuid, ext),
  }
}
