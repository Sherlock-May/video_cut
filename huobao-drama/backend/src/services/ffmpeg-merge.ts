/**
 * FFmpeg 多镜头拼接 — 支持同规格快速拼接与异构镜头自适应归一化（分辨率/帧率/静音轨补齐 + 可选硬字幕烧录）
 */
import fs from 'fs'
import path from 'path'
import { v4 as uuid } from 'uuid'
import { db, getInsertId, schema } from '../db/index.js'
import { eq } from 'drizzle-orm'
import { now } from '../utils/response.js'
import { logTaskError, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import { extractVideoPoster } from '../utils/video-poster.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { buildEpisodeSubtitleCues, formatAss } from './subtitle.js'

function toAbsPath(relativePath: string): string {
  if (path.isAbsolute(relativePath)) return relativePath
  if (relativePath.startsWith('static/')) return path.join(DATA_ROOT, relativePath)
  return path.join(STORAGE_ROOT, relativePath)
}

export interface ClipStreamProbe {
  filePath: string
  width: number
  height: number
  pixFmt: string
  hasAudio: boolean
  durationSec: number
  fps?: string
  copySignature?: string
}

export interface MergeOptions {
  storyboardIds?: number[]
  burnSubtitles?: boolean
  /** 切点音频柔化时长（毫秒，默认 25ms，设为 0 关闭），仅在多段接缝处极短微淡化消除底噪咔哒声且保持零音画漂移 */
  audioSeamFadeMs?: number
}

/** 去重相邻共享同一连续解码链 videoUrl 的分镜，确保整场潜空间解码 MP4 只拼入一次不重复播放 */
export function collapseSharedVideoClips<T extends { url: string }>(clips: T[]): T[] {
  const out: T[] = []
  for (const clip of clips) {
    if (out.length > 0 && out[out.length - 1].url === clip.url) continue
    out.push(clip)
  }
  return out
}

/** 为连续共享同一条连续解码 MP4 的分镜按计划时长比例分摊真实成片时长，保证 SRT/ASS 字幕不漂移 */
export function resolveChainedSubtitleDurations(
  items: Array<{ url?: string | null; plannedDuration: number; actualFileDuration: number }>,
): number[] {
  const result = new Array<number>(items.length)
  let i = 0
  while (i < items.length) {
    const url = items[i].url
    let j = i + 1
    while (url && j < items.length && items[j].url === url) j++
    if (j === i + 1) {
      result[i] = items[i].actualFileDuration
    } else {
      const totalActual = items[i].actualFileDuration
      const totalPlanned = items.slice(i, j).reduce((s, x) => s + Math.max(0.5, x.plannedDuration || 5), 0)
      for (let k = i; k < j; k++) {
        result[k] = totalActual * (Math.max(0.5, items[k].plannedDuration || 5) / totalPlanned)
      }
    }
    i = j
  }
  return result
}

/** 生成带切点微淡化的音频拼接滤镜（不改变任一段总时长，仅在相邻切点处做极短淡出/淡入消除咔哒断层） */
export function buildAudioSeamChain(
  inputIdx: number,
  clipIdx: number,
  totalClips: number,
  durationSec: number,
  fadeMs: number,
): string {
  const base = `[${inputIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS`
  const fadeSec = Math.min(Math.max(0, fadeMs) / 1000, Math.max(0, durationSec / 4))
  if (totalClips <= 1 || fadeSec <= 0) return `${base}[a${clipIdx}]`
  const fades: string[] = []
  if (clipIdx > 0) fades.push(`afade=t=in:st=0:d=${fadeSec.toFixed(3)}`)
  if (clipIdx < totalClips - 1) {
    const outStart = Math.max(0, durationSec - fadeSec)
    fades.push(`afade=t=out:st=${outStart.toFixed(3)}:d=${fadeSec.toFixed(3)}`)
  }
  return fades.length ? `${base},${fades.join(',')}[a${clipIdx}]` : `${base}[a${clipIdx}]`
}

export function probeClipStream(filePath: string, fallbackDuration = 5): Promise<ClipStreamProbe> {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err || !metadata) {
        resolve({
          filePath,
          width: 1280,
          height: 720,
          pixFmt: 'yuv420p',
          hasAudio: false,
          durationSec: Math.max(0.5, fallbackDuration),
        })
        return
      }
      const streams = Array.isArray(metadata.streams) ? metadata.streams : []
      const vStream = streams.find(s => s.codec_type === 'video')
      const aStream = streams.find(s => s.codec_type === 'audio')
      const canCopy = streams.length === 2 && streams[0] === vStream && vStream?.codec_name === 'h264'
        && aStream?.codec_name === 'aac' && vStream.time_base && aStream.time_base
        && vStream.avg_frame_rate === vStream.r_frame_rate && Number(vStream.duration) > 0
        && Math.abs(Number(vStream.duration) - Number(aStream.duration)) < 0.05
      const rawDur = Number(metadata.format?.duration || vStream?.duration || fallbackDuration || 5)
      resolve({
        filePath,
        width: Number(vStream?.width) || 1280,
        height: Number(vStream?.height) || 720,
        pixFmt: String(vStream?.pix_fmt || 'yuv420p'),
        hasAudio: Boolean(aStream),
        fps: vStream?.avg_frame_rate,
        copySignature: canCopy ? JSON.stringify([vStream.profile, vStream.level, vStream.time_base,
          vStream.avg_frame_rate, vStream.sample_aspect_ratio, vStream.color_space, vStream.color_range,
          aStream.profile, aStream.time_base, aStream.sample_rate, aStream.channels, aStream.channel_layout]) : undefined,
        durationSec: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : Math.max(0.5, fallbackDuration),
      })
    })
  })
}

/** 判定是否需要走 filter_complex 规格归一化管线 */
export function needsNormalizedFilterGraph(probes: ClipStreamProbe[], burnSubtitles = false): boolean {
  if (burnSubtitles) return true
  if (probes.length === 0) return false
  const first = probes[0]
  return probes.some(p =>
    !p.hasAudio ||
    p.width !== first.width ||
    p.height !== first.height ||
    p.pixFmt !== first.pixFmt,
  )
}

/** 根据剧目画幅与单集分辨率档位推导目标画布尺寸（保证偶数像素） */
export function resolveTargetCanvas(aspectRatio?: string | null, resolution?: string | null, firstProbe?: ClipStreamProbe): { width: number; height: number } {
  const isPortrait = aspectRatio === '9:16' || (!aspectRatio && firstProbe && firstProbe.height > firstProbe.width)
  const tier = String(resolution || '720p').toLowerCase()
  const longEdge = tier === '1080p' || tier === '2k' ? 1920 : tier === '480p' ? 854 : 1280
  const shortEdge = tier === '1080p' || tier === '2k' ? 1080 : tier === '480p' ? 480 : 720
  return isPortrait
    ? { width: shortEdge, height: longEdge }
    : { width: longEdge, height: shortEdge }
}

/** 转义 FFmpeg filter 参数中的 ASS 文件路径（兼容 macOS/Linux/Windows 盘符冒号与反斜杠） */
function escapeFilterPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\\\''")
}

/**
 * 拼接一集的镜头视频。
 * 兼容原有第三个参数传入 `number[]`，也支持传入 `MergeOptions`。
 */
export async function mergeEpisodeVideos(
  episodeId: number,
  dramaId: number,
  optionsOrIds?: number[] | MergeOptions,
): Promise<number> {
  const opts: MergeOptions = Array.isArray(optionsOrIds)
    ? { storyboardIds: optionsOrIds }
    : (optionsOrIds || {})
  const { storyboardIds, burnSubtitles = false, audioSeamFadeMs = 25 } = opts

  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, dramaId))
  const [episode] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))

  let storyboards = await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.episodeId, episodeId))
    .orderBy(schema.storyboards.storyboardNumber)

  if (storyboardIds?.length) {
    const allow = new Set(storyboardIds.map(Number))
    storyboards = storyboards.filter(sb => allow.has(sb.id))
  }

  // 允许部分拼接:按镜号顺序拼接已生成的镜头,未生成的跳过；连续共享同一条连续解码链视频的镜头自动去重避免重复播放
  const rawClips = storyboards
    .map(sb => ({ sb, url: sb.videoUrl || sb.composedVideoUrl }))
    .filter(c => Boolean(c.url)) as { sb: typeof storyboards[number]; url: string }[]
  const clips = collapseSharedVideoClips(rawClips)

  if (clips.length === 0) throw new Error('所选镜头还没有可拼接的视频')

  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg || !suite.ffprobe) {
    throw new Error('本机 ffmpeg 不可用，无法拼接视频（常见于 node_modules 跨平台拷贝或 ffmpeg-static 下载损坏）。请删除 node_modules 后在本机重新 npm install，或设置 FFMPEG_BIN 指向有效的 ffmpeg 可执行文件后重启服务')
  }

  const missing = clips.filter(c => !fs.existsSync(toAbsPath(c.url)))
  if (missing.length > 0) {
    const nums = missing.map(c => `S${c.sb.storyboardNumber}`).join('、')
    throw new Error(`镜头 ${nums} 的视频文件已丢失（本地文件不存在），请重新生成这些镜头的视频，或在拼接时取消勾选`)
  }

  const videos = clips.map(c => c.url)

  logTaskStart('MergeTask', 'episode-merge', { episodeId, dramaId, clips: videos.length, burnSubtitles })

  const ts = now()
  const res = await db.insert(schema.videoMerges).values({
    episodeId,
    dramaId,
    title: `Episode ${episodeId} Merge${burnSubtitles ? ' (Subtitled)' : ''}`,
    provider: 'ffmpeg',
    model: burnSubtitles ? 'ffmpeg-normalized-subtitled' : 'ffmpeg-concat-h264-aac',
    status: 'processing',
    scenes: JSON.stringify(videos),
    createdAt: ts,
  })
  const mergeId = getInsertId(res)

  doMerge(mergeId, episodeId, clips, {
    aspectRatio: drama?.aspectRatio,
    resolution: episode?.resolution,
    burnSubtitles,
    audioSeamFadeMs,
    title: `${drama?.title || 'Drama'} EP${episode?.episodeNumber || episodeId}`,
  }).catch(async err => {
    logTaskError('MergeTask', 'episode-merge', { mergeId, episodeId, error: err.message })
    console.error(`[Merge] Failed:`, err)
    await db.update(schema.videoMerges)
      .set({ status: 'failed', errorMsg: err.message })
      .where(eq(schema.videoMerges.id, mergeId))
  })

  return mergeId
}

async function doMerge(
  mergeId: number,
  episodeId: number,
  clips: { sb: typeof schema.storyboards.$inferSelect; url: string }[],
  meta: { aspectRatio?: string | null; resolution?: string | null; burnSubtitles: boolean; audioSeamFadeMs: number; title: string },
) {
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  const outputDir = path.join(STORAGE_ROOT, 'merged')
  fs.mkdirSync(tempDir, { recursive: true })
  fs.mkdirSync(outputDir, { recursive: true })

  const outputFilename = `${uuid()}.mp4`
  const outputPath = path.join(outputDir, outputFilename)
  const tempFilesToClean: string[] = []

  try {
    const probes = await Promise.all(
      clips.map(c => probeClipStream(toAbsPath(c.url), c.sb.duration || 5)),
    )
    const canCopy = !needsNormalizedFilterGraph(probes, meta.burnSubtitles)
      && probes[0]?.copySignature && probes.every(p => p.copySignature === probes[0].copySignature)
    let copied = false

    if (canCopy) {
      // 快速通道：视频流 100% 无损 copy；多镜头且启用切点柔化时仅对音轨做 25ms 接缝微淡化消除咔哒断层
      const listPath = path.join(tempDir, `${uuid()}.txt`)
      tempFilesToClean.push(listPath)
      const listContent = probes.map(p => `file '${p.filePath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n')
      fs.writeFileSync(listPath, listContent, 'utf-8')
      const smoothAudio = probes.length > 1 && meta.audioSeamFadeMs > 0

      copied = await new Promise<boolean>(resolve => {
        let cmd = ffmpeg()
          .input(listPath)
          .inputOptions(['-f', 'concat', '-safe', '0'])
        if (smoothAudio) {
          const audioFilters: string[] = []
          const audioLabels: string[] = []
          probes.forEach((p, idx) => {
            cmd = cmd.input(p.filePath)
            audioFilters.push(buildAudioSeamChain(idx + 1, idx, probes.length, p.durationSec, meta.audioSeamFadeMs))
            audioLabels.push(`[a${idx}]`)
          })
          audioFilters.push(`${audioLabels.join('')}concat=n=${probes.length}:v=0:a=1[outa]`)
          cmd
            .complexFilter(audioFilters.join(';'))
            .outputOptions([
              '-map', '0:v',
              '-map', '[outa]',
              '-fflags', '+genpts',
              '-c:v', 'copy',
              '-c:a', 'aac',
              '-ar', '48000',
              '-b:a', '128k',
              '-movflags', '+faststart',
            ])
        } else {
          cmd.outputOptions([
            '-fflags', '+genpts',
            '-c', 'copy',
            '-movflags', '+faststart',
          ])
        }
        cmd
          .output(outputPath)
          .on('end', () => resolve(true))
          .on('error', () => resolve(false))
          .run()
      })
    }
    if (!copied) {
      // 归一化通道：统一缩放补黑边、统一帧率与像素格式、自动为无声片段补齐静音轨、可选烧录 ASS 字幕
      const canvas = probes.every(p => p.width === probes[0].width && p.height === probes[0].height)
        ? probes[0] : resolveTargetCanvas(meta.aspectRatio, meta.resolution, probes[0])
      const fps = probes.every(p => p.fps === '24/1') ? 24 : 30
      const filterParts: string[] = []
      const concatInputs: string[] = []

      probes.forEach((p, idx) => {
        filterParts.push(
          `[${idx}:v]scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=decrease,` +
          `pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p[v${idx}]`,
        )
        if (p.hasAudio) {
          filterParts.push(buildAudioSeamChain(idx, idx, probes.length, p.durationSec, meta.audioSeamFadeMs))
        } else {
          const dur = Math.max(0.5, p.durationSec).toFixed(3)
          filterParts.push(
            `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${dur},asetpts=PTS-STARTPTS[a${idx}]`,
          )
        }
        concatInputs.push(`[v${idx}][a${idx}]`)
      })

      let finalVideoLabel = 'vcat'
      filterParts.push(`${concatInputs.join('')}concat=n=${probes.length}:v=1:a=1[vcat][outa]`)

      if (meta.burnSubtitles) {
        const cues = buildEpisodeSubtitleCues(
          clips.map((c, idx) => ({
            storyboardNumber: c.sb.storyboardNumber,
            description: c.sb.description,
            durationSec: probes[idx].durationSec,
          })),
        )
        if (cues.length > 0) {
          const assPath = path.join(tempDir, `${uuid()}.ass`)
          tempFilesToClean.push(assPath)
          fs.writeFileSync(assPath, formatAss(cues, { width: canvas.width, height: canvas.height, title: meta.title }), 'utf-8')
          filterParts.push(`[vcat]ass='${escapeFilterPath(assPath)}'[vsub]`)
          finalVideoLabel = 'vsub'
        }
      }

      await new Promise<void>((resolve, reject) => {
        let cmd = ffmpeg()
        for (const p of probes) {
          cmd = cmd.input(p.filePath)
        }
        cmd
          .complexFilter(filterParts.join(';'))
          .outputOptions([
            '-map', `[${finalVideoLabel}]`,
            '-map', '[outa]',
            '-c:v', 'libx264',
            '-preset', 'medium',
            '-crf', '17',
            '-c:a', 'aac',
            '-ar', '48000',
            '-b:a', '192k',
            '-movflags', '+faststart',
          ])
          .output(outputPath)
          .on('end', () => resolve())
          .on('error', (err) => reject(err))
          .run()
      })
    }
  } finally {
    for (const f of tempFilesToClean) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch {}
    }
  }

  const duration = await getVideoDuration(outputPath)
  const mergedRelative = `static/merged/${outputFilename}`

  await extractVideoPoster(mergedRelative)

  await db.update(schema.videoMerges)
    .set({ status: 'completed', mergedUrl: mergedRelative, duration, completedAt: now() })
    .where(eq(schema.videoMerges.id, mergeId))

  await db.update(schema.episodes)
    .set({ videoUrl: mergedRelative, updatedAt: now() })
    .where(eq(schema.episodes.id, episodeId))

  logTaskSuccess('MergeTask', 'episode-merge', { mergeId, episodeId, output: mergedRelative, duration, clips: clips.length })
}

function getVideoDuration(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) { resolve(0); return }
      resolve(Math.round(metadata.format.duration || 0))
    })
  })
}
