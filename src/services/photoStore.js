// Customer photos sent in chat (e.g. a prescription, a product, a skin
// concern): kept private on this server's disk, never on a public URL. Only
// the chat's own customer (who knows the session id) and agents can read one.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const MAX_PHOTO_BYTES = 6 * 1024 * 1024
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }

export const photoDir = () => process.env.CHAT_UPLOAD_DIR || path.join(process.cwd(), 'uploads', 'chat')

/** The image type from the file's own bytes (never the client's word), or null. */
export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return null
}

/** Base64 (optionally a data: URL) → Buffer, or null when it isn't valid. */
export function decodeBase64Image(data) {
  if (typeof data !== 'string') return null
  const b64 = data.replace(/^data:image\/[a-z]+;base64,/i, '')
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return null
  const buf = Buffer.from(b64, 'base64')
  return buf.length ? buf : null
}

/** Saves a photo; resolves { id, ext, mime, size } or throws a 400-style error. */
export async function savePhoto(buf, dir = photoDir()) {
  if (!buf || buf.length > MAX_PHOTO_BYTES) throw Object.assign(new Error('Photos must be 6 MB or smaller.'), { statusCode: 400 })
  const ext = sniffImage(buf)
  if (!ext) throw Object.assign(new Error('Send a JPEG, PNG or WebP photo.'), { statusCode: 400 })
  await mkdir(dir, { recursive: true })
  const id = randomUUID()
  await writeFile(path.join(dir, `${id}.${ext}`), buf, { mode: 0o600 })
  return { id, ext, mime: TYPES[ext], size: buf.length }
}

/** The photo's bytes and type, or null (bad id or missing file). */
export async function readPhoto(id, ext, dir = photoDir()) {
  if (!ID_RE.test(String(id)) || !TYPES[ext]) return null
  const file = path.join(dir, `${id}.${ext}`)
  try {
    await stat(file)
    return { body: await readFile(file), mime: TYPES[ext] }
  } catch {
    return null
  }
}
