import test from 'node:test'
import assert from 'node:assert/strict'
import { availableModes, parseRecommendation, recommendationInput, recommendationPrompt } from '../src/services/tela-recommend.js'

const current = { prompt: '人物闭眼', description: '办公室', scene: '深夜', characters: '林辰', duration: 12 }
const input = recommendationInput.parse({
  previous: { ...current, prompt: '电脑屏幕' }, current, next: null,
  first: false, refs: 2, video: false, control: false, video_config_id: 1,
})

test('匹配已部署模式和分镜素材，纯文字或首帧可用 π-H3', () => {
  const installed = ['pi2', 'pi4', 'fast', 'control', 'tao', 'fp16']
  assert.deepEqual(availableModes(input, installed), ['auto', 'fast', 'fp16'])
  assert.deepEqual(availableModes({ ...input, first: true }, installed), ['auto', 'pi2', 'pi4', 'fast', 'fp16'])
  assert.deepEqual(availableModes({ ...input, refs: 0 }, installed), ['auto', 'pi2', 'pi4', 'fp16'])
  assert.deepEqual(availableModes({ ...input, control: true, video: true }, ['control', 'tao']), ['auto', 'control', 'tao'])
  assert.deepEqual(availableModes(input, []), ['auto'])
})

test('相邻镜头按顺序传入，首尾缺失时不虚构，不传模型设置', () => {
  const data = JSON.parse(recommendationPrompt(input, ['auto']))
  assert.equal(data.previous.prompt, '电脑屏幕')
  assert.equal(data.current.prompt, '人物闭眼')
  assert.equal(data.next, null)
  assert.equal(data.video_config_id, undefined)
})

test('推荐仅接受可用模式、非空理由，兼容 Markdown JSON', () => {
  const result = { mode: 'auto', reason: '保持场景连贯' }
  assert.deepEqual(parseRecommendation('```json\n' + JSON.stringify(result) + '\n```', ['auto']), result)
  assert.throws(() => parseRecommendation(JSON.stringify(result), ['pi4']))
  assert.throws(() => parseRecommendation('{"mode":"auto","reason":" "}', ['auto']))
})
