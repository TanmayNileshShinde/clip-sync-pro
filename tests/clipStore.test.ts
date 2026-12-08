import { describe, it, expect, vi } from 'vitest'
import { generateRandomCode, isValidClipCode, normalizeClipCode, retrieveClip } from '../src/services/clipStore'

describe('Clip Utilities & Store', () => {
  it('generates a 6-digit numeric pairing code', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateRandomCode()
      expect(code).toMatch(/^\d{6}$/)
      const num = Number(code)
      expect(num).toBeGreaterThanOrEqual(100000)
      expect(num).toBeLessThan(1000000)
    }
  })

  it('generates well-distributed distinct codes', () => {
    const codes = new Set<string>()
    for (let i = 0; i < 100; i++) {
      codes.add(generateRandomCode())
    }
    // In 100 random 6-digit codes, duplicates should be virtually zero
    expect(codes.size).toBeGreaterThanOrEqual(95)
  })

  it('validates strict 6-digit custom numeric codes', () => {
    expect(normalizeClipCode('  123456 ')).toBe('123456')
    expect(isValidClipCode('123456')).toBe(true)
    expect(isValidClipCode('000777')).toBe(true)
    expect(isValidClipCode('1234')).toBe(false)
    expect(isValidClipCode('notes')).toBe(false)
    expect(isValidClipCode('1234567')).toBe(false)
  })

  it('retrieves latest cloud version first when same 6-digit code is reused', async () => {
    const latestClip = {
      code: '123456',
      type: 'text',
      content: 'Updated clip content',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, clip: latestClip }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    try {
      const result = await retrieveClip('123456')
      expect(result.content).toBe('Updated clip content')
      expect(fetchSpy).toHaveBeenCalledWith('/api/clip/123456')
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
