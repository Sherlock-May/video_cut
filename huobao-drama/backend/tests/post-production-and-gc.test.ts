import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-postprod-'))
process.env.SQLITE_PATH = path.join(root, 'huobao.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'

const { db, schema } = await import('../src/db/index.ts')
const {
  extractDialogueFromDescription,
  buildEpisodeSubtitleCues,
  formatSrt,
  formatAss,
} = await import('../src/services/subtitle.ts')
const { buildAudioSeamChain, collapseSharedVideoClips, needsNormalizedFilterGraph, resolveChainedSubtitleDurations, resolveTargetCanvas } = await import('../src/services/ffmpeg-merge.ts')
const { createZipArchiveBuffer, exportEpisodeJianyingDraft } = await import('../src/services/jianying-export.ts')
const {
  captureScriptSnapshot,
  captureStoryboardsSnapshot,
  listEpisodeSnapshots,
  restoreEpisodeSnapshot,
} = await import('../src/services/snapshots.ts')
const { scanOrphanedMedia, runStorageGarbageCollection } = await import('../src/services/storage-gc.ts')

test('subtitle service extracts dialogues/narration and formats valid SRT & ASS', () => {
  const desc = '【镜头1】特写，林小雨（含泪）说：「我绝不会放弃！」【镜头2】远景，旁白：夜色吞没了整座城市。'
  const lines = extractDialogueFromDescription(desc)
  assert.equal(lines.length, 2)
  assert.equal(lines[0].speaker, '林小雨')
  assert.equal(lines[0].text, '我绝不会放弃！')
  assert.equal(lines[1].text, '夜色吞没了整座城市。')

  const cues = buildEpisodeSubtitleCues([
    { storyboardNumber: 1, description: desc, durationSec: 8 },
    { storyboardNumber: 2, description: '【镜头1】纯空镜无台词', durationSec: 4 },
    { storyboardNumber: 3, description: '陈默冷声道：“太晚了。”', durationSec: 6 },
  ])
  assert.equal(cues.length, 3)
  assert.ok(cues[0].startSec >= 0 && cues[1].endSec <= 8)
  assert.ok(cues[2].startSec >= 12 && cues[2].endSec <= 18)

  const srt = formatSrt(cues)
  assert.match(srt, /00:00:/)
  assert.match(srt, /我绝不会放弃！/)
  assert.match(srt, /太晚了。/)

  const ass = formatAss(cues, { width: 1080, height: 1920, title: 'EP01' })
  assert.match(ass, /PlayResX: 1080/)
  assert.match(ass, /PlayResY: 1920/)
  assert.match(ass, /Dialogue: 0,/)
})

test('FFmpeg normalization detector triggers on missing audio or heterogeneous dimensions', () => {
  const uniform = [
    { filePath: 'a.mp4', width: 1280, height: 720, pixFmt: 'yuv420p', hasAudio: true, durationSec: 5 },
    { filePath: 'b.mp4', width: 1280, height: 720, pixFmt: 'yuv420p', hasAudio: true, durationSec: 6 },
  ]
  assert.equal(needsNormalizedFilterGraph(uniform, false), false)
  assert.equal(needsNormalizedFilterGraph(uniform, true), true)

  const missingAudio = [
    uniform[0],
    { ...uniform[1], hasAudio: false },
  ]
  assert.equal(needsNormalizedFilterGraph(missingAudio, false), true)

  const mixedRes = [
    uniform[0],
    { ...uniform[1], width: 1920, height: 1080 },
  ]
  assert.equal(needsNormalizedFilterGraph(mixedRes, false), true)

  assert.deepEqual(resolveTargetCanvas('9:16', '1080p'), { width: 1080, height: 1920 })
  assert.deepEqual(resolveTargetCanvas('16:9', '720p'), { width: 1280, height: 720 })

  // 切点音频柔化：首段只淡出尾、中段首尾柔化、尾段只淡入头；单段或 fadeMs=0 不加淡化
  const firstSeam = buildAudioSeamChain(1, 0, 3, 6.0, 25)
  assert.ok(!firstSeam.includes('afade=t=in') && firstSeam.includes('afade=t=out:st=5.975:d=0.025'))
  const midSeam = buildAudioSeamChain(2, 1, 3, 8.0, 25)
  assert.ok(midSeam.includes('afade=t=in:st=0:d=0.025,afade=t=out:st=7.975:d=0.025'))
  const lastSeam = buildAudioSeamChain(3, 2, 3, 5.0, 25)
  assert.ok(lastSeam.includes('afade=t=in:st=0:d=0.025') && !lastSeam.includes('afade=t=out'))
  assert.ok(!buildAudioSeamChain(0, 0, 1, 6.0, 25).includes('afade'))
  assert.ok(!buildAudioSeamChain(1, 0, 3, 6.0, 0).includes('afade'))

  // 同场潜空间连续解码链：相邻共享同一 videoUrl 的镜头拼接时去重不重复播放，字幕按计划时长比例分摊真实链总时长
  const clips = [
    { sb: { storyboardNumber: 1, duration: 8 }, url: 'static/videos/s1.mp4' },
    { sb: { storyboardNumber: 2, duration: 10 }, url: 'static/videos/chain-2-3.mp4' },
    { sb: { storyboardNumber: 3, duration: 10 }, url: 'static/videos/chain-2-3.mp4' },
    { sb: { storyboardNumber: 4, duration: 7 }, url: 'static/videos/s4.mp4' },
  ]
  const deduped = collapseSharedVideoClips(clips)
  assert.deepEqual(deduped.map(c => c.url), ['static/videos/s1.mp4', 'static/videos/chain-2-3.mp4', 'static/videos/s4.mp4'])

  const subDurs = resolveChainedSubtitleDurations([
    { url: 'static/videos/s1.mp4', plannedDuration: 8, actualFileDuration: 8.7 },
    { url: 'static/videos/chain-2-3.mp4', plannedDuration: 10, actualFileDuration: 19.3 },
    { url: 'static/videos/chain-2-3.mp4', plannedDuration: 9, actualFileDuration: 19.3 },
    { url: 'static/videos/s4.mp4', plannedDuration: 7, actualFileDuration: 7.3 },
  ])
  assert.equal(subDurs[0], 8.7)
  assert.ok(Math.abs(subDurs[1] + subDurs[2] - 19.3) < 0.001)
  assert.ok(subDurs[1] > subDurs[2])
  assert.equal(subDurs[3], 7.3)
})

test('snapshots capture, deduplicate, and atomically restore script & storyboards', async () => {
  const ts = new Date().toISOString()
  const drama = db.insert(schema.dramas).values({
    title: '快照测试剧',
    aspectRatio: '9:16',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const ep = db.insert(schema.episodes).values({
    dramaId: drama.id,
    episodeNumber: 1,
    title: '第1集',
    scriptContent: '## S01 | 内景 · 办公室 | 夜\n林小雨：初版剧本台词',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const snap1 = await captureScriptSnapshot(ep.id, '初版备份')
  const snapDup = await captureScriptSnapshot(ep.id, '重复备份')
  assert.ok(snap1)
  assert.equal(snap1, snapDup, 'identical script content should reuse latest snapshot')

  db.update(schema.episodes)
    .set({ scriptContent: '## S01 | 外景 · 街道 | 日\n被覆盖的新剧本' })
    .where(eq(schema.episodes.id, ep.id))
    .run()

  await restoreEpisodeSnapshot(ep.id, snap1!)
  const restoredEp = db.select().from(schema.episodes).where(eq(schema.episodes.id, ep.id)).get()!
  assert.match(restoredEp.scriptContent || '', /初版剧本台词/)

  // Storyboard snapshot & restore with character bindings
  const char = db.insert(schema.characters).values({
    dramaId: drama.id,
    name: '林小雨',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const sb = db.insert(schema.storyboards).values({
    episodeId: ep.id,
    storyboardNumber: 1,
    description: '林小雨说：「保留这句精修台词」',
    videoPrompt: '@林小雨 推门而入',
    videoUrl: 'static/videos/shot1.mp4',
    duration: 8,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  db.insert(schema.storyboardCharacters).values({ storyboardId: sb.id, characterId: char.id }).run()

  const sbSnapId = await captureStoryboardsSnapshot(ep.id, '重拆前备份')
  assert.ok(sbSnapId)

  // Wipe storyboards to simulate bad re-breakdown
  db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, sb.id)).run()
  db.delete(schema.storyboards).where(eq(schema.storyboards.episodeId, ep.id)).run()
  assert.equal(db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, ep.id)).all().length, 0)

  await restoreEpisodeSnapshot(ep.id, sbSnapId!)
  const restoredSbs = db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, ep.id)).all()
  assert.equal(restoredSbs.length, 1)
  assert.equal(restoredSbs[0].videoUrl, 'static/videos/shot1.mp4')
  const restoredLinks = db.select().from(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, restoredSbs[0].id)).all()
  assert.equal(restoredLinks.length, 1)
  assert.equal(restoredLinks[0].characterId, char.id)

  const list = await listEpisodeSnapshots(ep.id)
  assert.ok(list.length >= 2)
})

test('JianyingPro draft exporter packages valid ZIP with video & subtitle tracks, and Storage GC cleans only aged orphans', async () => {
  const videosDir = path.join(root, 'static', 'videos')
  const imagesDir = path.join(root, 'static', 'images')
  await fs.mkdir(videosDir, { recursive: true })
  await fs.mkdir(imagesDir, { recursive: true })

  // Referenced shot video for episode 1 created in previous test
  const activeVideoFile = path.join(videosDir, 'shot1.mp4')
  await fs.writeFile(activeVideoFile, Buffer.from('fake-mp4-video-payload'))

  // Export Jianying draft ZIP
  const [ep] = db.select().from(schema.episodes).all()
  const { filename, zipBuffer } = await exportEpisodeJianyingDraft(ep.id)
  assert.match(filename, /_jianying_draft\.zip$/)
  // Verify PK\x03\x04 ZIP header & embedded JSON filenames
  assert.equal(zipBuffer.readUInt32LE(0), 0x04034b50)
  const zipAscii = zipBuffer.toString('utf8')
  assert.match(zipAscii, /draft_content\.json/)
  assert.match(zipAscii, /draft_meta_info\.json/)
  assert.match(zipAscii, /Resources\/shot_001\.mp4/)
  assert.match(zipAscii, /subtitles\.srt/)

  // Create aged orphan image (> 48h old) vs fresh orphan image (< 1min old)
  const agedOrphan = path.join(imagesDir, 'abandoned-old.png')
  const freshFile = path.join(imagesDir, 'uploading-now.png')
  await fs.writeFile(agedOrphan, Buffer.alloc(1024, 1))
  await fs.writeFile(freshFile, Buffer.alloc(512, 2))
  const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000)
  await fs.utimes(agedOrphan, twoDaysAgo, twoDaysAgo)
  await fs.utimes(activeVideoFile, twoDaysAgo, twoDaysAgo)

  const scan = await scanOrphanedMedia()
  assert.equal(scan.totalFiles, 1, 'only aged unreferenced file should be flagged; active shot1.mp4 and fresh file must be spared')
  assert.equal(scan.items[0].relativePath, 'static/images/abandoned-old.png')

  const gcRes = await runStorageGarbageCollection()
  assert.equal(gcRes.deletedFiles, 1)
  assert.equal(gcRes.freedBytes, 1024)

  // Verify active & fresh files remain untouched
  await assert.doesNotReject(() => fs.stat(activeVideoFile))
  await assert.doesNotReject(() => fs.stat(freshFile))
  await assert.rejects(() => fs.stat(agedOrphan))
})

test('createZipArchiveBuffer produces valid EOCD footer', () => {
  const zip = createZipArchiveBuffer([{ name: 'hello.txt', data: Buffer.from('world') }])
  assert.equal(zip.readUInt32LE(0), 0x04034b50)
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50)
})

test('collapseSharedVideoClips 与 resolveChainedSubtitleDurations 正确去重共享连拍链并分摊字幕时长', async () => {
  const { collapseSharedVideoClips, resolveChainedSubtitleDurations } = await import('../src/services/ffmpeg-merge.ts')
  const collapsed = collapseSharedVideoClips([
    { id: 1, url: 'static/videos/s1.mp4' },
    { id: 2, url: 'static/videos/chain-2-4.mp4' },
    { id: 3, url: 'static/videos/chain-2-4.mp4' },
    { id: 4, url: 'static/videos/chain-2-4.mp4' },
    { id: 5, url: 'static/videos/s5.mp4' },
  ])
  assert.deepEqual(collapsed.map(c => c.id), [1, 2, 5])

  const durs = resolveChainedSubtitleDurations([
    { url: 'static/videos/s1.mp4', plannedDuration: 7, actualFileDuration: 7.2 },
    { url: 'static/videos/chain-2-3.mp4', plannedDuration: 10, actualFileDuration: 19.0 },
    { url: 'static/videos/chain-2-3.mp4', plannedDuration: 9, actualFileDuration: 19.0 },
    { url: 'static/videos/s4.mp4', plannedDuration: 8, actualFileDuration: 8.1 },
  ])
  assert.ok(Math.abs(durs[0] - 7.2) < 1e-6)
  assert.ok(Math.abs(durs[1] - 10.0) < 1e-6)
  assert.ok(Math.abs(durs[2] - 9.0) < 1e-6)
  assert.ok(Math.abs(durs[3] - 8.1) < 1e-6)
})

test('H3 同规格片段保留视频流和 24fps', { skip: !process.env.H3_TEST_VIDEO_DIR }, async () => {
  const { mergeEpisodeVideos, probeClipStream } = await import('../src/services/ffmpeg-merge.ts')
  const ts = new Date().toISOString()
  const drama = db.insert(schema.dramas).values({ title: 'H3', createdAt: ts, updatedAt: ts }).returning().get()
  const ep = db.insert(schema.episodes).values({ dramaId: drama.id, episodeNumber: 1, title: 'H3', createdAt: ts, updatedAt: ts }).returning().get()
  let bytes = 0
  for (const id of [26, 31]) {
    const videoUrl = path.resolve(process.env.H3_TEST_VIDEO_DIR!, 'task-' + id + '.mp4')
    bytes += (await fs.stat(videoUrl)).size
    db.insert(schema.storyboards).values({ episodeId: ep.id, storyboardNumber: id, videoUrl, createdAt: ts, updatedAt: ts }).run()
  }
  const id = await mergeEpisodeVideos(ep.id, drama.id)
  for (let i = 0; i < 200; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    const row = db.select().from(schema.videoMerges).where(eq(schema.videoMerges.id, id)).get()!
    if (row.status === 'processing') continue
    assert.equal(row.status, 'completed', row.errorMsg || '')
    const file = path.join(root, row.mergedUrl!)
    const result = await probeClipStream(file)
    assert.equal(result.fps, '24/1')
    assert.ok(result.hasAudio && Math.abs(result.durationSec - 24.5) < 0.1)
    assert.ok(Math.abs((await fs.stat(file)).size / bytes - 1) < 0.01)
    return
  }
  assert.fail('拼接超时')
})

test.after(async () => {
  db.$client.close()
  await fs.rm(root, { recursive: true, force: true })
})
