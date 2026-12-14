import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { IncomingMessage } from 'node:http'
import { WorldError } from './world.js'

const derive = promisify(scrypt)
type Pin = { salt: string; hash: string }

/** Global PIN configuration; page tokens and failed attempts never leave this process. */
export class WebLock {
  private pin: Pin | null = null
  private sessions = new Set<string>()
  private attempts = new Map<string, { failures: number; until: number }>()
  private changing = false
  error: string | null = null

  constructor (private file?: string, private now = Date.now) {
    if (!file) return
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'))
      if (value !== null && (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'hash,salt' ||
        typeof value.salt !== 'string' || !/^[a-f0-9]{32}$/.test(value.salt) || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash))) throw new Error('Invalid PIN configuration')
      this.pin = value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.error = 'Sperrdatei unlesbar. Auf dem Server reparieren oder zurücksetzen.'
    }
  }

  get enabled () { return this.pin !== null || this.error !== null }
  authorized (request: IncomingMessage) {
    if (!this.enabled) return true
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7) : new URL(request.url || '/', 'http://localhost').searchParams.get('access')
    return typeof token === 'string' && this.sessions.has(token)
  }
  private validPin (pin: unknown): asserts pin is string {
    if (typeof pin !== 'string' || !/^[0-9]{6}$/.test(pin)) throw new WorldError('PIN muss genau sechs Ziffern enthalten.', 400)
  }
  private save (value: Pin | null) {
    if (this.file) {
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        mkdirSync(path.dirname(this.file), { recursive: true })
        writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 })
        renameSync(temporary, this.file)
      } catch {
        try { rmSync(temporary, { force: true }) } catch { /* preserve the original error */ }
        throw new WorldError('Sperre konnte nicht gespeichert werden. Bisheriger Zustand bleibt erhalten.', 500)
      }
    }
    this.pin = value
    this.sessions.clear()
    this.attempts.clear()
  }
  async enable (pin: unknown, confirmation: unknown) {
    this.validPin(pin)
    if (pin !== confirmation) throw new WorldError('PIN-Eingaben stimmen nicht überein.', 400)
    if (this.enabled || this.changing) throw new WorldError('Sperre ist bereits aktiv oder wird geändert.', 409)
    this.changing = true
    try {
      const salt = randomBytes(16).toString('hex')
      const hash = (await derive(pin, salt, 32) as Buffer).toString('hex')
      this.save({ salt, hash })
    } finally { this.changing = false }
  }
  private async verify (pin: unknown, ip: string) {
    const now = this.now()
    let attempt = this.attempts.get(ip)
    if (attempt && attempt.until > now) throw new WorldError('Zu viele Fehlversuche. Bitte 30 Sekunden warten.', 429)
    if (attempt && attempt.until && attempt.until <= now) { this.attempts.delete(ip); attempt = undefined }
    if (!attempt) {
      for (const [key, entry] of this.attempts) if (entry.until <= now && entry.until !== 0) this.attempts.delete(key)
      if (this.attempts.size >= 4096) throw new WorldError('Zu viele PIN-Anfragen. Bitte später versuchen.', 429)
      attempt = { failures: 0, until: 0 }
      this.attempts.set(ip, attempt)
    }
    // Reserve the attempt before scrypt yields, so parallel requests cannot evade the limit.
    attempt.failures++
    if (attempt.failures >= 5) attempt.until = now + 30000
    const saved = this.pin
    if (!saved || typeof pin !== 'string' || !/^[0-9]{6}$/.test(pin)) throw new WorldError(this.error ?? 'PIN ist falsch.', 401)
    const hash = await derive(pin, saved.salt, 32) as Buffer
    if (this.pin !== saved) throw new WorldError('Sperre wurde geändert. Bitte erneut versuchen.', 409)
    if (!timingSafeEqual(hash, Buffer.from(saved.hash, 'hex'))) throw new WorldError('PIN ist falsch.', 401)
    this.attempts.delete(ip)
  }
  async unlock (pin: unknown, ip: string) {
    await this.verify(pin, ip)
    if (this.sessions.size >= 4096) throw new WorldError('Zu viele entsperrte Seiten. Server-Neustart erforderlich.', 503)
    const token = randomBytes(32).toString('hex')
    this.sessions.add(token)
    return token
  }
  async disable (pin: unknown, ip: string) {
    if (this.changing) throw new WorldError('Sperre wird bereits geändert.', 409)
    this.changing = true
    try { await this.verify(pin, ip); this.save(null) } finally { this.changing = false }
  }
}
