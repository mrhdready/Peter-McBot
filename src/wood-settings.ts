import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { WorldError } from './world.js'

export type WoodTypes = { bamboo: boolean; birch: boolean }

const KEYS = ['bamboo', 'birch'] as const

function validate (input: unknown): asserts input is WoodTypes {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).length !== KEYS.length || !KEYS.every(key => typeof (input as Record<string, unknown>)[key] === 'boolean')) {
    throw new WorldError('Provide boolean bamboo and birch settings')
  }
}

export class WoodSettings {
  woods: WoodTypes = { bamboo: true, birch: false }

  constructor (private file?: string) {
    if (!file) return
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
      // Files from before the birch switch hold only bamboo; birch stays off for them.
      const migrated = saved && typeof saved === 'object' && !Array.isArray(saved) && !('birch' in saved) ? { ...saved, birch: false } : saved
      validate(migrated)
      this.woods = { bamboo: migrated.bamboo, birch: migrated.birch }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  update (input: unknown) {
    validate(input)
    const woods = { bamboo: input.bamboo, birch: input.birch }
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true })
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      writeFileSync(temporary, JSON.stringify(woods), 'utf8')
      renameSync(temporary, this.file)
    }
    this.woods = woods
  }
}
