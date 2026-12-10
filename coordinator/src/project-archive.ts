import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Project, SourceEvent } from './model'

export const sourceTextRef = (value: string | readonly unknown[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export class ProjectArchive {
  constructor(private directory: string) {}

  private sourcePath(p: Project, event: SourceEvent) {
    const key = sourceTextRef([p.ref.id, event.id, event.textRef])
    return path.join(this.directory, 'current-source-' + key + '.json')
  }

  async saveSources(p: Project, sources: { event: SourceEvent; text: string }[]) {
    if (!sources.length) return
    await mkdir(this.directory, { recursive: true })
    for (const { event, text } of sources) {
      const dest = this.sourcePath(p, event), temp = `${dest}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(text), { flag: 'wx', mode: 0o600, flush: true })
        await rename(temp, dest)
      } finally { await rm(temp, { force: true }) }
    }
  }

  async readSource(p: Project, event: SourceEvent): Promise<SourceEvent> {
    if (!event.textRef) return event
    try {
      const text: unknown = JSON.parse(await readFile(this.sourcePath(p, event), 'utf8'))
      if (typeof text !== 'string' || sourceTextRef(text) !== event.textRef) throw Error('正文校验失败')
      const { textRef, ...record } = event
      return { ...record, text }
    } catch { throw Error('来源正文已更新或文件无法核对。请重新读取项目，必要时恢复备份。') }
  }

  async retireSource(p: Project, event: SourceEvent) {
    if (event.textRef) await rm(this.sourcePath(p, event), { force: true })
  }
}
