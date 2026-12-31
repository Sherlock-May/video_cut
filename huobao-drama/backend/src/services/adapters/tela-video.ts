/**
 * Tela WebUI (MiniMax-H3) 本地/Colab 视频生成 Adapter
 * 端点:
 * - POST /api/uploads -> { absPath }
 * - POST /api/jobs    -> { job: { id, status, outputFilename } }
 * - GET  /api/jobs    -> { jobs: JobRecord[] }
 * - GET  /api/outputs/:filename
 */
import fs from 'node:fs'
import path from 'node:path'
import { STORAGE_ROOT } from '../../utils/paths.js'
import { downloadVideo } from '../video-download.js'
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

  return uploadTelaFile(baseUrl, new Blob([new Uint8Array(buffer)], { type: mime }), `ref.${ext}`)
}

const uploadedLocalCache = new Map<string, string>()

export async function uploadTelaFile(baseUrl: string, file: Blob, name: string) {
  const form = new FormData()
  form.append('file', file, name)
  const resp = await fetch(`${stripTrailingSlash(baseUrl)}/api/uploads`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(300_000),
  })
  if (!resp.ok) {
    throw new Error(`Tela upload failed (${resp.status}): ${(await resp.text()).slice(0, 200)}`)
  }
  const data = (await resp.json()) as { absPath?: string }
  if (!data.absPath) throw new Error('Tela upload response missing absPath')
  return data.absPath
}

export async function uploadLocalTelaFile(baseUrl: string, absPath: string, name: string, mime = 'application/octet-stream') {
  const st = await fs.promises.stat(absPath)
  const key = `${stripTrailingSlash(baseUrl)}|${absPath}|${st.size}|${Math.trunc(st.mtimeMs)}`
  const cached = uploadedLocalCache.get(key)
  if (cached) return cached
  const remote = await uploadTelaFile(baseUrl, await fs.openAsBlob(absPath, { type: mime }), name)
  uploadedLocalCache.set(key, remote)
  return remote
}

export const telaModes = ['auto', 'pi2', 'pi4', 'spectral', 'fast', 'control', 'tao', 'fp16', 'relayvsr-x2', 'seedvr2-7b']

export function validateTelaOptions(mode: string, source: unknown, first: boolean, refs: number, last: boolean) {
  if (!telaModes.includes(mode)) return '未知的 Tela 模式'
  if (mode === 'control' || mode === 'tao') {
    if (typeof source !== 'string' || !/^\/?static\/(uploads|videos)\/[\w.-]+\.mp4$/i.test(source)) return '需要本地 MP4 素材'
  } else if (source != null) return '当前模式不支持控制视频'
  if ((mode === 'pi2' || mode === 'pi4') && (last || (!first && refs))) return 'π-H3 仅支持文生视频或单首帧，请先设置首帧或切换模式'
  if (['fast', 'control', 'tao'].includes(mode) && (first || last || !refs)) return '该模式需要参考图，不能使用首尾帧'
}

export async function resolveTelaPreferredAssets(
  baseUrl: string,
  hasFirstFrame: boolean,
  mode = 'auto',
): Promise<{ checkpoint?: string; videoVae?: string; loras?: Array<{ absPath: string; strength: number }> }> {
  try {
    const resp = await fetch(`${stripTrailingSlash(baseUrl)}/api/models`, { signal: AbortSignal.timeout(15_000) })
    if (!resp.ok) throw new Error('Tela 模型列表读取失败')
    const models = (await resp.json()) as {
      djModes?: string[]
      videoVaes?: Array<{ absPath: string }>
      checkpoints?: Array<{ absPath: string }>
      loras?: Array<{ absPath: string }>
    }
    const checkpoints = models.checkpoints || []
    if (mode !== 'auto' && !models.djModes?.includes(mode)) {
      throw new Error('Tela 尚未部署 ' + mode + '，请检查 DJ_MODULES 或切换到默认模式')
    }
    const pi = mode === 'pi2' || mode === 'pi4'
    const preferredCkpt = mode === 'fast' ? checkpoints.find(c => /fasth3_omniref_8step/i.test(c.absPath))
      : mode === 'tao' || mode === 'control' ? checkpoints.find(c => /ref2va_pruned_int8/i.test(c.absPath))
      : pi ? checkpoints.find(c => /fl2va_pruned_int8/i.test(c.absPath))
      : hasFirstFrame
      ? (
        checkpoints.find(c => /fl2va.*int8/i.test(c.absPath))
      )
      : (
        checkpoints.find(c => /ref2va.*nvfp4/i.test(c.absPath))
        || checkpoints.find(c => /ref2va_pruned_int8/i.test(c.absPath))
        || checkpoints.find(c => /ref2va.*int8/i.test(c.absPath))
      )
    const loras = models.loras || []
    const videoVae = mode === 'fp16' ? models.videoVaes?.find(v => /video_vae_fp16/i.test(v.absPath))?.absPath : undefined
    if (!preferredCkpt || (mode === 'fp16' && !videoVae)) throw new Error('缺少对应的 Tela 模型或 VAE')
    if (pi || mode === 'fast') return { checkpoint: preferredCkpt.absPath }
    if (mode === 'tao') {
      const adapter = loras.find(l => l.absPath.endsWith('/adapter.safetensors'))
      if (!adapter) throw new Error('缺少 TaoMate adapter')
      return { checkpoint: preferredCkpt.absPath, loras: [{ absPath: adapter.absPath, strength: 1 }] }
    }
    const pikaLora = !hasFirstFrame
      ? loras.find(l => /pika_h3_flex_ref2va/i.test(l.absPath))
      : loras.find(l => /pika_h3_flex_fl2va/i.test(l.absPath))
    return {
      checkpoint: preferredCkpt?.absPath,
      videoVae,
      loras: pikaLora ? [{ absPath: pikaLora.absPath, strength: 0.9 }] : undefined,
    }
  } catch (error) {
    if (mode !== 'auto') throw error
    return {}
  }
}

/**
 * 净化发往 MiniMax-H3 (Tela) 的视频提示词：
 * 1. 去掉 Korean/Japanese 等外语国别词，避免无台词镜头飙韩语/日语；
 * 2. 清洗中文拟声词（如「音效：滴滴滴——！」），避免人声念出音效；
 * 3. 规范内心独白为闭口画外音；
 * 4. 前置禁字幕铭牌与禁随机 BGM 硬约束（不改动提示词末尾，保持已有后缀结构）。
 */
export function sanitizeTelaVideoPrompt(raw: string, withAudio: boolean): string {
  let text = raw
    .replace(/\bKorean\s+webtoon\s+manhwa\b/gi, 'webtoon comic illustration')
    .replace(/\b(?:Korean|Japanese)\b\s*/gi, '')
    .replace(/音效[：:]\s*[「“"]?(?:滴+|嘟+)[—\-！!…]*[」”"]?/g, '电子设备发出急促蜂鸣提示音')
    .replace(/音效[：:]\s*[「“"]?叮铃铃+[—\-！!…]*[」”"]?/g, '老式电话发出清脆金属铃声')
    .replace(/([^\s，。！？；：@#]+)\s*[（(]内心独白[）)]\s*[：:]/g, '$1闭口不张嘴，画外内心独白低声说道：')
    .trim()
  const guards: string[] = []
  if (!/严禁.*字幕|no subtitles/i.test(text)) {
    guards.push('画面严禁生成任何字幕条、文字框、桌牌文字或水印。')
  }
  if (withAudio && !/no background music|禁止.*背景音乐/i.test(text)) {
    guards.push('音频仅保留清晰中文普通话人声对白与自然环境音效，严禁外语，禁止添加任何背景音乐（no background music, no BGM）。')
  }
  return guards.length ? `${guards.join('')}\n${text}` : text
}

export function buildTelaDecodeRequest(config: Pick<AIConfig, 'baseUrl' | 'apiKey'>, segments: string[], crf = 15): ProviderRequest {
  if (!segments.length) throw new Error('Tela 连续解码需要至少 1 段潜空间文件')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
  return {
    url: `${stripTrailingSlash(config.baseUrl)}/api/jobs`,
    method: 'POST',
    headers,
    body: {
      mode: 'Decode',
      prompt: '',
      width: 32,
      height: 32,
      frames: 5,
      crf,
      djDecodeSegments: segments,
    },
  }
}

/** 将本地一段或多段 .safetensors 潜空间上传至云端 Tela 执行连续 VAE 解码并拉回单条无接缝 MP4 */
export async function decodeTelaLatentChain(
  config: Pick<AIConfig, 'baseUrl' | 'apiKey'>,
  localLatentAbsPaths: string[],
  outFilename: string,
): Promise<string> {
  const baseUrl = stripTrailingSlash(config.baseUrl)
  const uploaded: string[] = []
  for (let i = 0; i < localLatentAbsPaths.length; i++) {
    const abs = localLatentAbsPaths[i]
    if (!fs.existsSync(abs)) throw new Error(`待解码潜空间文件不存在: ${abs}`)
    const remote = await uploadLocalTelaFile(baseUrl, abs, `seg${i + 1}.safetensors`)
    uploaded.push(remote)
  }
  const req = buildTelaDecodeRequest(config, uploaded, 15)
  const subResp = await fetch(req.url, { method: req.method, headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(60_000) })
  if (!subResp.ok) throw new Error(`Tela decode submit failed (${subResp.status}): ${(await subResp.text()).slice(0, 200)}`)
  const subData = await subResp.json() as any
  const jobId = String(subData?.job?.id || '')
  if (!jobId) throw new Error('Tela decode response missing job.id')
  const headers: Record<string, string> = {}
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
  for (let attempt = 0; attempt < 180; attempt++) {
    await new Promise(r => setTimeout(r, 2500))
    const poll = await fetch(`${baseUrl}/api/jobs`, { headers, signal: AbortSignal.timeout(15_000) })
    if (!poll.ok) continue
    const data = await poll.json() as { jobs?: any[] }
    const job = (data.jobs || []).find(j => String(j.id) === jobId)
    if (!job) continue
    if (job.status === 'failed' || job.status === 'cancelled') throw new Error(`Tela decode ${job.status}: ${job.error || ''}`)
    if (job.status === 'completed') {
      const outputUrl = job.outputUrl && /^https?:\/\//.test(job.outputUrl)
        ? job.outputUrl
        : `${baseUrl}/api/outputs/${job.outputFilename}`
      const tmpRel = await downloadVideo(outputUrl, Date.now())
      const targetAbs = path.join(STORAGE_ROOT, 'videos', outFilename)
      await fs.promises.mkdir(path.dirname(targetAbs), { recursive: true })
      await fs.promises.rename(path.join(STORAGE_ROOT, tmpRel.replace(/^static\//, '')), targetAbs)
      return `static/videos/${outFilename}`
    }
  }
  throw new Error('Tela decode timed out')
}

export class TelaVideoAdapter implements VideoProviderAdapter {
  provider = 'tela'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const prompt = (record.prompt || '').trim()
    if (!prompt) throw new Error('Tela 视频生成要求必须提供提示词')

    const firstFrame = (record.firstFrameUrl || record.imageUrl || '').trim()
    const lastFrame = (record.lastFrameUrl || '').trim()
    const extendFrom = (record.telaExtendFrom || '').trim()
    const refImages = parseUrlArray(record.referenceImageUrls)
    const [width, height] = resolveTelaSize(record.aspectRatio, record.resolution)
    const frames = alignTelaFrames(record.duration)
    const mode = record.telaMode || 'auto'
    if (!telaModes.includes(mode)) throw new Error('未知的 Tela 模式')
    const withAudio = mode !== 'tao' && record.generateAudio !== false && record.generateAudio !== 0
    const isFl2va = Boolean(firstFrame || extendFrom)
    const cleanPrompt = sanitizeTelaVideoPrompt(isFl2va ? prompt.replace(/@图片\d+/g, '') : prompt, withAudio)

    const body: Record<string, any> = {
      mode: isFl2va ? 'FL2VA' : refImages.length ? 'Ref2VA' : 'T2VA',
      prompt: cleanPrompt,
      width,
      height,
      frames,
      spark: 'on',
      stepCache: 'off',
      crf: 15,
      vaeVideoDecQuant: 'auto',
    }
    if (mode === 'pi2' || mode === 'pi4') {
      Object.assign(body, { sampler: 'piflow', steps: mode === 'pi2' ? 2 : 4, cfg: 1 })
    }
    if (mode === 'fast') Object.assign(body, { sampler: 'euler', steps: 8, cfg: 1 })
    if (mode === 'relayvsr-x2' || mode === 'seedvr2-7b') body.upscaler = { model: mode, scale: 2 }
    else if (mode !== 'auto' && mode !== 'fast' && !(extendFrom && mode === 'spectral')) body.djMode = mode
    if (record.telaUpscaler && !body.upscaler && mode !== 'tao') body.upscaler = { model: record.telaUpscaler, scale: 2 }
    if (mode === 'tao') body.canvas = record.telaSource
    if (mode === 'control') body.djControl = record.telaSource
    if (record.telaVideoVae) body.videoVae = record.telaVideoVae
    if (withAudio) {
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
    if (extendFrom) {
      const extFrames = Number(record.telaExtendFrames) > 0 ? Math.round(Number(record.telaExtendFrames)) : 39
      body.djExtend = extendFrom.includes(':') ? extendFrom : `${extendFrom}:${extFrames}`
      if (record.telaPrefixNoiseAug != null && Number.isFinite(Number(record.telaPrefixNoiseAug))) {
        body.djPrefixNoiseAug = Number(record.telaPrefixNoiseAug)
      }
    } else if (firstFrame) {
      body.firstFrame = firstFrame
      if (lastFrame) body.lastFrame = lastFrame
    } else if (refImages.length) {
      body.refs = refImages.map(absPath => ({ absPath, kind: 'image' }))
    }
    if (record.telaDecodeOff) {
      body.djDecodeOff = true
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
