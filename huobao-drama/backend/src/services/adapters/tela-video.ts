/**
 * Tela WebUI (MiniMax-H3) 本地/Colab 视频生成 Adapter
 * 端点:
 * - POST /api/uploads -> { absPath }
 * - POST /api/jobs    -> { job: { id, status, outputFilename } }
 * - GET  /api/jobs    -> { jobs: JobRecord[] }
 * - GET  /api/outputs/:filename
 */
import type {
  VideoProviderAdapter,
  ProviderRequest,
  AIConfig,
  VideoGenerationRecord,
  VideoGenResponse,
  VideoPollResponse,
} from './types'

const SIZE_480P: Record<string, [number, number]> = {
  '16:9': [832, 480],
  '9:16': [480, 832],
  '1:1': [640, 640],
  '4:3': [640, 480],
  '3:4': [480, 640],
}

const SIZE_720P: Record<string, [number, number]> = {
  '16:9': [1280, 704],
  '9:16': [704, 1280],
  '1:1': [960, 960],
  '4:3': [960, 704],
  '3:4': [704, 960],
}

function stripTrailingSlash(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

function parseUrlArray(raw?: string | null): string[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((u): u is string => typeof u === 'string' && Boolean(u.trim())) : []
  } catch {
    return []
  }
}

/** 24fps 下帧数按 17k + 5 对齐（如 5s -> 124 帧，10s -> 243 帧） */
export function alignTelaFrames(durationSec?: number | null): number {
  const sec = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : 5
  const raw = Math.round(sec * 24)
  const k = Math.max(2, Math.round((raw - 5) / 17))
  return k * 17 + 5
}

export function resolveTelaSize(aspectRatio?: string | null, resolution?: string | null): [number, number] {
  const ratio = (aspectRatio || '16:9').trim()
  const is480 = /480/i.test(resolution || '')
  const table = is480 ? SIZE_480P : SIZE_720P
  return table[ratio] ?? table['16:9']
}

/** 将 data URL 或远程图片上传到 Tela /api/uploads，返回云端 absPath */
export async function uploadMediaToTela(baseUrl: string, source: string | null | undefined): Promise<string | null> {
  const raw = String(source || '').trim()
  if (!raw) return null
  if (raw.startsWith('/')) return raw

  let buffer: Buffer
  let mime = 'image/png'
  let ext = 'png'

  if (raw.startsWith('data:')) {
    const m = raw.match(/^data:([^;]+);base64,(.+)$/)
    if (!m) throw new Error('Invalid data URL for Tela upload')
    mime = m[1]
    ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'png'
    buffer = Buffer.from(m[2], 'base64')
  } else if (/^https?:\/\//.test(raw)) {
    const resp = await fetch(raw, { signal: AbortSignal.timeout(30_000) })
    if (!resp.ok) throw new Error(`Failed to fetch reference image (${resp.status})`)
    mime = resp.headers.get('content-type')?.split(';')[0] || 'image/png'
    ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'png'
    buffer = Buffer.from(await resp.arrayBuffer())
  } else {
    return raw
  }

  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `ref.${ext}`)
  const resp = await fetch(`${stripTrailingSlash(baseUrl)}/api/uploads`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000),
  })
  if (!resp.ok) {
    throw new Error(`Tela upload failed (${resp.status}): ${(await resp.text()).slice(0, 200)}`)
  }
  const data = (await resp.json()) as { absPath?: string }
  if (!data.absPath) throw new Error('Tela upload response missing absPath')
  return data.absPath
}

/** 自动优选 Tela 可用底模（NVFP4 > INT8 pruned）与 Pika Flex Ref2VA LoRA */
export async function resolveTelaPreferredAssets(
  baseUrl: string,
  hasFirstFrame: boolean,
): Promise<{ checkpoint?: string; loras?: Array<{ absPath: string; strength: number }> }> {
  try {
    const resp = await fetch(`${stripTrailingSlash(baseUrl)}/api/models`, { signal: AbortSignal.timeout(5_000) })
    if (!resp.ok) return {}
    const models = (await resp.json()) as {
      checkpoints?: Array<{ absPath: string }>
      loras?: Array<{ absPath: string }>
    }
    const checkpoints = models.checkpoints || []
    const preferredCkpt = hasFirstFrame
      ? (
        checkpoints.find(c => /fl2va.*int8/i.test(c.absPath))
        || checkpoints.find(c => /nvfp4/i.test(c.absPath))
        || checkpoints.find(c => /ref2va_pruned_int8/i.test(c.absPath))
      )
      : (
        checkpoints.find(c => /nvfp4/i.test(c.absPath))
        || checkpoints.find(c => /ref2va_pruned_int8/i.test(c.absPath))
        || checkpoints.find(c => /ref2va.*int8/i.test(c.absPath))
      )
    const loras = models.loras || []
    const pikaLora = !hasFirstFrame
      ? loras.find(l => /pika_h3_flex_ref2va/i.test(l.absPath))
      : loras.find(l => /pika_h3_flex_fl2va/i.test(l.absPath))
    return {
      checkpoint: preferredCkpt?.absPath,
      loras: pikaLora ? [{ absPath: pikaLora.absPath, strength: 0.9 }] : undefined,
    }
  } catch {
    return {}
  }
}

export class TelaVideoAdapter implements VideoProviderAdapter {
  provider = 'tela'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const prompt = (record.prompt || '').trim()
    if (!prompt) throw new Error('Tela 视频生成要求必须提供提示词')

    const firstFrame = (record.firstFrameUrl || record.imageUrl || '').trim()
    const lastFrame = (record.lastFrameUrl || '').trim()
    const refImages = parseUrlArray(record.referenceImageUrls)
    const [width, height] = resolveTelaSize(record.aspectRatio, record.resolution)
    const frames = alignTelaFrames(record.duration)

    const body: Record<string, any> = {
      mode: firstFrame ? 'FL2VA' : refImages.length ? 'Ref2VA' : 'T2VA',
      prompt,
      width,
      height,
      frames,
      spark: 'on',
      stepCache: 'off',
      facefix: true,
      crf: 15,
      vaeVideoDecQuant: 'auto',
    }

    if (record.generateAudio !== false && record.generateAudio !== 0) {
      body.audio = 'generate'
    }
    if (record.seed != null && Number.isFinite(Number(record.seed))) {
      body.seed = Number(record.seed)
    }
    if (record.telaCheckpoint) {
      body.checkpoint = record.telaCheckpoint
    }
    if (record.telaLoras?.length) {
      body.loras = record.telaLoras
    }
    if (firstFrame) {
      body.firstFrame = firstFrame
      if (lastFrame) body.lastFrame = lastFrame
    } else if (refImages.length) {
      body.refs = refImages.map(absPath => ({ absPath, kind: 'image' }))
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

    return {
      url: `${stripTrailingSlash(config.baseUrl)}/api/jobs`,
      method: 'POST',
      headers,
      body,
    }
  }

  parseGenerateResponse(result: any): VideoGenResponse {
    const job = result?.job ?? result
    const taskId = job?.id
    if (!taskId) throw new Error('Tela response missing job.id')
    return { isAsync: true, taskId: String(taskId) }
  }

  buildPollRequest(config: AIConfig, _taskId: string): ProviderRequest {
    const headers: Record<string, string> = {}
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
    return {
      url: `${stripTrailingSlash(config.baseUrl)}/api/jobs`,
      method: 'GET',
      headers,
      body: undefined,
    }
  }

  parsePollResponse(result: any, context?: { taskId?: string; baseUrl?: string }): VideoPollResponse {
    const list: any[] = Array.isArray(result?.jobs) ? result.jobs : []
    const job = context?.taskId ? list.find(j => String(j.id) === String(context.taskId)) : list[0]
    if (!job) {
      return { status: 'failed', error: `Tela job not found: ${context?.taskId || 'unknown'}` }
    }

    if (job.status === 'completed') {
      const base = context?.baseUrl ? stripTrailingSlash(context.baseUrl) : ''
      const outputUrl = job.outputUrl && /^https?:\/\//.test(job.outputUrl)
        ? job.outputUrl
        : `${base}/api/outputs/${job.outputFilename}`
      const frames = Number(job.request?.frames)
      return {
        status: 'completed',
        videoUrl: outputUrl,
        duration: Number.isFinite(frames) && frames > 0 ? Math.round(frames / 24) : undefined,
      }
    }

    if (job.status === 'failed' || job.status === 'cancelled') {
      return { status: 'failed', error: job.error || `Tela job ${job.status}` }
    }

    return { status: 'processing' }
  }

  extractVideoUrl(result: any): string | null {
    return result?.job?.outputUrl || null
  }
}
