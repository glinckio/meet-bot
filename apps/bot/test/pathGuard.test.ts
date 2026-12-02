import { describe, expect, it } from 'vitest'
import {
  checkToolCall,
  isDangerousPattern,
  isOutsideRoot,
  isSensitivePath,
  redactSensitive,
} from '../src/agent/pathGuard.js'

const ROOT = '/repos/demo-shop'

describe('isSensitivePath', () => {
  it.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'certs/server.pem',
    'keys/app.KEY',
    '/home/u/.ssh/id_rsa',
    'id_ed25519.pub',
    'infra/terraform.tfstate',
    'infra/terraform.tfstate.backup',
    'secrets/db.json',
    'node_modules/zod/index.js',
    '.git/config',
    'C:\\repo\\.env',
  ])('%s → sensitive', (p) => expect(isSensitivePath(p)).toBe(true))

  it.each([
    'src/checkout/checkout.ts',
    'README.md',
    'src/keyboard.ts',
    'src/environment.ts',
    'docs/secrets-management.md',
    '.github/workflows/ci.yml',
  ])('%s → ok', (p) => expect(isSensitivePath(p)).toBe(false))
})

describe('isOutsideRoot', () => {
  it('detects traversal and foreign absolute paths', () => {
    expect(isOutsideRoot('../meet-bot/.env', ROOT)).toBe(true)
    expect(isOutsideRoot('/etc/passwd', ROOT)).toBe(true)
    expect(isOutsideRoot('src/../../x', ROOT)).toBe(true)
  })
  it('accepts paths inside root, relative or absolute', () => {
    expect(isOutsideRoot('src/money.ts', ROOT)).toBe(false)
    expect(isOutsideRoot(`${ROOT}/src/money.ts`, ROOT)).toBe(false)
    expect(isOutsideRoot('.', ROOT)).toBe(false)
  })
})

describe('isDangerousPattern', () => {
  it.each([
    '**/.env*',
    '.env',
    '**/*.pem',
    'secrets/**',
    '../**/*.ts',
    '/etc/*',
    'node_modules/**',
  ])('%s → dangerous', (g) => expect(isDangerousPattern(g)).toBe(true))
  it.each(['**/*.ts', 'src/**/*.ts', '*.md', 'src/{orders,coupons}/*.ts'])('%s → ok', (g) =>
    expect(isDangerousPattern(g)).toBe(false),
  )
})

describe('checkToolCall', () => {
  it('Read: allows project files, denies secrets and escapes', () => {
    expect(checkToolCall('Read', { file_path: `${ROOT}/src/money.ts` }, ROOT).allow).toBe(true)
    expect(checkToolCall('Read', { file_path: `${ROOT}/.env` }, ROOT).allow).toBe(false)
    expect(checkToolCall('Read', { file_path: '/etc/passwd' }, ROOT).allow).toBe(false)
    expect(checkToolCall('Read', {}, ROOT).allow).toBe(false)
  })

  it('Grep: checks path and glob; no path means the whole repo (output is redacted later)', () => {
    expect(checkToolCall('Grep', { pattern: 'coupon' }, ROOT).allow).toBe(true)
    expect(checkToolCall('Grep', { pattern: 'KEY', path: '.env' }, ROOT).allow).toBe(false)
    expect(checkToolCall('Grep', { pattern: 'x', glob: '**/.env*' }, ROOT).allow).toBe(false)
    expect(checkToolCall('Grep', { pattern: 'x', path: '..' }, ROOT).allow).toBe(false)
  })

  it('Glob: checks pattern and path', () => {
    expect(checkToolCall('Glob', { pattern: 'src/**/*.ts' }, ROOT).allow).toBe(true)
    expect(checkToolCall('Glob', { pattern: '**/*.key' }, ROOT).allow).toBe(false)
    expect(checkToolCall('Glob', { pattern: '*.ts', path: '/home' }, ROOT).allow).toBe(false)
  })

  it('gives a reason the model can read', () => {
    const d = checkToolCall('Read', { file_path: '.env' }, ROOT)
    expect(d.allow === false && d.reason).toMatch(/sensível/)
  })

  it('ignores other tools (they are blocked elsewhere)', () => {
    expect(checkToolCall('mcp__rules__get_rule', { id: 'X' }, ROOT).allow).toBe(true)
  })
})

describe('redactSensitive', () => {
  it('drops grep content lines and filename entries from sensitive files', () => {
    const out = {
      mode: 'content',
      content: 'src/a.ts:3:const k = 1\n.env:1:API_KEY=abc\nsrc/b.ts:9:k()',
      filenames: ['src/a.ts', '.env', 'secrets/x.json'],
    }
    const r = redactSensitive(out)
    expect(r?.removed).toBe(3)
    expect(r?.value).toEqual({
      mode: 'content',
      content: 'src/a.ts:3:const k = 1\nsrc/b.ts:9:k()',
      filenames: ['src/a.ts'],
    })
  })

  it('returns null when nothing is sensitive', () => {
    expect(redactSensitive({ filenames: ['src/a.ts'], content: 'src/a.ts:1:x' })).toBeNull()
  })
})
