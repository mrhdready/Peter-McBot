import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const SERVER_KEY_PATH = './data/server-key.sha256'
export type ServerKeyChallenge = { id: string; server: string; oldPin: string | null; newPin: string }
export type ServerKeyError = Error & { code: 'SERVER_KEY_APPROVAL_REQUIRED'; oldPin: string | null; newPin: string }

export function isServerKeyError (error: unknown): error is ServerKeyError {
  const value = error as Partial<ServerKeyError> | null
  return value?.code === 'SERVER_KEY_APPROVAL_REQUIRED' && (value.oldPin === null || typeof value.oldPin === 'string') &&
    typeof value.newPin === 'string' && /^[a-f0-9]{64}$/.test(value.newPin)
}

export function readServerKey (path: string): string | null {
  try { return readFileSync(path, 'utf8').trim() }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

/** Replace only the pin shown in the dialog; a failed write leaves the previous file intact. */
export function saveServerKey (path: string, challenge: ServerKeyChallenge) {
  if (readServerKey(path) !== challenge.oldPin) throw new Error('Gespeicherter Pin wurde inzwischen geändert. Bitte abbrechen und erneut verbinden.')
  mkdirSync(dirname(path), { recursive: true })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, challenge.newPin + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
