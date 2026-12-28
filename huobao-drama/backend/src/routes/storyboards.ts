import { Hono } from 'hono'
import { Agent } from '@mastra/core/agent'
import { getModel } from '../agents/index.js'
import { getConfigById } from '../services/ai.js'
import { extractTail, recommendSingle, runInput, runs, singleFrameInput, startRun } from '../services/tela-run.js'
import { safeTaskError } from '../services/video-download.js'
import { availableModes, parseRecommendation, recommendationInput, recommendationInstructions, recommendationPrompt } from '../services/tela-recommend.js'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { success, created, now, badRequest } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { logTaskPayload, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'

const app = new Hono()

app.post('/recommend-frame', async c => {
  const parsed = singleFrameInput.safeParse(await c.req.json())
  if (!parsed.success) return badRequest(c, '分镜信息不完整')
  const { current } = parsed.data
  if (!current.prompt.trim() && !current.description.trim()) return badRequest(c, '请填写当前镜头的提示词或画面描述')
  try {
    return success(c, await recommendSingle(parsed.data))
  } catch { return badRequest(c, '视觉分析失败，请检查首帧、绑定素材和文本模型的图片识别能力') }
})

app.post('/tela-run', async c => {
  const parsed = runInput.safeParse(await c.req.json())
  if (!parsed.success) return badRequest(c, '请检查分镜时长、模型和本地参考素材：' + parsed.error.issues[0].path.join('.'))
  try { return success(c, await startRun(parsed.data)) }
  catch (error) { return badRequest(c, safeTaskError(error)) }
})

app.get('/tela-run/:episode', c => success(c, runs.get(Number(c.req.param('episode'))) || { running: false, items: [] }))
app.post('/tela-run/:episode/stop', c => {
  const run = runs.get(Number(c.req.param('episode')))
  if (run?.running) run.stopping = true
  return success(c, run || { running: false, items: [] })
})

app.post('/recommend-tela', async c => {
  const parsed = recommendationInput.safeParse(await c.req.json())
  if (!parsed.success) return badRequest(c, '分镜信息不完整，请检查时长和模型配置')
  const input = parsed.data
  if (!input.current.prompt.trim() && !input.current.description.trim()) return badRequest(c, '请先填写当前镜头的视频提示词或画面描述')
  const configs = schema.aiServiceConfigs
  const rows = await db.select({ id: configs.id, type: configs.serviceType }).from(configs)
    .where(inArray(configs.id, [input.video_config_id, input.config_id].filter((id): id is number => !!id)))
  if (input.config_id && !rows.some(r => r.id === input.config_id && r.type === 'text')) return badRequest(c, '请选择有效的文本模型')
  const video = rows.some(r => r.id === input.video_config_id && r.type === 'video') && await getConfigById(input.video_config_id)
  if (!video || video.provider !== 'tela') return badRequest(c, '请先选择已启用的 Tela 视频服务')
  let modes: string[]
  try {
    const response = await fetch(video.baseUrl.replace(/\/+$/, '') + '/api/models', {
      signal: AbortSignal.timeout(5000),
      headers: video.apiKey ? { Authorization: 'Bearer ' + video.apiKey } : {},
    })
    if (!response.ok) throw new Error()
    const { djModes } = await response.json() as { djModes?: string[] }
    modes = availableModes(input, Array.isArray(djModes) ? djModes : [])
  } catch {
    return badRequest(c, '无法读取 Tela 模块，请检查视频服务连接')
  }
  if (modes.length === 1) return success(c, { mode: 'auto', reason: '当前只有默认 Pika 可用，未调用文本模型。' })
  try {
    const agent = new Agent({
      id: 'tela-recommend', name: 'H3 模式推荐', instructions: recommendationInstructions,
      model: await getModel(undefined, input.model, input.config_id),
    })
    const result = await agent.generate(recommendationPrompt(input, modes), { abortSignal: AbortSignal.timeout(60000) })
    return success(c, parseRecommendation(result.text, modes))
  } catch {
    return badRequest(c, '文本模型未返回有效推荐，请检查文本配置或重试')
  }
})

function normalizeCharacterStylingsInput(raw: unknown): Map<number, number | null> {
  const map = new Map<number, number | null>()
  if (!raw) return map
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const cid = Number((item as any).character_id ?? (item as any).characterId)
      const sidRaw = (item as any).styling_id ?? (item as any).stylingId
      const sid = sidRaw == null || sidRaw === '' ? null : Number(sidRaw)
      if (Number.isInteger(cid) && cid > 0) {
        map.set(cid, sid != null && Number.isInteger(sid) && sid > 0 ? sid : null)
      }
    }
    return map
  }
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
      const cid = Number(k)
      const sid = v == null || v === '' ? null : Number(v)
      if (Number.isInteger(cid) && cid > 0) {
        map.set(cid, sid != null && Number.isInteger(sid) && sid > 0 ? sid : null)
      }
    }
  }
  return map
}

async function sanitizeStylingMap(characterIds: number[], candidateMap: Map<number, number | null>): Promise<Map<number, number | null>> {
  const clean = new Map<number, number | null>()
  if (!characterIds.length || !candidateMap.size) return clean
  const validRows = await db.select({ id: schema.characterStylings.id, characterId: schema.characterStylings.characterId })
    .from(schema.characterStylings)
    .where(and(inArray(schema.characterStylings.characterId, characterIds), isNull(schema.characterStylings.deletedAt)))
  const validByChar = new Map<number, Set<number>>()
  for (const r of validRows) {
    const s = validByChar.get(r.characterId) || new Set<number>()
    s.add(r.id)
    validByChar.set(r.characterId, s)
  }
  for (const cid of characterIds) {
    const sid = candidateMap.get(cid) ?? null
    clean.set(cid, sid && validByChar.get(cid)?.has(sid) ? sid : null)
  }
  return clean
}

async function syncStoryboardCharacters(
  storyboardId: number,
  characterIds: number[],
  explicitStylings?: unknown,
) {
  const existingLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const mergedStylings = new Map<number, number | null>()
  for (const link of existingLinks) {
    if (link.stylingId != null) mergedStylings.set(link.characterId, link.stylingId)
  }
  if (explicitStylings !== undefined) {
    // 若传入的是完整对象映射，未出现在对象里的角色视为回退默认造型（null）
    if (explicitStylings && typeof explicitStylings === 'object' && !Array.isArray(explicitStylings)) {
      mergedStylings.clear()
    }
    for (const [cid, sid] of normalizeCharacterStylingsInput(explicitStylings)) {
      mergedStylings.set(cid, sid)
    }
  }

  await db.delete(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))

  const uniqueIds = [...new Set((characterIds || []).filter(Boolean))]
  if (!uniqueIds.length) return

  const validStylings = await sanitizeStylingMap(uniqueIds, mergedStylings)
  for (const characterId of uniqueIds) {
    await db.insert(schema.storyboardCharacters).values({
      storyboardId,
      characterId,
      stylingId: validStylings.get(characterId) ?? null,
    })
  }
}

async function getStoryboardCharacterIds(storyboardId: number) {
  const links = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  return links.map(link => link.characterId)
}

async function getStoryboardCharacterStylings(storyboardId: number): Promise<Record<string, number>> {
  const links = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const out: Record<string, number> = {}
  for (const link of links) {
    if (link.stylingId != null) out[String(link.characterId)] = link.stylingId
  }
  return out
}

async function syncStoryboardProps(storyboardId: number, propIds: number[]) {
  await db.delete(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, storyboardId))

  const uniqueIds = [...new Set((propIds || []).filter(Boolean))]
  if (!uniqueIds.length) return

  for (const propId of uniqueIds) {
    await db.insert(schema.storyboardProps).values({
      storyboardId,
      propId,
    })
  }
}

async function getStoryboardPropIds(storyboardId: number) {
  const links = await db.select().from(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, storyboardId))
  return links.map(link => link.propId)
}

async function validateStoryboardBindings(episodeId: number, sceneId: number | null | undefined, characterIds: number[] | undefined, propIds?: number[] | undefined) {
  const sceneLinks = await db.select().from(schema.episodeScenes)
    .where(eq(schema.episodeScenes.episodeId, episodeId))
  const episodeSceneIds = new Set(sceneLinks.map(link => link.sceneId))
  const characterLinks = await db.select().from(schema.episodeCharacters)
    .where(eq(schema.episodeCharacters.episodeId, episodeId))
  const episodeCharacterIds = new Set(characterLinks.map(link => link.characterId))
  const propLinks = await db.select().from(schema.episodeProps)
    .where(eq(schema.episodeProps.episodeId, episodeId))
  const episodePropIds = new Set(propLinks.map(link => link.propId))

  if (sceneId != null && !episodeSceneIds.has(sceneId)) {
    throw new Error('scene_id 必须来自当前集已关联场景')
  }

  const invalidCharacterIds = (characterIds || []).filter(id => !episodeCharacterIds.has(id))
  if (invalidCharacterIds.length) {
    throw new Error('character_ids 必须来自当前集已关联角色')
  }

  const invalidPropIds = (propIds || []).filter(id => !episodePropIds.has(id))
  if (invalidPropIds.length) {
    throw new Error('prop_ids 必须来自当前集已关联道具')
  }
}

// POST /storyboards
app.post('/', async (c) => {
  const body = await c.req.json()
  const ts = now()
  logTaskStart('StoryboardAPI', 'create', {
    episodeId: body.episode_id,
    shotNumber: body.storyboard_number || 1,
    sceneId: body.scene_id,
    characterIds: body.character_ids,
  })
  logTaskPayload('StoryboardAPI', 'create body', body)
  await validateStoryboardBindings(body.episode_id, body.scene_id, body.character_ids, body.prop_ids)
  const res = await db.insert(schema.storyboards).values({
    episodeId: body.episode_id,
    storyboardNumber: body.storyboard_number || 1,
    title: body.title,
    description: body.description,
    sceneId: body.scene_id,
    duration: body.duration || 10,
    createdAt: ts,
    updatedAt: ts,
  })
  await syncStoryboardCharacters(getInsertId(res), body.character_ids || [], body.character_stylings)
  await syncStoryboardProps(getInsertId(res), body.prop_ids || [])
  const [result] = await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.id, getInsertId(res)))
  logTaskSuccess('StoryboardAPI', 'create', {
    storyboardId: result.id,
    episodeId: result.episodeId,
    shotNumber: result.storyboardNumber,
  })
  return created(c, {
    ...toSnakeCase(result),
    character_ids: await getStoryboardCharacterIds(result.id),
    character_stylings: await getStoryboardCharacterStylings(result.id),
    prop_ids: await getStoryboardPropIds(result.id),
  })
})

// PUT /storyboards/:id
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()
  const [storyboard] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, id))
  if (!storyboard) return badRequest(c, '镜头不存在')
  logTaskStart('StoryboardAPI', 'update', {
    storyboardId: id,
    episodeId: storyboard.episodeId,
    fields: Object.keys(body),
  })
  logTaskPayload('StoryboardAPI', 'update body', body)

  const fieldMap: Record<string, string> = {
    title: 'title', description: 'description', shot_type: 'shotType',
    angle: 'angle', movement: 'movement', duration: 'duration',
    video_prompt: 'videoPrompt',
    image_prompt: 'imagePrompt', scene_id: 'sceneId', location: 'location',
    time: 'time', atmosphere: 'atmosphere', result: 'result',
    bgm_prompt: 'bgmPrompt', sound_effect: 'soundEffect',
    video_url: 'videoUrl',
    first_frame_image: 'firstFrameImage',
  }

  const updates: Record<string, any> = { updatedAt: now() }
  for (const [snakeKey, camelKey] of Object.entries(fieldMap)) {
    if (snakeKey in body) updates[camelKey] = body[snakeKey]
  }

  await validateStoryboardBindings(
    storyboard.episodeId,
    'scene_id' in body ? body.scene_id : storyboard.sceneId,
    'character_ids' in body ? body.character_ids : await getStoryboardCharacterIds(id),
    'prop_ids' in body ? body.prop_ids : await getStoryboardPropIds(id),
  )

  await db.update(schema.storyboards).set(updates).where(eq(schema.storyboards.id, id))
  if ('character_ids' in body || 'character_stylings' in body) {
    const nextCharIds = 'character_ids' in body ? (body.character_ids || []) : await getStoryboardCharacterIds(id)
    await syncStoryboardCharacters(id, nextCharIds, body.character_stylings)
  }
  if ('prop_ids' in body) await syncStoryboardProps(id, body.prop_ids || [])
  logTaskSuccess('StoryboardAPI', 'update', {
    storyboardId: id,
    updatedFields: Object.keys(updates),
    characterIds: body.character_ids,
    propIds: body.prop_ids,
  })
  return success(c)
})

// POST /storyboards/:id/extract-prev-tail — 抽取上一镜视频尾帧作为当前分镜首帧图
app.post('/:id/extract-prev-tail', async (c) => {
  const id = Number(c.req.param('id'))
  const [current] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, id))
  if (!current) return badRequest(c, '镜头不存在')

  const siblings = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, current.episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))
  const idx = siblings.findIndex(s => s.id === id)
  const prev = idx > 0 ? siblings[idx - 1] : null
  const video = prev?.videoUrl || prev?.composedVideoUrl
  if (!video) return badRequest(c, '上一镜尚未生成视频，无法抽取尾帧')

  let outRel: string
  try { outRel = await extractTail(id, video) }
  catch (error) { return badRequest(c, (error as Error).message) }
  await db.update(schema.storyboards)
    .set({ firstFrameImage: outRel, updatedAt: now() })
    .where(eq(schema.storyboards.id, id))
  return success(c, { first_frame_image: outRel })
})

// DELETE /storyboards/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  logTaskStart('StoryboardAPI', 'delete', { storyboardId: id })
  await db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, id))
  await db.delete(schema.storyboardProps).where(eq(schema.storyboardProps.storyboardId, id))
  await db.delete(schema.storyboards).where(eq(schema.storyboards.id, id))
  logTaskSuccess('StoryboardAPI', 'delete', { storyboardId: id })
  return success(c)
})

export default app
