import test from 'node:test'
import assert from 'node:assert/strict'
import { TelaVideoAdapter, alignTelaFrames, resolveTelaSize } from '../src/services/adapters/tela-video.js'

const cfg = {
  provider: 'tela',
  baseUrl: 'http://127.0.0.1:8787/',
  apiKey: '',
  model: 'MiniMax-H3-Tela',
}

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
