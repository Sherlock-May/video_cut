import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent } from '@mastra/core/agent'
import { eq } from 'drizzle-orm'
import { compileFramePlan, frameChoices, hasOffFrameCharacterCut, parseFramePlan } from '../src/services/tela-recommend.js'

const shot = { scene: '办公室', characters: '林辰', prompt: '起身', description: '', duration: 3 }
test('融合图占第一个位置，默认走 FL2VA 硬锁首帧并透传轴线站位，显式 useRefs 才走 Ref2VA 锚定', () => {
  const prompt = '0-3秒：@图片2林辰说「好」。\n3-6秒：@图片1办公室。'
  const ctx = { previous: shot, current: { ...shot, prompt }, next: null, tail: true, first: false, refs: 2, sameScene: true, quality: '720p' as const }
  const choices = frameChoices(ctx, [])
  assert.equal(choices.draw, undefined)
  assert.equal(choices.refs, undefined)
  assert.ok(choices.fusion && choices.tail)
  const planFl2va = parseFramePlan('{"frame":"fusion","mode":"auto","useRefs":false,"blocking":"左侧办公室窗户，右侧林辰面向左","reason":"同场换景别","motion":"保持发型"}', choices)
  const fl2vaResult = compileFramePlan(planFl2va, ctx, ['scene', 'man'], ['办公室', '林辰'], 'prev', '@图片2林辰起身')
  assert.equal(fl2vaResult.route, 'first')
  assert.equal(fl2vaResult.blocking, '左侧办公室窗户，右侧林辰面向左')
  assert.ok(fl2vaResult.imagePrompt.includes('空间站位（严禁越轴互换）：左侧办公室窗户，右侧林辰面向左'))
  assert.ok(fl2vaResult.videoPrompt.includes('保持人物左右站位不越轴：左侧办公室窗户，右侧林辰面向左'))
  assert.ok(!fl2vaResult.videoPrompt.includes('@图片'))
  const planAnchor = parseFramePlan('{"frame":"fusion","mode":"auto","useRefs":true,"blocking":"右侧林辰","reason":"多人反打","motion":"保持发型"}', choices)
  const result = compileFramePlan(planAnchor, ctx, ['scene', 'man'], ['办公室', '林辰'], 'prev', '@图片2林辰起身')
  assert.equal(result.route, 'anchor')
  assert.deepEqual(result.imageRefs, ['prev', 'scene', 'man'])
  assert.ok(result.imagePrompt.endsWith('@图片3林辰起身'))
  assert.ok(result.videoPrompt.endsWith('0-3秒：@图片3林辰说「好」。\n3-6秒：@图片2办公室。'))
  assert.equal(ctx.current.prompt, prompt)
  const preview = compileFramePlan({ ...planFl2va, mode: 'pi2' }, { ...ctx, quality: '480p' }, ['scene', 'man'], [], 'prev', '')
  assert.equal(preview.route, 'first')
  assert.ok(!preview.videoPrompt.includes('@图片'))
  assert.ok(!frameChoices({ ...ctx, refs: 9 }, []).fusion)
  assert.throws(() => compileFramePlan(planAnchor, ctx, ['scene'], [], 'prev', '@图片2'))
  // 安全门：老式多子镜头若后半段切到首帧未出现的人物，即使 useRefs=false 也强制 Ref2VA 附带全员原图防换脸换装
  const offFramePrompt = '0-4秒：特写，@图片2林辰淡淡一笑。\n4-7秒：中景，@图片3沈万山端茶杯，@图片4沈清雪愣住。'
  assert.equal(hasOffFrameCharacterCut(offFramePrompt, '林辰、沈清雪、沈万山'), true)
  assert.equal(hasOffFrameCharacterCut('0-3秒：林辰与沈清雪对话。\n3-6秒：林辰点头，沈清雪微笑。', '林辰、沈清雪'), false)
  const guarded = compileFramePlan(planFl2va, { ...ctx, current: { ...shot, characters: '林辰、沈清雪、沈万山', prompt: offFramePrompt } },
    ['scene', 'linchen', 'shenwanshan', 'shenqingxue'], ['办公室', '林辰', '沈万山', '沈清雪'], 'prev', '林辰特写')
  assert.equal(guarded.route, 'anchor')
  // 同场缺上一镜尾帧：有 anchor 回退时仅开放 fusion（不开放 tail）；无任何尾帧时模型误选 fusion 自动回退 draw 防连环失败
  const anchorChoices = frameChoices({ ...ctx, tailIsAnchor: true }, [])
  assert.equal(anchorChoices.tail, undefined)
  assert.ok(anchorChoices.fusion)
  const noTailChoices = frameChoices({ ...ctx, tail: false }, [])
  assert.equal(parseFramePlan('{"frame":"fusion","mode":"auto","reason":"同场"}', noTailChoices).frame, 'draw')
})
test('480P 限制两步模式，切镜和第一镜不能借用不存在的尾帧', () => {
  const context = { previous: null, current: shot, next: null, first: false, refs: 2, tail: true, quality: '480p' as const }
  assert.deepEqual(frameChoices(context, ['fast', 'pi2']), { draw: ['pi2'] })
  const choices = frameChoices({ ...context, previous: shot, first: true, quality: '720p' }, ['fp16', 'fast'])
  assert.deepEqual(choices.tail, ['auto', 'fp16'])
  assert.deepEqual(choices.refs, ['auto', 'fp16', 'fast'])
  assert.throws(() => parseFramePlan('{"frame":"tail","mode":"fast","reason":"x"}', choices))
  assert.equal(parseFramePlan('{"frame":"refs","mode":"fast","reason":"x"}', choices).frame, 'refs')
})

test('模拟整集串行生成，保留成片，失败继续，等待上镜保存后取尾帧', { skip: !process.env.FFMPEG_BIN, timeout: 60000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tela-run-'))
  Object.assign(process.env, { SQLITE_PATH: join(root, 'db.sqlite3'), HUOBAO_DATA_DIR: root, STORAGE_PATH: join(root, 'static'), MYSQL_AUTO_IMPORT: 'false' })
  const { db, schema } = await import('../src/db/index.js')
  const { startRun } = await import('../src/services/tela-run.js')
  const fixture = join(root, 'fixture.mp4')
  execFileSync(process.env.FFMPEG_BIN!, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=128x96:r=24:d=2', fixture])
  const requests: any[] = []
  const png = join(root, 'static/images/test.png')
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/api/outputs')) return res.end(readFileSync(fixture))
    const json = (data: unknown) => res.end(JSON.stringify(data))
    if (req.url === '/api/models') return json({ djModes: ['pi2', 'spectral', 'relayvsr-x2'], checkpoints: [{ absPath: '/fl2va_pruned_int8' }, { absPath: '/ref2va_pruned_int8' }] })
    if (req.url?.includes('/images/')) return json({ data: [{ b64_json: readFileSync(png).toString('base64') }] })
    if (req.url === '/api/uploads') { req.resume(); return json({ absPath: '/ref-' + Math.random() + '.png' }) }
    if (req.url === '/api/jobs' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push(JSON.parse(body))
      return json({ job: { id: String(requests.length) } })
    }
    return json({ jobs: requests.map((_, i) => ({ id: String(i + 1), status: 'completed', outputFilename: 'result.mp4' })) })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); db.$client.close(); rmSync(root, { recursive: true, force: true }) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const ts = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  for (const [serviceType, provider] of [['text', 'openai'], ['video', 'tela'], ['image', 'openai']]) {
    db.insert(schema.aiServiceConfigs).values({ ...ts, serviceType, provider, model: '["test"]', name: provider,
      baseUrl: 'http://127.0.0.1:' + address.port, apiKey: 'test', isActive: true }).run()
  }
  const drama = db.insert(schema.dramas).values({ ...ts, title: '测试' }).returning().get()
  const ep = db.insert(schema.episodes).values({ ...ts, episodeNumber: 1, dramaId: drama.id, title: '一' }).returning().get()
  const shots = [1, 2, 3, 4].map(n => {
    const row = db.insert(schema.storyboards).values({ ...ts, episodeId: ep.id, storyboardNumber: n,
      videoUrl: n === 1 ? 'static/videos/old.mp4' : null }).returning().get()
    return { ...shot, id: row.id, images: [], labels: [], imagePrompt: '', prompt: n === 2 ? '' : shot.prompt }
  })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(root, 'static/images'), { recursive: true })
  execFileSync(process.env.FFMPEG_BIN!, ['-loglevel', 'error', '-i', fixture, '-frames:v', '1', join(root, 'static/images/test.png')])
  t.mock.method(Agent.prototype, 'generate', async (prompt: any) => {
    const content = typeof prompt === 'string' ? [{ text: prompt }] : prompt[0].content
    const context = JSON.parse(content[0].text)
    assert.equal(content.length, context.imageLabels.length + 1)
    for (const part of content.slice(1)) assert.match(part.image, /^data:image\//)
    return { text: JSON.stringify(context.quality === '720p'
      ? { frame: context.tail ? 'fusion' : 'refs', mode: 'auto', useRefs: true, blocking: '左侧林辰面向右', reason: '多人' }
      : { frame: context.tail ? 'tail' : 'draw', mode: 'pi2', reason: '顺接' }) }
  })
  const input = { episode: ep.id, shots, quality: '480p' as const, video_config_id: 2, config_id: 1 }
  const run = await startRun(input)
  await assert.rejects(startRun(input), /自动生成/)
  while (run.running) await delay(250)
  assert.deepEqual(run.items.map(i => i.stage), ['保留', '失败', '完成', '完成'], JSON.stringify(run.items))
  assert.deepEqual(requests.map(r => [r.mode, r.width, r.steps]), [['FL2VA', 832, 2], ['FL2VA', 832, 2]])
  assert.equal(run.items[3].frame, 'tail')
  const retry = await startRun({ ...input, quality: '720p', shots: shots.map(s => ({ ...s, prompt: '多人', images: ['static/images/test.png'] })) })
  while (retry.running) await delay(250)
  assert.deepEqual(retry.items.map(i => i.stage), ['保留', '完成', '保留', '保留'], JSON.stringify(retry.items))
  assert.equal(requests[2].width, 1280)
  assert.equal(requests[2].mode, 'Ref2VA')
  assert.equal(requests[2].djMode, 'spectral')
  db.update(schema.storyboards).set({ videoUrl: null }).where(eq(schema.storyboards.id, shots[3].id)).run()
  const fusion = await startRun({ ...input, quality: '720p', shots: shots.map(s => ({ ...s, prompt: '@图片1林辰', images: ['static/images/test.png'], labels: ['人物 · 林辰'] })) })
  while (fusion.running) await delay(250)
  assert.equal(fusion.items[3].stage, '完成', JSON.stringify(fusion.items))
  assert.equal(requests[3].mode, 'Ref2VA')
  assert.equal(requests[3].djMode, 'spectral')
  assert.equal(requests[3].refs.length, 2)
  assert.ok(requests[3].prompt.endsWith('@图片2林辰'))
  db.update(schema.storyboards).set({ videoUrl: null }).where(eq(schema.storyboards.id, shots[3].id)).run()
  const srRun = await startRun({ ...input, quality: 'sr', shots: shots.map(s => ({ ...s, prompt: '@图片1林辰', images: ['static/images/test.png'], labels: ['人物 · 林辰'] })) })
  while (srRun.running) await delay(250)
  assert.equal(srRun.items[3].stage, '完成', JSON.stringify(srRun.items))
  assert.equal(requests[4].width, 832)
  assert.deepEqual(requests[4].upscaler, { model: 'relayvsr-x2', scale: 2 })
  const redo = await startRun({ ...input, redo: true })
  redo.stopping = true
  while (redo.running) await delay(100)
  assert.equal(requests.length, 5)
  assert.equal(redo.items[0].stage, '已停止')
  // 缺图校验 + 重复近义造型卡去重
  const unreadyScene = db.insert(schema.scenes).values({ ...ts, dramaId: drama.id, location: '未出图场景', time: '夜晚', prompt: '空场景' }).returning().get()
  db.update(schema.storyboards).set({ sceneId: unreadyScene.id, videoUrl: null }).where(eq(schema.storyboards.id, shots[3].id)).run()
  await assert.rejects(startRun({ ...input, quality: '720p' }), /尚未生成图片.*未出图场景/)
  const { upsertCharacterStylingCards } = await import('../src/agents/tools/extract-tools.js')
  const c = db.insert(schema.characters).values({ ...ts, dramaId: drama.id, name: '林辰', styling: '默认' }).returning().get()
  const st1 = await upsertCharacterStylingCards(drama.id, c.id, '默认', [{ name: '1998白衬衫', styling: '白衬衫黑裤' }])
  const st2 = await upsertCharacterStylingCards(drama.id, c.id, '默认', [{ name: '1998白衬衫西裤', styling: '白衬衫黑西裤' }])
  assert.equal(st1.created, 1)
  assert.equal(st2.created, 0)
})
