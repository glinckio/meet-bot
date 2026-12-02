import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config.js'

describe('loadConfig', () => {
  it('applies defaults on empty env', () => {
    const c = loadConfig({})
    expect(c.PORT).toBe(8080)
    expect(c.BOT_NAME).toBe('Jarvis')
    expect(c.BOT_NAME_ALIASES).toEqual([])
    expect(c.MONTHLY_BUDGET_USD).toBe(15)
    expect(c.ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('treats empty strings as unset', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: '', PORT: '', PUBLIC_BASE_URL: '' })
    expect(c.ANTHROPIC_API_KEY).toBeUndefined()
    expect(c.PORT).toBe(8080)
    expect(c.PUBLIC_BASE_URL).toBeUndefined()
  })

  it('parses numbers and csv aliases', () => {
    const c = loadConfig({ PORT: '3000', BOT_NAME_ALIASES: 'jarves, jarvi ,jar vis,' })
    expect(c.PORT).toBe(3000)
    expect(c.BOT_NAME_ALIASES).toEqual(['jarves', 'jarvi', 'jar vis'])
  })

  it('rejects invalid values', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(ConfigError)
    expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow(ConfigError)
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'not a url' })).toThrow(ConfigError)
  })
})
