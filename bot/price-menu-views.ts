import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/** Что покупатель сейчас видит в конкретном сообщении прайса. */
export type PriceMenuView = { messageId: number; nodeId: string; home: 'client' | 'quick'; extraIds: number[] }
export type PriceMenuViewsData = { version: 1; revision: number; messages: Record<string, PriceMenuView> }

function validate(data: PriceMenuViewsData): void {
  if (data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0
    || !data.messages || typeof data.messages !== 'object') throw new Error('Некорректный файл состояния прайса')
  for (const [key, view] of Object.entries(data.messages)) {
    if (!/^-?\d+:\d+$/.test(key) || !view || !Number.isSafeInteger(view.messageId) || view.messageId <= 0
      || typeof view.nodeId !== 'string' || !view.nodeId
      || !Array.isArray(view.extraIds) || view.extraIds.some(id => !Number.isSafeInteger(id))
      || (view.home !== 'client' && view.home !== 'quick')) {
      throw new Error('Некорректная запись состояния прайса')
    }
  }
}

const keyOf = (chatId: number, messageId: number): string => `${chatId}:${messageId}`

/**
 * Реестр сообщений прайса, уже отправленных покупателям.
 * Без него правка раздела расходилась бы по устройствам: у одного покупателя
 * текст обновился, у другого в чате осталась старая версия сообщения.
 * Хранится рядом с меню (views.json), в БД магазина не попадает.
 */
export class PriceMenuViews {
  private data: PriceMenuViewsData
  constructor(private readonly file: string | undefined) {
    this.data = { version: 1, revision: 0, messages: {} }
    if (file) {
      try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')) as PriceMenuViewsData }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    validate(this.data)
  }
  snapshot(): PriceMenuViewsData { return structuredClone(this.data) }
  get(chatId: number, messageId: number): PriceMenuView | undefined {
    return this.data.messages[keyOf(chatId, messageId)]
  }
  record(chatId: number, messageId: number, view: PriceMenuView): void {
    const data = this.snapshot()
    const key = keyOf(chatId, messageId)
    if (!Object.prototype.hasOwnProperty.call(data.messages, key)) data.revision++
    data.messages[key] = { messageId: view.messageId, nodeId: view.nodeId, home: view.home, extraIds: [...view.extraIds] }
    validate(data)
    this.write(data)
    this.data = data
  }
  forget(chatId: number, messageId: number): void {
    const data = this.snapshot()
    const key = keyOf(chatId, messageId)
    if (!Object.prototype.hasOwnProperty.call(data.messages, key)) return
    delete data.messages[key]
    data.revision++
    validate(data)
    this.write(data)
    this.data = data
  }
  list(): Array<{ chatId: number; messageId: number; view: PriceMenuView }> {
    return Object.entries(this.data.messages).map(([key, view]) => {
      const [chatId, messageId] = key.split(':').map(Number) as [number, number]
      return { chatId, messageId, view: view as PriceMenuView }
    })
  }
  private write(data: PriceMenuViewsData): void {
    if (!this.file) return
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temp = this.file + '.' + randomBytes(6).toString('hex') + '.tmp'
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak')
      const fd = fs.openSync(temp, 'wx', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd) }
      finally { fs.closeSync(fd) }
      fs.renameSync(temp, this.file)
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp) }
  }
}
