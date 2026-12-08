import { describe, it, expect } from 'vitest'
import { generateRandomCode, isValidClipCode, normalizeClipCode } from '../src/services/clipStore'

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

  it('validates and normalizes custom easy codes (3-24 chars)', () => {
    expect(normalizeClipCode('  Tanmay_1 ')).toBe('tanmay_1')
    expect(isValidClipCode('1234')).toBe(true)
    expect(isValidClipCode('notes')).toBe(true)
    expect(isValidClipCode('my-clip_99')).toBe(true)
    expect(isValidClipCode('ab')).toBe(false)
    expect(isValidClipCode('bad code!')).toBe(false)
  })
})
