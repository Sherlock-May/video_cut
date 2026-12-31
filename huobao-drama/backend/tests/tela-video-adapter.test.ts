import test from 'node:test'
import assert from 'node:assert/strict'
import { TelaVideoAdapter, alignTelaFrames, buildTelaDecodeRequest, resolveTelaSize, resolveTelaPreferredAssets, sanitizeTelaVideoPrompt, validateTelaOptions } from '../src/services/adapters/tela-video.js'

const cfg = {
  provider: 'tela',
  baseUrl: 'http://127.0.0.1:8787/',
  apiKey: '',
  model: 'MiniMax-H3-Tela',
}

test('H3 模式按素材校验，不允许将服务器路径当作控制素材', () => {
  assert.ok(validateTelaOptions('pi4', undefined, false, 2, false))
  assert.ok(validateTelaOptions('tao', 'static/videos/../bad.mp4', false, 1, false))
  assert.ok(validateTelaOptions('control', '/etc/file.mp4', false, 1, false))
  assert.ok(validateTelaOptions('fast', undefined, true, 1, false))
  assert.equal(validateTelaOptions('control', 'static/uploads/a.mp4', false, 2, false), undefined)
})

test('π-H3 使用 FL2VA 而非 Pika，未安装模块拒绝降级', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    checkpoints: ['ref2va-nvfp4', 'fl2va_pruned_int8'].map(absPath => ({ absPath })),
    loras: [{ absPath: 'pika_h3_flex_fl2va' }], djModes: ['pi4'],
  }))
  assert.equal((await resolveTelaPreferredAssets(cfg.baseUrl, true)).loras?.[0].absPath, 'pika_h3_flex_fl2va')
  assert.deepEqual(await resolveTelaPreferredAssets(cfg.baseUrl, false, 'pi4'), { checkpoint: 'fl2va_pruned_int8' })
  await assert.rejects(resolveTelaPreferredAssets(cfg.baseUrl, false, 'fast'), /DJ_MODULES/)
})

test('特殊模式只传对应的生成参数，保留种子 0', () => {
  const adapter = new TelaVideoAdapter()
  const build = (telaMode: string, extra = {}) => adapter.buildGenerateRequest(cfg, {
    id: 1, prompt: '@图片2主角走近', seed: 0, telaMode, ...extra,
  }).body
  for (const steps of [2, 4]) {
    const pi = build('pi' + steps, { firstFrameUrl: '/first.png' })
    assert.deepEqual([pi.sampler, pi.steps, pi.cfg, pi.seed], ['piflow', steps, 1, 0])
    assert.ok(!pi.prompt.includes('@图片2') && pi.prompt.endsWith('主角走近'))
  }
  const refs = { referenceImageUrls: '["/a.png"]', telaSource: '/clip.mp4' }
  assert.equal(build('control', refs).djControl, '/clip.mp4')
  assert.equal(build('tao', refs).canvas, '/clip.mp4')
  assert.equal(build('tao', refs).audio, undefined)
  assert.equal(build('fast', refs).steps, 8)
  assert.equal(build('spectral').djMode, 'spectral')
  assert.deepEqual(build('seedvr2-7b').upscaler, { model: 'seedvr2-7b', scale: 2 })
})

test('alignTelaFrames and resolveTelaSize satisfy Tela constraints', () => {
  assert.equal(alignTelaFrames(5), 124)
  assert.equal(alignTelaFrames(10), 243)
  const [w, h] = resolveTelaSize('9:16', '480p')
  assert.equal(w % 32, 0)
  assert.equal(h % 32, 0)
  assert.deepEqual([w, h], [480, 832])
  assert.deepEqual(resolveTelaSize('16:9'), [1280, 704])
})

test('TelaVideoAdapter builds T2VA / FL2VA / Ref2VA requests', () => {
  const adapter = new TelaVideoAdapter()

  const t2v = adapter.buildGenerateRequest(cfg, { id: 1, prompt: '雨夜霓虹街景', duration: 5, aspectRatio: '16:9' })
  assert.equal(t2v.url, 'http://127.0.0.1:8787/api/jobs')
  assert.equal(t2v.body.mode, 'T2VA')
  assert.equal(t2v.body.frames, 124)
  assert.equal(t2v.body.audio, 'generate')
  assert.equal(t2v.body.stepCache, 'off')
  assert.equal(t2v.body.facefix, undefined)
  assert.equal(t2v.body.crf, 15)

  const fl2v = adapter.buildGenerateRequest(cfg, {
    id: 2,
    prompt: '人物转头微笑',
    firstFrameUrl: '/content/tela-webui/uploads/a.png',
    lastFrameUrl: '/content/tela-webui/uploads/b.png',
  })
  assert.equal(fl2v.body.mode, 'FL2VA')
  assert.equal(fl2v.body.firstFrame, '/content/tela-webui/uploads/a.png')
  assert.equal(fl2v.body.lastFrame, '/content/tela-webui/uploads/b.png')

  const ref2v = adapter.buildGenerateRequest(cfg, {
    id: 3,
    prompt: '主角推门进入咖啡店',
    referenceImageUrls: JSON.stringify(['/content/tela-webui/uploads/c.png']),
    generateAudio: false,
  })
  assert.equal(ref2v.body.mode, 'Ref2VA')
  assert.deepEqual(ref2v.body.refs, [{ absPath: '/content/tela-webui/uploads/c.png', kind: 'image' }])
  assert.equal(ref2v.body.audio, undefined)
})

test('TelaVideoAdapter parses job submission and polling responses', () => {
  const adapter = new TelaVideoAdapter()
  const gen = adapter.parseGenerateResponse({ job: { id: 'job-123', status: 'queued' } })
  assert.deepEqual(gen, { isAsync: true, taskId: 'job-123' })

  const done = adapter.parsePollResponse(
    {
      jobs: [
        { id: 'other', status: 'running' },
        { id: 'job-123', status: 'completed', outputFilename: 'job-123.mp4', request: { frames: 124 } },
      ],
    },
    { taskId: 'job-123', baseUrl: 'http://127.0.0.1:8787/' },
  )
  assert.equal(done.status, 'completed')
  assert.equal(done.videoUrl, 'http://127.0.0.1:8787/api/outputs/job-123.mp4')
  assert.equal(done.duration, 5)
})

test('480P+超分档：生成 480P 并在同一任务追加 RelayVSR 二倍超分，tao 不叠加', () => {
  const adapter = new TelaVideoAdapter()
  const sr = adapter.buildGenerateRequest(cfg, {
    id: 9, prompt: '街口对话', duration: 6, aspectRatio: '16:9', resolution: '480p',
    referenceImageUrls: JSON.stringify(['/content/a.png']), telaUpscaler: 'relayvsr-x2',
  })
  assert.equal(sr.body.width, 832)
  assert.equal(sr.body.height, 480)
  assert.deepEqual(sr.body.upscaler, { model: 'relayvsr-x2', scale: 2 })
  const tao = adapter.buildGenerateRequest(cfg, {
    id: 10, prompt: '放大', referenceImageUrls: JSON.stringify(['/content/a.png']),
    telaMode: 'tao', telaSource: '/content/src.mp4', telaUpscaler: 'relayvsr-x2',
  })
  assert.equal(tao.body.upscaler, undefined)
})

test('sanitizeTelaVideoPrompt 清除外语国别词、拟声词，规范内心独白并追加禁字幕与禁BGM约束', () => {
  const raw = 'Korean webtoon manhwa style，0-3秒：林辰（内心独白）：「不妙」音效：滴滴滴——！'
  const out = sanitizeTelaVideoPrompt(raw, true)
  assert.ok(!/\bKorean\b/i.test(out))
  assert.ok(out.includes('webtoon comic illustration'))
  assert.ok(out.includes('林辰闭口不张嘴，画外内心独白低声说道：「不妙」'))
  assert.ok(out.includes('电子设备发出急促蜂鸣提示音') && !out.includes('滴滴滴'))
  assert.ok(out.includes('严禁生成任何字幕条') && out.includes('no background music'))
  const silent = sanitizeTelaVideoPrompt('纯画面测试', false)
  assert.ok(silent.includes('严禁生成任何字幕条') && !silent.includes('no background music'))
})

test('Tela 潜空间续写（djExtend/djDecodeOff）自动关闭 spectral 避免引擎冲突，并可构造 Decode 连续解码请求', () => {
  const adapter = new TelaVideoAdapter()
  const extReq = adapter.buildGenerateRequest(cfg, {
    id: 11,
    prompt: '放下大哥大侧脸盘问',
    duration: 9,
    aspectRatio: '16:9',
    telaMode: 'spectral',
    telaExtendFrom: '/content/tela-webui/uploads/seg1.safetensors',
    telaExtendFrames: 39,
    telaPrefixNoiseAug: 0.05,
    telaDecodeOff: true,
  } as any)
  assert.equal(extReq.body.mode, 'FL2VA')
  assert.equal(extReq.body.djExtend, '/content/tela-webui/uploads/seg1.safetensors:39')
  assert.equal(extReq.body.djPrefixNoiseAug, 0.05)
  assert.equal(extReq.body.djDecodeOff, true)
  assert.equal(extReq.body.djMode, undefined)
  assert.equal(extReq.body.firstFrame, undefined)

  const decodeReq = buildTelaDecodeRequest(cfg, ['/u/s1.safetensors', '/u/s2.safetensors'])
  assert.equal(decodeReq.url, 'http://127.0.0.1:8787/api/jobs')
  assert.equal(decodeReq.body.mode, 'Decode')
  assert.deepEqual(decodeReq.body.djDecodeSegments, ['/u/s1.safetensors', '/u/s2.safetensors'])
  assert.equal(decodeReq.body.crf, 15)
})
