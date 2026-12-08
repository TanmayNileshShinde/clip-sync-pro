import type { VercelRequest, VercelResponse } from '@vercel/node'
import fs from 'node:fs'
import path from 'node:path'

const CODE_REGEX = /^[a-zA-Z0-9_-]{3,24}$/
const TMP_STORE_DIR = '/tmp/clipsync-store'

function isValidCode(code: string): boolean {
  return CODE_REGEX.test(code)
}

function normalizeCode(code: string): string {
  return code.trim().toLowerCase()
}

function saveToTmp(code: string, clip: ClipPayload) {
  try {
    fs.mkdirSync(TMP_STORE_DIR, { recursive: true })
    fs.writeFileSync(path.join(TMP_STORE_DIR, `${code}.json`), JSON.stringify(clip), 'utf-8')
  } catch {
    // ignore tmp write errors
  }
}

function getFromTmp(code: string): ClipPayload | null {
  try {
    const file = path.join(TMP_STORE_DIR, `${code}.json`)
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as ClipPayload
  } catch {
    return null
  }
}

function deleteFromTmp(code: string) {
  try {
    const file = path.join(TMP_STORE_DIR, `${code}.json`)
    if (fs.existsSync(file)) fs.unlinkSync(file)
  } catch {
    // ignore
  }
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4.5mb',
    },
  },
}

interface ClipPayload {
  code: string
  type: 'text' | 'code' | 'image' | 'file' | 'mixed'
  content: string
  attachment?: {
    content: string
    name: string
    size: number
    mimeType: string
  }
  attachments?: Array<{
    id?: string
    content: string
    name: string
    size: number
    mimeType: string
  }>
  name?: string
  size?: number
  mimeType?: string
  isEncrypted?: boolean
  burnAfterRead?: boolean
  expiresAt: number
  createdAt: number
}

// In-memory fallback cache across warm serverless instances
const globalStore = globalThis as unknown as {
  __clips_cache__?: Map<string, ClipPayload>
}
if (!globalStore.__clips_cache__) {
  globalStore.__clips_cache__ = new Map<string, ClipPayload>()
}
const memoryClips = globalStore.__clips_cache__

// Periodic cleanup helper to prevent memory bloat on warm serverless instances
function pruneMemoryClips() {
  const now = Date.now()
  for (const [code, clip] of memoryClips.entries()) {
    if (clip.expiresAt > 0 && clip.expiresAt < now) {
      memoryClips.delete(code)
    }
  }
  // fifo eviction
  if (memoryClips.size > 1000) {
    const keysToEvict = Array.from(memoryClips.keys()).slice(0, memoryClips.size - 800)
    for (const k of keysToEvict) {
      memoryClips.delete(k)
    }
  }
}

// Upstash / Vercel KV REST helpers (active if user links Vercel KV / Upstash Redis)
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN

async function saveToRedis(key: string, value: ClipPayload, ttlSeconds: number) {
  if (!redisUrl || !redisToken) return
  try {
    const serialized = JSON.stringify(value)
    // redis rest
    const res = await fetch(`${redisUrl}/set/${encodeURIComponent(key)}?ex=${ttlSeconds}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(serialized),
    })
    if (!res.ok) {
      console.error('Redis save non-ok status:', res.status, await res.text())
    }
  } catch (err) {
    console.error('Redis save error:', err)
  }
}

async function getFromRedis(key: string): Promise<ClipPayload | null> {
  if (!redisUrl || !redisToken) return null
  try {
    const res = await fetch(`${redisUrl}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${redisToken}` },
    })
    if (!res.ok) return null
    const data = (await res.json()) as { result?: string | null }
    if (!data.result) return null
    try {
      return JSON.parse(data.result) as ClipPayload
    } catch {
      return data.result as unknown as ClipPayload
    }
  } catch (err) {
    console.error('Redis get error:', err)
    return null
  }
}

async function deleteFromRedis(key: string) {
  if (!redisUrl || !redisToken) return
  try {
    await fetch(`${redisUrl}/del/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${redisToken}` },
    })
  } catch {
    // ignore error
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // cors headers
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')

  if (req.method === 'OPTIONS') {
    return res.status(204).end()
  }

  // maintenance run
  pruneMemoryClips()

  // create clip
  if (req.method === 'POST') {
    try {
      const data = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as Partial<ClipPayload>
      let code = data.code ? normalizeCode(data.code) : ''

      // validate custom or random code
      if (code && !isValidCode(code)) {
        return res.status(400).json({
          success: false,
          error: 'Code must be 3–24 characters using letters, numbers, - or _',
        })
      }

      if (!code) {
        do {
          code = Math.floor(100000 + Math.random() * 900000).toString()
        } while (memoryClips.has(code))
      }

      // ttl bounds
      const maxExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000
      const minExpiry = Date.now() + 60 * 1000
      const requestedExpiry = Number(data.expiresAt) || (Date.now() + 24 * 60 * 60 * 1000)
      const expiresAt = Math.min(Math.max(minExpiry, requestedExpiry), maxExpiry)

      const attachments = data.attachments || (data.attachment ? [data.attachment] : undefined)
      const clip: ClipPayload = {
        code,
        type: data.type || 'text',
        content: data.content || '',
        attachment: data.attachment || (attachments && attachments[0]),
        attachments,
        name: data.name || (attachments && attachments[0]?.name),
        size: data.size || (attachments ? attachments.reduce((acc, c) => acc + (c.size || 0), 0) : undefined),
        mimeType: data.mimeType || (attachments && attachments[0]?.mimeType),
        isEncrypted: !!data.isEncrypted,
        burnAfterRead: !!data.burnAfterRead,
        expiresAt,
        createdAt: Date.now(),
      }

      // memory + tmp + redis save
      memoryClips.set(code, clip)
      saveToTmp(code, clip)

      // redis save
      const ttlSec = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000))
      await saveToRedis(`clip:${code}`, clip, ttlSec)

      return res.status(200).json({
        success: true,
        code,
        clip,
        storageMode: redisUrl && redisToken ? 'redis' : 'memory',
      })
    } catch (err: unknown) {
      return res.status(400).json({ success: false, error: (err as Error)?.message || 'Invalid payload' })
    }
  }

  // extract code
  let codeParam = (req.query.code as string) ? normalizeCode(req.query.code as string) : ''
  if (!codeParam && req.url) {
    const pathPart = normalizeCode(req.url.split('?')[0].replace('/api/clip/', '').replace('/api/clip', ''))
    if (isValidCode(pathPart)) {
      codeParam = pathPart
    }
  }

  // get clip
  if (req.method === 'GET') {
    if (!codeParam || !isValidCode(codeParam)) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid code (3–24 letters, numbers, - or _)',
      })
    }

    // memory -> tmp -> redis fetch
    let clip = memoryClips.get(codeParam) || getFromTmp(codeParam) || null

    // redis fetch
    if (!clip) {
      clip = await getFromRedis(`clip:${codeParam}`)
      if (clip) {
        memoryClips.set(codeParam, clip)
        saveToTmp(codeParam, clip)
      }
    }

    if (!clip) {
      return res.status(404).json({ success: false, error: 'Clip not found or expired' })
    }

    if (clip.expiresAt > 0 && clip.expiresAt < Date.now()) {
      memoryClips.delete(codeParam)
      deleteFromTmp(codeParam)
      await deleteFromRedis(`clip:${codeParam}`)
      return res.status(404).json({ success: false, error: 'Clip has expired' })
    }

    // burn clip
    if (clip.burnAfterRead) {
      memoryClips.delete(codeParam)
      deleteFromTmp(codeParam)
      await deleteFromRedis(`clip:${codeParam}`)
    }

    return res.status(200).json({ success: true, clip })
  }

  // remove clip
  if (req.method === 'DELETE') {
    if (codeParam && isValidCode(codeParam)) {
      memoryClips.delete(codeParam)
      deleteFromTmp(codeParam)
      await deleteFromRedis(`clip:${codeParam}`)
    }
    return res.status(200).json({ success: true })
  }

  return res.status(405).json({ error: 'Method not allowed' })
}
