/**
 * Bounded in-process cache of recently seen messages, keyed by the wire ids a
 * 引用 (quote) can point at.
 *
 * iLink replays only an empty shell for a quoted message: `ref_msg.message_item`
 * carries ids (`type = 0`) but no body, which is a server-side limitation, not a
 * parsing gap. The one thing that still works is remembering the message when we
 * saw it ourselves — the user's earlier message, or the bot's own echo of what
 * it just sent — and resolving the quoted id against that.
 *
 * Entries are added from every poll response (echoes included) and evicted
 * oldest-first, so memory stays bounded on a long-running channel.
 */

import fs from 'node:fs'
import path from 'node:path'
import { stateDir } from './state.js'
import { mediaFromItem } from './transport/ilink.js'

const MAX_ENTRIES = 2000
const CACHE_FILE = 'message-cache.json'
const SAVE_DELAY_MS = 2_000

/** @type {Map<string, { text: string, kind: string, at: number }>} */
const cache = new Map()
let loaded = false
/** @type {NodeJS.Timeout | undefined} */
let saveTimer

const MEDIA_KINDS = { 2: 'image', 3: 'voice', 4: 'file', 5: 'video' }

function cachePath() {
  return path.join(stateDir(), CACHE_FILE)
}

/** Load the persisted cache once, so a quote still resolves across a restart. */
function loadOnce() {
  if (loaded) return
  loaded = true
  try {
    const rows = JSON.parse(fs.readFileSync(cachePath(), 'utf8'))
    if (!Array.isArray(rows)) return
    for (const row of rows.slice(-MAX_ENTRIES)) {
      const id = typeof row?.id === 'string' ? row.id.trim() : ''
      if (id === '' || typeof row?.text !== 'string') continue
      cache.set(id, { text: row.text, kind: String(row.kind ?? 'text'), at: Number(row.at ?? 0) })
    }
  } catch {
    // No cache yet, or an unreadable one: start empty rather than fail a turn.
  }
}

/** Persist soon, off the message path; a cache miss is not worth a failed reply. */
function scheduleSave() {
  if (saveTimer !== undefined) return
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    try {
      const rows = [...cache.entries()].map(([id, value]) => ({ id, ...value }))
      fs.mkdirSync(path.dirname(cachePath()), { recursive: true })
      fs.writeFileSync(cachePath(), JSON.stringify(rows), { mode: 0o600 })
    } catch {
      // keep serving from memory
    }
  }, SAVE_DELAY_MS)
  saveTimer.unref?.()
}

/**
 * What a quote can show for one item: its text, the media kind it carried, and
 * — for media — the CDN reference needed to fetch the picture back. Storing the
 * reference is what lets a quoted image arrive as an image instead of a note
 * saying "引用了图片".
 */
function describeItem(item) {
  const text = String(item?.text_item?.text ?? '').trim()
  if (text !== '') return { text, kind: 'text' }
  const media = mediaFromItem(item)
  if (media !== null) return { text: '', kind: media.kind, media }
  const kind = MEDIA_KINDS[Number(item?.type ?? 0)]
  return kind === undefined ? null : { text: '', kind }
}

function store(id, value, at) {
  cache.delete(id)
  cache.set(id, { ...value, at })
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  scheduleSave()
}

/**
 * Remember every id an inbound message exposes: each item's `msg_id`, and the
 * envelope's `message_id` carrying the first item's content. Safe to call for
 * bot echoes too — that is how a reply the user quotes later is recovered.
 */
export function rememberInbound(raw) {
  loadOnce()
  const items = Array.isArray(raw?.item_list) ? raw.item_list : []
  const at = Number(raw?.create_time_ms ?? Date.now())
  let first = null
  for (const item of items) {
    const found = describeItem(item)
    if (found === null) continue
    if (first === null) first = found
    const id = String(item?.msg_id ?? '').trim()
    if (id !== '') store(id, found, at)
  }
  const envelopeId = String(raw?.message_id ?? '').trim()
  if (envelopeId !== '' && first !== null) store(envelopeId, first, at)
}

/**
 * Remember a message the bot sent, under the client id it carried and under the
 * id the server returned (when it returns one). The server does not echo bot
 * messages back through getUpdates, so this is the only record of them — and a
 * user quoting the bot's own reply points at exactly one of these ids.
 * For media, `extra.path` is the local file we uploaded, so a quoted picture is
 * re-sent from disk instead of a dead CDN reference.
 */
export function rememberOutbound(id, text, extra = {}) {
  loadOnce()
  const key = String(id ?? '').trim()
  const body = String(text ?? '').trim()
  const localPath = typeof extra?.path === 'string' ? extra.path.trim() : ''
  if (key === '') return
  if (body === '' && localPath === '') return
  store(key, {
    text: body,
    kind: String(extra?.kind ?? 'text'),
    ...(localPath === '' ? {} : { path: localPath }),
  }, Date.now())
}

/** How much of an id two spellings must share before we accept them as one. */
const PREFIX_MATCH = 12

/** Resolve one quoted id, or null when it was never seen (or already evicted). */
export function lookupMessage(id) {
  loadOnce()
  const key = String(id ?? '').trim()
  if (key === '') return null
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  // A 19-digit id that arrived as a JSON number loses its last digits before we
  // ever see it, so an exact key can miss an id we did store. A long shared
  // prefix is still unique inside a bounded cache; an ambiguous prefix is a
  // miss rather than a guess.
  if (key.length < PREFIX_MATCH) return null
  const prefix = key.slice(0, PREFIX_MATCH)
  let found
  for (const [candidate, value] of cache) {
    if (!candidate.startsWith(prefix)) continue
    if (found !== undefined) return null
    found = value
  }
  return found ?? null
}

/** Test/teardown helper: drop every remembered message in memory. */
export function clearMessageCache() {
  cache.clear()
}

/** Number of remembered messages (diagnostics and tests). */
export function messageCacheSize() {
  loadOnce()
  return cache.size
}
