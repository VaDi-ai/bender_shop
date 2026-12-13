import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export type PriceNode = { title: string; parent: string; children?: string[]; text?: string }
export type PriceMenuData = { version: 1; revision: number; welcomeText?: string; nodes: Record<string, PriceNode> }
export type PriceMenuChange =
  | { action: 'add'; id: string; value: string }
  | { action: 'title' | 'text' | 'welcome'; id: string; value: string }
  | { action: 'append'; id: string; value: string }
  | { action: 'delete'; id: string }

/** Технический предел одного сообщения Telegram. */
export const TELEGRAM_TEXT_LIMIT = 4096
export const MAX_TITLE_LENGTH = 64
export const MAX_CHILDREN = 50
/**
 * Правило проекта: сколько символов админ отправляет за одно сообщение.
 * Решение владелицы 10.12.2026 (12:17 МСК): расширить с 3500 до 4096 —
 * реального предела одного сообщения Telegram.
 */
export const MAX_INPUT_TEXT = 4096
/**
 * Сколько текста раздела храним в сумме: длинный список добавляется частями
 * и показывается покупателю несколькими сообщениями, а не обрезается.
 */
export const MAX_SECTION_TEXT = 20000

function validate(data: PriceMenuData): void {
  if (data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0
    || !data.nodes || typeof data.nodes !== 'object' || !Object.prototype.hasOwnProperty.call(data.nodes, 'root')) throw new Error('Некорректный файл прайса')
  if (data.welcomeText !== undefined) {
    if (typeof data.welcomeText !== 'string' || !data.welcomeText.trim()) throw new Error('Приветствие должно быть непустым текстом.')
    if (data.welcomeText.length > MAX_INPUT_TEXT) throw new Error(`Приветствие: до ${MAX_INPUT_TEXT} символов.`)
  }
  const entries = Object.entries(data.nodes)
  if (entries.length > 250) throw new Error('В меню может быть не больше 250 разделов')
  for (const [id, node] of entries) {
    if (!/^[a-z0-9_]{1,32}$/.test(id) || ['__proto__', 'constructor', 'prototype', 'home'].includes(id)) {
      throw new Error(`Недопустимое имя раздела: ${id}`)
    }
    if (!node || typeof node.title !== 'string' || !node.title.trim()) throw new Error(`В разделе «${id}» нет названия.`)
    if (node.title.length > MAX_TITLE_LENGTH) throw new Error(`Название раздела «${node.title}»: до ${MAX_TITLE_LENGTH} символов.`)
    if (node.text !== undefined) {
      // Пустой текст в файле, сохранённом прежней версией, — не повод ломать всё меню.
      if (typeof node.text !== 'string') throw new Error(`Текст раздела «${node.title}» должен быть текстом.`)
      if (node.text.length > MAX_SECTION_TEXT) throw new Error(`Текст раздела «${node.title}»: до ${MAX_SECTION_TEXT} символов (длинный текст показывается несколькими сообщениями).`)
    }
    if (node.children !== undefined && (!Array.isArray(node.children) || node.children.length > MAX_CHILDREN)) {
      throw new Error(`В разделе «${node.title}»: до ${MAX_CHILDREN} подразделов.`)
    }
  }
  const seen = new Set<string>()
  function visit(id: string, parent: string): void {
    if (seen.has(id) || !Object.prototype.hasOwnProperty.call(data.nodes, id) || data.nodes[id]!.parent !== parent) throw new Error('Нарушена структура меню')
    seen.add(id)
    for (const child of data.nodes[id]!.children ?? []) visit(child, id)
  }
  visit('root', 'home')
  if (seen.size !== entries.length) throw new Error('В меню есть недоступные разделы')
}

/** One process / one persistent volume. Atomic writes; never writes to the shop DB. */
export class PriceMenuStore {
  private data: PriceMenuData
  private fileMtimeMs = -1
  constructor(private readonly file: string | undefined, defaults: Record<string, PriceNode>) {
    this.data = { version: 1, revision: 0, nodes: structuredClone(defaults) }
    if (file) {
      try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')) as PriceMenuData }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    validate(this.data)
    this.fileMtimeMs = this.currentMtime()
  }
  snapshot(): PriceMenuData {
    this.reloadIfChanged()
    return structuredClone(this.data)
  }
  change(change: PriceMenuChange, expectedRevision: number): string {
    if (!this.file) throw new Error('Хранилище прайса не настроено. Изменения не сохранены.')
    this.reloadIfChanged()
    if (this.data.revision !== expectedRevision) throw new Error('Меню уже изменилось. Откройте раздел заново и повторите.')
    const data = this.snapshot()
    if (!Object.prototype.hasOwnProperty.call(data.nodes, change.id)) throw new Error('Раздел уже удалён')
    const node = data.nodes[change.id]!
    let result = change.id
    if (change.action === 'welcome') {
      if (change.id !== 'root') throw new Error('Приветствие относится к главному меню.')
      if (change.value.trim() !== '-' && change.value.length > MAX_INPUT_TEXT) {
        throw new Error(`Приветствие: до ${MAX_INPUT_TEXT} символов.`)
      }
      data.welcomeText = change.value
    } else if (change.action === 'add') {
      if (change.value.trim().length > MAX_TITLE_LENGTH) throw new Error(`Название раздела: до ${MAX_TITLE_LENGTH} символов.`)
      const id = 'n_' + randomBytes(8).toString('hex')
      data.nodes[id] = { title: change.value.trim(), parent: change.id }
      node.children = [...(node.children ?? []), id]
      result = id
    } else if (change.action === 'delete') {
      if (change.id === 'root') throw new Error('Главное меню удалить нельзя')
      result = node.parent
      data.nodes[node.parent]!.children = (data.nodes[node.parent]!.children ?? []).filter(id => id !== change.id)
      const remove = (id: string): void => {
        for (const child of data.nodes[id]!.children ?? []) remove(child)
        delete data.nodes[id]
      }
      remove(change.id)
    } else if (change.action === 'title') {
      if (change.value.trim().length > MAX_TITLE_LENGTH) throw new Error(`Название раздела: до ${MAX_TITLE_LENGTH} символов.`)
      node.title = change.value.trim()
    } else if (change.action === 'append') {
      // Дописывание: текст раздела собирается из нескольких сообщений админа.
      const part = change.value.trim() === '-' ? '' : change.value
      if (part.length > MAX_INPUT_TEXT) throw new Error(`Текст раздела: до ${MAX_INPUT_TEXT} символов за одно сообщение.`)
      const merged = part ? (node.text ? `${node.text}\n${part}` : part) : ''
      if (merged.length > MAX_SECTION_TEXT) throw new Error(`Текст раздела «${node.title}»: до ${MAX_SECTION_TEXT} символов в разделе.`)
      node.text = merged
    } else if (change.value.trim() === '-') delete node.text
    else {
      // Одно сообщение админа — по правилу проекта; длинный список дописывается частями.
      if (change.value.length > MAX_INPUT_TEXT) {
        throw new Error(`Текст раздела «${node.title}»: до ${MAX_INPUT_TEXT} символов за одно сообщение — длинный список дописывается частями («Дописать текст прайса»).`)
      }
      node.text = change.value
    }
    data.revision++
    validate(data)
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temp = this.file + '.' + randomBytes(6).toString('hex') + '.tmp'
    try {
      // Preserve a last-good version before replacing the live file.
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak')
      const fd = fs.openSync(temp, 'wx', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd) }
      finally { fs.closeSync(fd) }
      fs.renameSync(temp, this.file)
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp) }
    this.data = data
    this.fileMtimeMs = this.currentMtime()
    return result
  }
  /** Файл на томе могли изменить вне процесса (веб-панель, другой инстанс). */
  private currentMtime(): number {
    if (!this.file) return -1
    try { return fs.statSync(this.file).mtimeMs } catch { return -1 }
  }
  private reloadIfChanged(): void {
    if (!this.file) return
    const mtime = this.currentMtime()
    if (mtime < 0 || mtime === this.fileMtimeMs) return
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PriceMenuData
      validate(data)
      this.data = data
      this.fileMtimeMs = mtime
    } catch {
      // Повреждённый или чужой файл не заменяет рабочее меню.
    }
  }
}
