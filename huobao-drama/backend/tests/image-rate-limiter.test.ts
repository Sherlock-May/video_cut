import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireImageRateLimitSlot, computeNextImageSlotWaitMs, noteImageRateLimitCooldown } from '../src/services/image-rate-limiter.js'

test('computeNextImageSlotWaitMs enforces 41.5s gap and 3 per 121s window', () => {
  assert.equal(computeNextImageSlotWaitMs([], 100_000), 0)
  // Gap check
  assert.equal(computeNextImageSlotWaitMs([{ ts: 100_000, iso: '', taskId: 1 }], 120_000), 21_500)
  assert.equal(computeNextImageSlotWaitMs([{ ts: 100_000, iso: '', taskId: 1 }], 141_500), 0)
  // Window check: 3 requests in 121s window even if gap passed
  const entries = [
    { ts: 100_000, iso: '', taskId: 1 },
    { ts: 110_000, iso: '', taskId: 2 },
    { ts: 120_000, iso: '', taskId: 3 },
  ]
  assert.equal(computeNextImageSlotWaitMs(entries, 170_000), 51_000)
  assert.equal(computeNextImageSlotWaitMs(entries, 221_000), 0)
  // Cooldown check
  assert.equal(computeNextImageSlotWaitMs([], 100_000, 150_000), 50_000)
})

test('acquireImageRateLimitSlot persists entries and enforces cooldown across calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-rl-'))
  const filePath = path.join(dir, 'rate-limit.json')
  try {
    const a = await acquireImageRateLimitSlot(1, 'submit', { filePath, windowMs: 300, maxPerWindow: 2, minGapMs: 80 })
    const b = await acquireImageRateLimitSlot(2, 'submit', { filePath, windowMs: 300, maxPerWindow: 2, minGapMs: 80 })
    assert.ok(b.ts - a.ts >= 75, `expected gap >=75ms, got ${b.ts - a.ts}`)
    const c = await acquireImageRateLimitSlot(3, 'submit', { filePath, windowMs: 300, maxPerWindow: 2, minGapMs: 80 })
    assert.ok(c.ts - a.ts >= 290, `expected window wait >=290ms, got ${c.ts - a.ts}`)

    noteImageRateLimitCooldown(120, filePath)
    const before = Date.now()
    const d = await acquireImageRateLimitSlot(4, 'retry-1', { filePath, windowMs: 10, maxPerWindow: 10, minGapMs: 10 })
    assert.ok(d.ts - before >= 100, `expected cooldown wait >=100ms, got ${d.ts - before}`)

    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    assert.equal(persisted.entries.length, 4)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
