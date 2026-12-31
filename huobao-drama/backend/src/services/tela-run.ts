import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { Agent } from '@mastra/core/agent'
import { getModel } from '../agents/index.js'
import { db, schema } from '../db/index.js'
import { now } from '../utils/response.js'
import { getAbsolutePath, readImageAsCompressedDataUrl } from '../utils/storage.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { getConfigById } from './ai.js'
import { decodeTelaLatentChain } from './adapters/tela-video.js'
import { generateImage, generateVideo, recoverVideoTask } from './generation.js'
import { getDramaStylePrompt } from './style-preset.js'
import { resolveStoryboardVoiceReferences } from './character-voice-references.js'
import { safeTaskError } from './video-download.js'
import { extractVideoPoster } from '../utils/video-poster.js'
import { compileFramePlan, frameChoices, frameInstructions, parseFramePlan, shot, type FrameInput } from './tela-recommend.js'

export async function extractTail(id: number, videoUrl: string) {
  const { ffmpeg: ffmpegOk } = await checkFfmpegSuite()
  if (!ffmpegOk) throw new Error('FFmpeg 不可用，无法抽取尾帧')

  const videoAbs = getAbsolutePath(videoUrl)
  if (!fs.existsSync(videoAbs)) throw new Error('上一镜视频文件不存在')

  const outRel = `static/images/tail-sb-${id}-${Math.trunc(fs.statSync(videoAbs).mtimeMs)}.png`
  const outAbs = getAbsolutePath(outRel)
  if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) return outRel
  await fs.promises.mkdir(path.dirname(outAbs), { recursive: true })

  await new Promise<void>((resolve, reject) => {
    ffmpeg(videoAbs)
      .inputOptions(['-sseof', '-0.12'])
      .outputOptions(['-vframes', '1', '-q:v', '2'])
      .output(outAbs)
      .on('end', () => resolve())
      .on('error', reject)
      .run()
  })

  if (!fs.existsSync(outAbs)) throw new Error('FFmpeg did not output a frame')
  return outRel
}

const id = z.number().int().positive()
const imagePath = z.string().max(4096).regex(/^\/?static\/[\w./-]+\.(png|jpe?g|webp|avif)$/i)
  .refine(url => !url.includes('..')).transform(url => url.replace(/^\//, ''))
const assets = z.object({
  id, imagePrompt: z.string().max(16000),
  images: z.array(imagePath).max(9).refine(images => new Set(images).size === images.length),
  labels: z.array(z.string().max(300)).max(9).default([]),
})
const selection = z.object({
  config_id: id.optional(), model: z.string().max(200).optional(), video_config_id: id,
})
export const singleFrameInput = selection.extend({
  ...assets.shape, forceFusion: z.boolean().optional(),
  previous: shot.nullable(), current: shot, next: shot.nullable(),
  first: z.boolean(), refs: z.number().int().min(0).max(9), tail: z.boolean(),
})
export const runInput = selection.extend({
  episode: id, quality: z.enum(['480p', '720p', 'sr']), redo: z.boolean().optional(),
  imageConfig: id.optional(), imageModel: z.string().max(200).optional(), videoModel: z.string().max(200).optional(),
  shots: z.array(shot.extend(assets.shape)).min(1).max(500),
})
type RunInput = z.infer<typeof runInput>

export async function prepareDirector(selection: z.infer<typeof singleFrameInput> | RunInput) {
  const configs = schema.aiServiceConfigs
  const requireType = (id: number, type: string) => {
    const row = db.select().from(configs).where(eq(configs.id, id)).get()
    if (!row?.isActive || row.serviceType !== type) throw new Error('请检查当前模型配置是否已启用')
  }
  if (selection.config_id) requireType(selection.config_id, 'text')
  if ('imageConfig' in selection && selection.imageConfig) requireType(selection.imageConfig, 'image')
  requireType(selection.video_config_id, 'video')
  const video = await getConfigById(selection.video_config_id)
  if (!video || video.provider !== 'tela') throw new Error('请选择 Tela 视频服务')
  let djModes: string[] = []
  if ('quality' in selection) {
    const res = await fetch(video.baseUrl.replace(/\/+$/, '') + '/api/models', {
      signal: AbortSignal.timeout(8000), headers: video.apiKey ? { Authorization: 'Bearer ' + video.apiKey } : {},
    }).catch(() => null)
    if (!res?.ok) throw new Error('无法连接 Tela，请检查 Colab 和视频服务后重试')
    const data = await res.json() as { djModes?: string[] }
    if (Array.isArray(data.djModes)) djModes = data.djModes
  }
  if ('quality' in selection && selection.quality === '480p' && !djModes.includes('pi2')) {
    throw new Error('请先在 Tela 部署 π-H3 2 步模块')
  }
  if ('quality' in selection && selection.quality === 'sr' && !djModes.includes('relayvsr-x2')) {
    throw new Error('请先在 Tela 部署 RelayVSR 超分模块')
  }
  const force = 'forceFusion' in selection && selection.forceFusion
  const agent = new Agent({
    id: 'h3-frame', name: '分镜导演', instructions: frameInstructions + (force
      ? '\n用户已经明确选择融合重绘，固定 frame=fusion、mode=auto。不再选择其他路径。若机位改变，只继承适用的环境与光线，以当前提示词重新构图。' : ''),
    model: await getModel(undefined, selection.model, selection.config_id),
  })
  return async (context: FrameInput, source: z.infer<typeof assets>, first?: string | null, tail?: string, sceneAnchor?: string) => {
    const choices = frameChoices(context, djModes)
    if (force && !choices.fusion) throw new Error('融合需要上一镜视频及 1 至 8 张参考图')
    const allowed = force ? { fusion: choices.fusion } : choices
    const visuals = source.images.map((file, i) => ({ file, label: source.labels[i] || '参考素材' + (i + 1) }))
    if (first) visuals.unshift({ file: imagePath.parse(first), label: '本镜已有首帧' })
    if (sceneAnchor && sceneAnchor !== tail) visuals.unshift({ file: imagePath.parse(sceneAnchor), label: '同场全景站位参考' })
    if (tail) visuals.unshift({ file: tail, label: '上一镜实际尾帧' })
    const text = JSON.stringify({ ...context, choices: allowed, imageLabels: visuals.map(v => v.label) })
    const pictures = await Promise.all(visuals.map(async v => ({
      type: 'image' as const,
      image: await readImageAsCompressedDataUrl(v.file, { maxWidth: 768, maxHeight: 768, quality: 82 }),
    })))
    const result = await agent.generate(pictures.length ? [{ role: 'user', content: [{ type: 'text', text }, ...pictures] }] : text,
      { abortSignal: AbortSignal.timeout(90000) })
    const plan = parseFramePlan(result.text, allowed, force)
    if ('quality' in selection && selection.quality === '720p' && djModes.includes('spectral') && plan.mode === 'auto' && plan.frame !== 'extend') {
      plan.mode = 'spectral'
    }
    return compileFramePlan(plan, context, source.images, source.labels, tail, source.imagePrompt)
  }
}

export function findMissingBoundAssets(storyboardIds: number[]): string[] {
  if (!storyboardIds.length) return []
  const missing = new Set<string>()
  const sbs = db.select({ id: schema.storyboards.id, sceneId: schema.storyboards.sceneId })
    .from(schema.storyboards)
    .where(and(inArray(schema.storyboards.id, storyboardIds), isNull(schema.storyboards.deletedAt))).all()
  const sceneIds = [...new Set(sbs.map(s => s.sceneId).filter((v): v is number => v != null))]
  if (sceneIds.length) {
    const scenes = db.select({ id: schema.scenes.id, location: schema.scenes.location, time: schema.scenes.time, imageUrl: schema.scenes.imageUrl })
      .from(schema.scenes).where(and(inArray(schema.scenes.id, sceneIds), isNull(schema.scenes.deletedAt))).all()
    for (const s of scenes) {
      if (!s.imageUrl?.trim()) missing.add(`场景「${s.location}${s.time ? '·' + s.time : ''}」`)
    }
  }
  const sbChars = db.select({
    charName: schema.characters.name,
    charImg: schema.characters.imageUrl,
    stylingId: schema.storyboardCharacters.stylingId,
    stylingName: schema.characterStylings.name,
    stylingImg: schema.characterStylings.imageUrl,
  })
    .from(schema.storyboardCharacters)
    .innerJoin(schema.characters, eq(schema.characters.id, schema.storyboardCharacters.characterId))
    .leftJoin(schema.characterStylings, eq(schema.characterStylings.id, schema.storyboardCharacters.stylingId))
    .where(and(inArray(schema.storyboardCharacters.storyboardId, storyboardIds), isNull(schema.characters.deletedAt))).all()
  for (const row of sbChars) {
    if (row.stylingId != null) {
      if (!row.stylingImg?.trim()) missing.add(`角色造型「${row.charName}·${row.stylingName || row.stylingId}」`)
    } else if (!row.charImg?.trim()) {
      missing.add(`角色「${row.charName}」`)
    }
  }
  const sbProps = db.select({ name: schema.props.name, imageUrl: schema.props.imageUrl })
    .from(schema.storyboardProps)
    .innerJoin(schema.props, eq(schema.props.id, schema.storyboardProps.propId))
    .where(and(inArray(schema.storyboardProps.storyboardId, storyboardIds), isNull(schema.props.deletedAt))).all()
  for (const p of sbProps) {
    if (!p.imageUrl?.trim()) missing.add(`道具「${p.name}」`)
  }
  return [...missing]
}

const withShotMeta = (s: z.infer<typeof shot> | null, row?: typeof schema.storyboards.$inferSelect | null) => s ? {
  ...s,
  shotType: s.shotType || row?.shotType || undefined,
  angle: s.angle || row?.angle || undefined,
  movement: s.movement || row?.movement || undefined,
} : null

export async function recommendSingle(input: z.infer<typeof singleFrameInput>) {
  const sb = schema.storyboards
  const current = db.select().from(sb).where(and(eq(sb.id, input.id), isNull(sb.deletedAt))).get()
  if (!current) throw new Error('分镜不存在')
  const siblings = db.select().from(sb).where(and(eq(sb.episodeId, current.episodeId), isNull(sb.deletedAt)))
    .orderBy(asc(sb.storyboardNumber), asc(sb.id)).all()
  const idx = siblings.findIndex(s => s.id === current.id)
  const prev = siblings[idx - 1]
  const nextRow = siblings[idx + 1]
  const video = prev?.videoUrl || prev?.composedVideoUrl
  const tail = video && fs.existsSync(getAbsolutePath(video)) ? await extractTail(current.id, video) : undefined
  const first = input.first ? current.firstFrameImage : null
  const sameScene = Boolean(prev && ((current.sceneId && prev.sceneId === current.sceneId)
    || (input.previous?.scene?.trim() && input.current.scene?.trim() && input.previous.scene.trim() === input.current.scene.trim())))
  const decide = await prepareDirector(input)
  return decide({ previous: withShotMeta(input.previous, prev), current: withShotMeta(input.current, current)!,
    next: withShotMeta(input.next, nextRow), refs: input.images.length,
    first: !!first, tail: !!tail, sameScene, quality: '720p' }, input, first, tail)
}

type Item = { number: number; stage: string; frame?: string; mode?: string; reason?: string; error?: string }
type Run = { running: boolean; stopping: boolean; quality: string; items: Item[] }
export const runs = new Map<number, Run>()

async function waitTask(taskId: number) {
  const tasks = schema.sysTask
  for (;;) {
    const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get()
    if (!task || task.status === 'failed') throw new Error(task?.errorMsg || '任务不存在')
    if (task.status === 'completed') {
      if (!task.localPath) throw new Error('生成结果尚未保存')
      return task.localPath
    }
    await delay(2500)
  }
}

export async function startRun(input: RunInput) {
  const episode = db.select().from(schema.episodes).where(eq(schema.episodes.id, input.episode)).get()
  if (!episode || episode.deletedAt) throw new Error('剧集不存在')
  const drama = db.select().from(schema.dramas).where(eq(schema.dramas.id, episode.dramaId)).get()
  if (!drama) throw new Error('剧目不存在')
  const sb = schema.storyboards
  const rows = db.select().from(sb).where(and(eq(sb.episodeId, episode.id), isNull(sb.deletedAt)))
    .orderBy(asc(sb.storyboardNumber), asc(sb.id)).all()
  if (rows.length !== input.shots.length || rows.some((r, i) => r.id !== input.shots[i].id)) throw new Error('分镜顺序已变化，请刷新')
  const checkIdle = () => {
    if (runs.get(episode.id)?.running) throw new Error('本集已在自动生成')
  }
  checkIdle()
  const pendingIds = rows.filter(r => input.redo || !(r.videoUrl || r.composedVideoUrl)).map(r => r.id)
  const missingAssets = findMissingBoundAssets(pendingIds)
  if (missingAssets.length) {
    throw new Error('以下已绑定资产尚未生成图片，请先到「资产制作」补齐后再一键生成：' + missingAssets.join('、'))
  }
  const decide = await prepareDirector(input)
  const videoCfg = (await getConfigById(input.video_config_id))!
  let supportsExtend = false
  try {
    const r = await fetch(videoCfg.baseUrl.replace(/\/+$/, '') + '/api/models', {
      signal: AbortSignal.timeout(8000), headers: videoCfg.apiKey ? { Authorization: 'Bearer ' + videoCfg.apiKey } : {},
    })
    if (r.ok) {
      const m = await r.json() as { djModes?: string[] }
      supportsExtend = Array.isArray(m.djModes) && m.djModes.includes('extend')
    }
  } catch { /* ignore */ }
  const style = await getDramaStylePrompt(drama.id)
  checkIdle()
  const run: Run = { running: true, stopping: false, quality: input.quality,
    items: rows.map(r => ({ number: r.storyboardNumber, stage: '等待' })) }
  runs.set(episode.id, run)
  const read = (id: number) => db.select().from(sb).where(and(eq(sb.id, id), eq(sb.episodeId, episode.id), isNull(sb.deletedAt))).get()
  const summary = (i: number) => input.shots[i] ? withShotMeta(shot.parse(input.shots[i]), rows[i]) : null
  const ratio = drama.aspectRatio || '16:9'
  // sr：按 720P 规划首帧与模式，实际以 480P 生成后在同一任务内 RelayVSR 二倍超分
  const planQuality = input.quality === 'sr' ? '720p' : input.quality
  const sr = input.quality === 'sr'
  const canChainExtend = supportsExtend && !sr && input.quality === '720p'
  // 同场潜空间连拍链（仅存本地持久化 .safetensors 路径，场尾或换机位时单次 tela decode 连续解码成一条无接缝 MP4）
  const latentChain: Array<{ sbId: number; item: Item; latentPath: string; duration: number; firstFrame?: string }> = []
  const flushLatentChain = async () => {
    if (!latentChain.length) return
    const chain = latentChain.splice(0)
    for (const c of chain) c.item.stage = '连续解码'
    const outName = chain.length > 1
      ? `chain-${chain[0].sbId}-${chain[chain.length - 1].sbId}-${Date.now()}.mp4`
      : `shot-${chain[0].sbId}-${Date.now()}.mp4`
    const mergedRel = await decodeTelaLatentChain(
      videoCfg,
      chain.map(c => getAbsolutePath(c.latentPath)),
      outName,
    )
    await extractVideoPoster(mergedRel)
    const ts = now()
    db.transaction(tx => {
      for (const c of chain) {
        tx.update(sb).set({ videoUrl: mergedRel, updatedAt: ts }).where(eq(sb.id, c.sbId)).run()
      }
    })
    for (const c of chain) c.item.stage = '完成'
  }
  // 同场空间站位追踪：同一场景连续分镜共享全员名单、左右站位备忘与全景基准帧，切场时重置
  let sceneState: { key: string; cast: string; blocking?: string; anchorImage?: string } = { key: '', cast: '' }
  const sceneKeyOf = (row: typeof rows[number] | null | undefined, idx: number) =>
    row?.sceneId != null ? `id:${row.sceneId}` : `name:${(input.shots[idx]?.scene || '').trim()}`
  const collectSceneCast = (startIdx: number, key: string) => {
    const names = new Set<string>()
    for (let j = startIdx; j < rows.length; j++) {
      if (sceneKeyOf(rows[j], j) !== key) break
      for (const n of (input.shots[j]?.characters || '').split(/[、,，/]+/)) {
        if (n.trim()) names.add(n.trim())
      }
    }
    return [...names].join('、')
  }
  const processShot = async (i: number, item: Item) => {
    const current = input.shots[i]
    const row = read(current.id)
    if (!row) throw new Error('分镜已删除')
    const curSceneKey = sceneKeyOf(row, i)
    const sameScene = Boolean(i > 0 && curSceneKey && curSceneKey === sceneState.key)
    const nextRow = i + 1 < rows.length ? rows[i + 1] : null
    const sameSceneNext = Boolean(nextRow && curSceneKey && curSceneKey === sceneKeyOf(nextRow, i + 1))
    if (!sameScene) {
      await flushLatentChain()
      sceneState = { key: curSceneKey, cast: collectSceneCast(i, curSceneKey) }
    }
    if (!input.redo && (row.videoUrl || row.composedVideoUrl)) {
      await flushLatentChain()
      if (!sceneState.anchorImage && row.firstFrameImage && fs.existsSync(getAbsolutePath(row.firstFrameImage))) {
        sceneState.anchorImage = row.firstFrameImage
      }
      item.stage = '保留'
      return
    }
    const tasks = schema.sysTask
    const latest = (type: string) => db.select().from(tasks)
      .where(and(eq(tasks.storyboardId, row.id), eq(tasks.type, type))).orderBy(desc(tasks.id)).get()
    const last = latest('video')
    if (last?.status === 'processing' || (last?.status === 'failed' && last.errorCode !== 'generation_failed' && (last.taskId || last.resultUrl))) {
      item.stage = '等待原任务'
      if (last.status === 'failed') await recoverVideoTask(last.id)
      await waitTask(last.id)
      item.stage = '完成'
      return
    }
    if (last?.status === 'failed' && last.errorCode === 'submission_unknown') throw new Error('原任务提交状态未知，请先核对上游')
    // 断点续链：若该分镜已生成并落盘 .safetensors 潜空间但尚未连续解码，重试时直接复用避免重复跑 GPU
    if (!input.redo && canChainExtend && last?.status === 'completed'
      && last.localPath?.toLowerCase().endsWith('.safetensors')
      && fs.existsSync(getAbsolutePath(last.localPath))) {
      if (row.firstFrameImage && current.characters.trim() && !sceneState.anchorImage) sceneState.anchorImage = row.firstFrameImage
      latentChain.push({ sbId: row.id, item, latentPath: last.localPath, duration: current.duration, firstFrame: row.firstFrameImage || undefined })
      item.stage = '待连续解码'
      return
    }
    const prompt = current.prompt.trim() || current.description.trim()
    if (!prompt) throw new Error('缺少提示词和画面描述')
    const imageTask = latest('image')
    if (imageTask?.status === 'processing') {
      item.stage = '等待已有图片'
      await waitTask(imageTask.id)
    }
    if (run.stopping) return
    const first = read(row.id)?.firstFrameImage
    const prev = i ? read(rows[i - 1].id) : null
    const prevInChain = sameScene && latentChain.length > 0 && latentChain[latentChain.length - 1].sbId === prev?.id
    const tail = prev?.videoUrl || prev?.composedVideoUrl
    item.stage = 'AI 视觉分析'
    let tailImage = tail && fs.existsSync(getAbsolutePath(tail)) ? await extractTail(row.id, tail) : undefined
    // 同场时：若上一镜尚未解码（在潜空间链中）或为纯空镜，借用链内基准帧让导演评估是否继续 extend 或换机位 fusion
    const prevHadChars = Boolean(summary(i - 1)?.characters.trim())
    const anchorReady = Boolean(sameScene && sceneState.anchorImage && fs.existsSync(getAbsolutePath(sceneState.anchorImage)))
    const useAnchorFallback = anchorReady && (!tailImage || !prevHadChars)
    const chainPreview = prevInChain ? (latentChain[latentChain.length - 1].firstFrame || sceneState.anchorImage) : undefined
    const fusionBase = useAnchorFallback ? sceneState.anchorImage : (tailImage || chainPreview)
    const chainCount = prevInChain ? latentChain.length : 0
    const chainDurationSec = prevInChain ? latentChain.reduce((s, c) => s + c.duration, 0) : 0
    const context = { previous: summary(i - 1), current: summary(i)!, next: summary(i + 1),
      refs: current.images.length, first: !!first, tail: !!fusionBase, tailIsAnchor: useAnchorFallback || prevInChain,
      latent: prevInChain, chainCount, chainDurationSec, sameScene,
      blocking: sameScene ? sceneState.blocking : undefined,
      sceneCast: sceneState.cast || undefined, quality: planQuality }
    const analyze = () => decide(context, current, first, fusionBase, sameScene ? sceneState.anchorImage : undefined)
    const plan = await analyze().catch(() => run.stopping ? null : analyze())
    if (!plan) return
    Object.assign(item, plan)
    if (plan.blocking) sceneState.blocking = plan.blocking
    if (run.stopping) return

    // 路径 A：潜空间 39 帧无缝续写（extend）
    if (plan.frame === 'extend' && prevInChain) {
      const prevLatent = latentChain[latentChain.length - 1].latentPath
      const voices = await resolveStoryboardVoiceReferences(plan.videoPrompt, row.id, [])
      if (run.stopping) return
      item.stage = '潜空间续写'
      const latentRel = await waitTask(await generateVideo({
        storyboardId: row.id, dramaId: drama.id, configId: input.video_config_id, model: input.videoModel,
        duration: current.duration, resolution: '720p', aspectRatio: ratio, generateAudio: true,
        prompt: style ? style + '，\n' + voices.prompt : voices.prompt, referenceAudioUrls: voices.audioUrls,
        telaExtendFrom: prevLatent, telaExtendFrames: 39, telaPrefixNoiseAug: 0.05, telaDecodeOff: true,
        telaMode: 'auto', forceNew: last?.status === 'failed',
      }))
      latentChain.push({ sbId: row.id, item, latentPath: latentRel, duration: current.duration })
      const newSec = latentChain.reduce((s, c) => s + c.duration, 0)
      if (!sameSceneNext || latentChain.length >= 4 || newSec >= 36) {
        await flushLatentChain()
      } else {
        item.stage = '待连续解码'
      }
      return
    }

    // 路径 B：非续写（换机位 fusion / draw / keep / tail）— 若上镜仍在潜空间链中，先连续解码落盘再抽真实尾帧
    if (latentChain.length > 0) {
      await flushLatentChain()
      const refreshedPrev = i ? read(rows[i - 1].id) : null
      const refreshedTail = refreshedPrev?.videoUrl || refreshedPrev?.composedVideoUrl
      if (refreshedTail && fs.existsSync(getAbsolutePath(refreshedTail))) {
        tailImage = await extractTail(row.id, refreshedTail)
        if (plan.frame === 'fusion' && plan.imageRefs.length > 0) {
          plan.imageRefs = [tailImage, ...plan.imageRefs.slice(1)]
        }
      }
    }

    let frame = plan.frame === 'keep' ? first : undefined
    if (plan.frame === 'tail' && tailImage) {
      item.stage = '提取尾帧'
      frame = tailImage
      if (!first) db.update(sb).set({ firstFrameImage: frame, updatedAt: now() }).where(eq(sb.id, row.id)).run()
    }
    if (plan.frame === 'draw' || plan.frame === 'fusion') {
      item.stage = plan.frame === 'fusion' ? '融合首帧' : '绘制首帧'
      frame = await waitTask(await generateImage({
        storyboardId: row.id, dramaId: drama.id, frameType: 'first_frame', prompt: plan.imagePrompt,
        referenceImages: plan.imageRefs, model: input.imageModel, configId: input.imageConfig || episode.imageConfigId || undefined,
        size: ratio === '9:16' ? '1024x1536' : ratio === '1:1' ? '1024x1024' : '1536x1024',
      }))
    }
    if (frame && current.characters.trim() && !sceneState.anchorImage) sceneState.anchorImage = frame
    if (plan.frame !== 'refs' && !frame) throw new Error('首帧不可用')
    const voices = await resolveStoryboardVoiceReferences(plan.videoPrompt, row.id, [])
    if (run.stopping) return
    const fresh = read(row.id)
    if (!fresh || fresh.videoUrl !== row.videoUrl || fresh.composedVideoUrl !== row.composedVideoUrl) { item.stage = '保留'; return }
    // 同场且下一镜仍在同一场景且走 FL2VA 单首帧时，先输出 .safetensors 潜空间文件供下一镜无缝 --extend 续写
    const startChain = canChainExtend && sameSceneNext && plan.route === 'first'
    item.stage = startChain ? '生成潜空间' : '生成视频'
    const outRel = await waitTask(await generateVideo({
      storyboardId: row.id, dramaId: drama.id, configId: input.video_config_id, model: input.videoModel,
      duration: current.duration, resolution: sr ? '480p' : input.quality, aspectRatio: ratio, generateAudio: true,
      prompt: style ? style + '，\n' + voices.prompt : voices.prompt, referenceAudioUrls: voices.audioUrls,
      firstFrameUrl: plan.route === 'first' ? frame! : undefined,
      referenceImageUrls: plan.route === 'anchor' ? [frame!, ...current.images] : frame ? [] : current.images,
      telaMode: plan.mode, telaUpscaler: sr ? 'relayvsr-x2' : undefined,
      telaDecodeOff: startChain || undefined, forceNew: last?.status === 'failed',
    }))
    if (startChain && outRel.toLowerCase().endsWith('.safetensors')) {
      latentChain.push({ sbId: row.id, item, latentPath: outRel, duration: current.duration, firstFrame: frame || undefined })
      item.stage = '待连续解码'
    } else {
      item.stage = '完成'
    }
  }
  async function execute() {
    try {
      for (const [i, item] of run.items.entries()) {
        if (run.stopping) break
        try { await processShot(i, item) }
        catch (error) {
          if (latentChain.length > 0) {
            await flushLatentChain().catch((flushErr) => {
              for (const it of run.items) {
                if (it.stage === '连续解码' || it.stage === '待连续解码') { it.stage = '失败'; it.error = safeTaskError(flushErr) }
              }
            })
          }
          item.stage = '失败'; item.error = safeTaskError(error)
        }
      }
      if (latentChain.length > 0) {
        try { await flushLatentChain() }
        catch (error) {
          for (const item of run.items) {
            if (item.stage === '连续解码' || item.stage === '待连续解码') { item.stage = '失败'; item.error = safeTaskError(error) }
          }
        }
      }
    } finally {
      if (run.stopping) for (const item of run.items) {
        if (!['保留', '完成', '失败'].includes(item.stage)) item.stage = '已停止'
      }
      run.running = false
    }
  }
  void execute()
  return run
}
