import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { WorldError } from './world.js'

export type WoodTypes = { bamboo: boolean }

function validate (input: unknown): asserts input is WoodTypes {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).length !== 1 || typeof (input as WoodTypes).bamboo !== 'boolean') {
    throw new WorldError('Provide a boolean bamboo setting')
  }
}

export class WoodSettings {
  woods: WoodTypes = { bamboo: true }

  constructor (private file?: string) {
    if (!file) return
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
      validate(saved)
      this.woods = { ...saved }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  update (input: unknown) {
    validate(input)
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true })
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      writeFileSync(temporary, JSON.stringify(input), 'utf8')
      renameSync(temporary, this.file)
    }
    this.woods = { ...input }
  }
}
