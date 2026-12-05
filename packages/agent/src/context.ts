/**
 * Bağlam penceresi yönetimi: konuşma pencereyi doldurmaya yaklaşınca eski tool sonuçlarının içeriği
 * kısa bir notla değiştirilir. Kısaltma öneki değiştirdiği için önbelleği bir kez geçersiz kılar; bu yüzden
 * her çağrıda değil, yalnızca eşik aşılınca ve hedefe kadar topluca yapılır.
 */
import type { Message, ToolResultBlock } from './messages'
import { estimateTextTokens } from './usage'

/** Kısaltılan tool sonucunun yerine geçen metin. */
export const TRIMMED_RESULT = '[Earlier tool output removed to free up context. Run the tool again if you still need it.]'
const SNAPSHOT_URL_RE = /^Tab: \d+ of \d+\nURL: (.+)\nTitle: (.*)$/m

function isBrowserSnapshot(content: string): boolean {
  return SNAPSHOT_URL_RE.test(content)
}

function summarizeSnapshot(content: string): string {
  const m = SNAPSHOT_URL_RE.exec(content)
  if (!m) return '[Earlier browser snapshot omitted.]'
  const url = m[1].trim()
  const title = m[2].trim()
  return `[Earlier browser snapshot omitted — URL: ${url}${title ? `, Title: ${title}` : ''}]`
}

/**
 * Geçmişteki eski tarayıcı snapshot'larını ve ekran görüntülerini budar: son `keepSnapshots`
 * snapshot ile son `keepImages` tool görseline dokunmaz, daha eskilerini tek satırlık özete indirger.
 * Hem bağlam/token şişmesini engeller hem de modelin eski `ref` numaralarını karıştırmasını önler.
 */
export function pruneBrowserSnapshots(
  messages: readonly Message[],
  keepSnapshots = 2,
  keepImages = 1
): { messages: Message[]; pruned: number } | null {
  const snapshotLocs: { msg: number; blk: number }[] = []
  const imageLocs: { msg: number; blk: number }[] = []
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i].content
    for (let j = 0; j < content.length; j++) {
      const block = content[j]
      if (block.type !== 'tool_result') continue
      if (isBrowserSnapshot(block.content)) snapshotLocs.push({ msg: i, blk: j })
      if (block.images && block.images.length > 0) imageLocs.push({ msg: i, blk: j })
    }
  }
  const pruneSnapSet = new Set(
    snapshotLocs.slice(0, Math.max(0, snapshotLocs.length - keepSnapshots)).map((l) => `${l.msg}:${l.blk}`)
  )
  const pruneImgSet = new Set(
    imageLocs.slice(0, Math.max(0, imageLocs.length - keepImages)).map((l) => `${l.msg}:${l.blk}`)
  )
  if (pruneSnapSet.size === 0 && pruneImgSet.size === 0) return null

  let pruned = 0
  const result = messages.map((message, i) => {
    let changed = false
    const content = message.content.map((block, j) => {
      if (block.type !== 'tool_result') return block
      const key = `${i}:${j}`
      const dropSnap = pruneSnapSet.has(key)
      const dropImg = pruneImgSet.has(key)
      if (!dropSnap && !dropImg) return block
      changed = true
      pruned++
      const next: ToolResultBlock = {
        ...block,
        ...(dropSnap ? { content: summarizeSnapshot(block.content) } : {})
      }
      if (dropImg) delete next.images
      return next
    })
    return changed ? { ...message, content } : message
  })
  return pruned > 0 ? { messages: result, pruned } : null
}

export interface ContextLimits {
  /** Modelin bağlam penceresi (token). */
  window: number
  /** Pencerenin bu oranı aşılınca kısaltma başlar. */
  trimAt?: number
  /** Kısaltma, bağlam bu orana inene kadar sürer. */
  target?: number
  /** Son bu kadar tool sonucuna dokunulmaz; model az önce okuduğunu kaybetmesin. */
  keepRecent?: number
  /**
   * Kısaltmadan sonra bağlam hâlâ pencerenin bu oranını aşıyorsa geçmiş özetlenerek sıkıştırılır.
   * `1` (ya da üstü) sıkıştırmayı kapatır. Varsayılan 0.8.
   */
  compactAt?: number
}

const DEFAULT_TRIM_AT = 0.7
const DEFAULT_TARGET = 0.5
const DEFAULT_KEEP_RECENT = 6

export interface TrimResult {
  messages: Message[]
  /** Kısaltılan tool sonucu sayısı. */
  trimmed: number
  /** Kazanılan tahmini token. */
  saved: number
}

/**
 * `tokens` (şu anki bağlam boyu) eşiği aşıyorsa en eski tool sonuçlarından başlayarak kısaltır.
 * Eşik aşılmadıysa ya da kısaltılacak sonuç yoksa `null`. Girdi değiştirilmez.
 */
export function trimToolResults(messages: readonly Message[], tokens: number, limits: ContextLimits): TrimResult | null {
  const { window } = limits
  if (window <= 0 || tokens < window * (limits.trimAt ?? DEFAULT_TRIM_AT)) return null
  const goal = window * (limits.target ?? DEFAULT_TARGET)
  const stubTokens = estimateTextTokens(TRIMMED_RESULT)

  // Dokunulmayacak son sonuçlar
  let protectedCount = limits.keepRecent ?? DEFAULT_KEEP_RECENT
  const protectedFrom = new Map<number, number>()
  for (let i = messages.length - 1; i >= 0 && protectedCount > 0; i--) {
    const results = messages[i].content.filter((block) => block.type === 'tool_result').length
    if (results === 0) continue
    protectedFrom.set(i, Math.max(0, results - protectedCount))
    protectedCount -= Math.min(results, protectedCount)
  }

  const result = [...messages]
  let saved = 0
  let trimmed = 0
  for (let i = 0; i < result.length && tokens - saved > goal; i++) {
    const message = result[i]
    let resultIndex = 0
    let changed = false
    const content = message.content.map((block) => {
      if (block.type !== 'tool_result') return block
      const index = resultIndex++
      const limit = protectedFrom.get(i)
      if (limit !== undefined && index >= limit) return block
      if (tokens - saved <= goal || block.content === TRIMMED_RESULT) return block
      const gain = estimateTextTokens(block.content) - stubTokens
      if (gain <= 0) return block
      saved += gain
      trimmed++
      changed = true
      const next: ToolResultBlock = { ...block, content: TRIMMED_RESULT }
      delete next.images
      return next
    })
    if (changed) result[i] = { ...message, content }
  }
  return trimmed > 0 ? { messages: result, trimmed, saved } : null
}
