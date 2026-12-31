/**
 * 全局图片生成持久化限速器：
 * - 单一串行队列（强制并发=1，所有图片任务与重试共用）
 * - 任意连续 120 秒窗口内最多提交 3 张图片（窗口按 121 秒留安全余量）
 * - 相邻两次提交间隔至少 41.5 秒
 * - 提交时间戳在发包前即同步落盘（失败或超时请求同样占额，跨进程/重启持续生效）
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from '../utils/paths.js'
import { logTaskProgress } from '../utils/task-logger.js'

export interface ImageRateLimitEntry {
  ts: number
  iso: string
  taskId: number
  note?: string
}

interface RateLimitState {
  windowMs: number
  maxPerWindow: number
  minGapMs: number
  cooldownUntil?: number
  entries: ImageRateLimitEntry[]
}

const DEFAULT_WINDOW_MS = 121_000
const DEFAULT_MAX_PER_WINDOW = 3
const DEFAULT_MIN_GAP_MS = 41_500

let mutex: Promise<void> = Promise.resolve()

export function getImageRateLimitStorePath(): string {
  return process.env.HUOBAO_IMAGE_RATE_LIMIT_FILE || path.join(DATA_ROOT, 'image-rate-limit.json')
}

function readState(filePath: string): RateLimitState {
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      if (raw && Array.isArray(raw.entries)) {
        return {
          windowMs: DEFAULT_WINDOW_MS,
          maxPerWindow: DEFAULT_MAX_PER_WINDOW,
          minGapMs: DEFAULT_MIN_GAP_MS,
          cooldownUntil: typeof raw.cooldownUntil === 'number' ? raw.cooldownUntil : undefined,
          entries: raw.entries.filter((e: any) => e && typeof e.ts === 'number'),
        }
      }
    }
  } catch {}
  return {
    windowMs: DEFAULT_WINDOW_MS,
    maxPerWindow: DEFAULT_MAX_PER_WINDOW,
    minGapMs: DEFAULT_MIN_GAP_MS,
    entries: [],
  }
}

function writeState(filePath: string, state: RateLimitState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8')
  fs.renameSync(tmp, filePath)
}

export function computeNextImageSlotWaitMs(
  entries: ImageRateLimitEntry[],
  nowMs: number,
  cooldownUntil = 0,
  opts?: { windowMs?: number; maxPerWindow?: number; minGapMs?: number },
): number {
  const windowMs = opts?.windowMs ?? DEFAULT_WINDOW_MS
  const maxPerWindow = opts?.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW
  const minGapMs = opts?.minGapMs ?? DEFAULT_MIN_GAP_MS

  let waitUntil = Math.max(nowMs, cooldownUntil || 0)
  const sorted = [...entries].sort((a, b) => a.ts - b.ts)
  if (sorted.length > 0) {
    const last = sorted[sorted.length - 1]
    waitUntil = Math.max(waitUntil, last.ts + minGapMs)
  }
  const inWindow = sorted.filter(e => nowMs - e.ts < windowMs)
  if (inWindow.length >= maxPerWindow) {
    const earliestBlocking = inWindow[inWindow.length - maxPerWindow]
    waitUntil = Math.max(waitUntil, earliestBlocking.ts + windowMs)
  }
  return Math.max(0, waitUntil - nowMs)
}

export function noteImageRateLimitCooldown(cooldownMs: number, filePath = getImageRateLimitStorePath()): void {
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return
  const state = readState(filePath)
  const until = Date.now() + Math.ceil(cooldownMs)
  if (!state.cooldownUntil || until > state.cooldownUntil) {
    state.cooldownUntil = until
    writeState(filePath, state)
  }
}

/**
 * 串行等待并占用一个图片提交名额。在真正发起上游图片 HTTP 请求前立即落盘时间戳。
 */
export async function acquireImageRateLimitSlot(
  taskId: number,
  note = 'submit',
  opts?: { filePath?: string; windowMs?: number; maxPerWindow?: number; minGapMs?: number },
): Promise<ImageRateLimitEntry> {
  const filePath = opts?.filePath || getImageRateLimitStorePath()
  let release!: () => void
  const prev = mutex
  mutex = new Promise<void>(resolve => { release = resolve })
  await prev
  try {
    for (;;) {
      const state = readState(filePath)
      const nowMs = Date.now()
      const waitMs = computeNextImageSlotWaitMs(state.entries, nowMs, state.cooldownUntil || 0, opts)
      if (waitMs <= 0) {
        const entry: ImageRateLimitEntry = {
          ts: nowMs,
          iso: new Date(nowMs).toISOString(),
          taskId,
          note,
        }
        state.entries.push(entry)
        writeState(filePath, state)
        logTaskProgress('ImageRateLimit', 'slot-acquired', {
          taskId,
          note,
          recent120s: state.entries.filter(e => nowMs - e.ts < (opts?.windowMs ?? DEFAULT_WINDOW_MS)).length,
        })
        return entry
      }
      logTaskProgress('ImageRateLimit', 'waiting', { taskId, note, waitMs })
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
  } finally {
    release()
  }
}
