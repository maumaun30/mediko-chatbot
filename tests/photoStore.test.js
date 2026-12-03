import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { decodeBase64Image, readPhoto, savePhoto, sniffImage, MAX_PHOTO_BYTES } from '../src/services/photoStore.js'

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 1)])

test('sniffImage trusts the bytes, not names', () => {
  assert.equal(sniffImage(JPEG), 'jpg')
  assert.equal(sniffImage(PNG), 'png')
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null)
  assert.equal(sniffImage(Buffer.from('GIF89a........')), null)
})

test('decodeBase64Image accepts plain or data: base64 and rejects junk', () => {
  assert.deepEqual(decodeBase64Image(JPEG.toString('base64')), JPEG)
  assert.deepEqual(decodeBase64Image(`data:image/jpeg;base64,${JPEG.toString('base64')}`), JPEG)
  assert.equal(decodeBase64Image('not base64 <script>'), null)
  assert.equal(decodeBase64Image(42), null)
})

test('savePhoto stores a private copy that readPhoto returns; refuses non-images and big files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'photos-'))
  try {
    const saved = await savePhoto(JPEG, dir)
    assert.equal(saved.ext, 'jpg')
    const back = await readPhoto(saved.id, saved.ext, dir)
    assert.deepEqual(back.body, JPEG)
    assert.equal(back.mime, 'image/jpeg')
    assert.equal(await readPhoto('../etc/passwd', 'jpg', dir), null)
    await assert.rejects(savePhoto(Buffer.from('hello world, not an image'), dir), /JPEG, PNG or WebP/)
    await assert.rejects(savePhoto(Buffer.alloc(MAX_PHOTO_BYTES + 1), dir), /6 MB/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
