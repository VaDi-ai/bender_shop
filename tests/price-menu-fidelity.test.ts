import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Telegraf } from 'telegraf'
import type { Update } from 'telegraf/types'

const BOT = { id: 100, is_bot: true as const, first_name: 'Test', username: 'test_bot', can_join_groups: true, can_read_all_group_answers: false } as never
const USER = { id: 200, is_bot: false, first_name: 'Buyer' }
const ADMIN = { id: 300, is_bot: false, first_name: 'Owner' }

let dir: string
let menuFile: string
let viewsFile: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-fidelity-'))
  menuFile = path.join(dir, 'menu.json')
  viewsFile = path.join(dir, 'views.json')
  vi.stubEnv('PRICE_MENU_FILE', menuFile)
  vi.stubEnv('PRICE_MENU_VIEWS_FILE', viewsFile)
  vi.resetModules()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Модули перечитываются на каждый тест: синглтоны магазина кэшируют путь к файлу. */
async function load() {
  const store = await import('../bot/price-menu-store')
  const views = await import('../bot/price-menu-views')
  const menu = await import('../bot/price-menu')
  return { store, views, menu }
}

function writeMenu(nodes: Record<string, unknown>, welcomeText?: string) {
  const data: Record<string, unknown> = { version: 1, revision: 0, nodes }
  if (welcomeText !== undefined) data.welcomeText = welcomeText
  fs.writeFileSync(menuFile, JSON.stringify(data, null, 2))
}

function writeViews(messages: Record<string, unknown>) {
  fs.writeFileSync(viewsFile, JSON.stringify({ version: 1, revision: 1, messages }, null, 2))
}

const BASE_NODES = {
  root: { title: 'Прайс', parent: 'home', children: ['apple'] },
  apple: { title: 'Apple', parent: 'root' },
}

describe('текст раздела не теряется', () => {
  it('не принимает больше 4096 символов за одно сообщение и говорит об этом прямо', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    const tooLong = 'iPhone 18 Pro — 188 000 ₽\n'.repeat(160)
    expect(tooLong.length).toBeGreaterThan(4096)
    expect(() => price.change({ action: 'text', id: 'root', value: tooLong }, 0)).toThrow(/4096/)
    expect(price.snapshot().nodes.root!.text).toBeUndefined()
  })
  it('собирает длинный текст частями и не теряет ни строки', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    const parts = ['iPhone 18 Pro — 188 000 ₽', 'iPhone 17 Pro — 164 000 ₽', 'MacBook Air — 120 000 ₽']
    price.change({ action: 'text', id: 'root', value: parts[0]! }, 0)
    price.change({ action: 'append', id: 'root', value: parts[1]! }, 1)
    price.change({ action: 'append', id: 'root', value: parts[2]! }, 2)
    expect(price.snapshot().nodes.root!.text).toBe(parts.join('\n'))
  })
  it('не теряет текст, превышающий предел одного сообщения, если он дописан частями', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    const chunk = 'iPhone 18 Pro — 188 000 ₽\n'.repeat(100)
    price.change({ action: 'text', id: 'root', value: chunk }, 0)
    price.change({ action: 'append', id: 'root', value: chunk }, 1)
    const text = price.snapshot().nodes.root!.text!
    expect(text.length).toBeGreaterThan(4096)
    expect(text.split('\n').filter(Boolean)).toHaveLength(200)
  })
  it('дописывает текст частями, не затирая предыдущие строки', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    price.change({ action: 'text', id: 'root', value: 'Первая строка' }, 0)
    price.change({ action: 'append', id: 'root', value: 'Вторая строка' }, 1)
    expect(price.snapshot().nodes.root!.text).toBe('Первая строка\nВторая строка')
  })
  it('очищает текст прочерком, не ломая остальные разделы', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home', children: ['apple'] }, apple: { title: 'Apple', parent: 'root' } })
    price.change({ action: 'text', id: 'apple', value: 'Цена' }, 0)
    price.change({ action: 'text', id: 'apple', value: '-' }, 1)
    const snapshot = price.snapshot()
    expect(snapshot.nodes.apple!.text).toBeUndefined()
    expect(snapshot.nodes.apple!.title).toBe('Apple')
  })
  it('объясняет, что именно не так, а не отклоняет правку целиком', async () => {
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    expect(() => price.change({ action: 'title', id: 'root', value: 'x'.repeat(65) }, 0))
      .toThrow(/64 символ/)
    expect(price.snapshot().nodes.root!.title).toBe('Прайс')
  })
  it('показывает длинный текст покупателю целиком, а не обрезанным', async () => {
    const { store, menu } = await load()
    const line = 'Строка прайса — 12 000 ₽'
    const price = new store.PriceMenuStore(menuFile, { root: { title: 'Прайс', parent: 'home' } })
    let revision = 0
    for (let i = 0; i < 300; i++) {
      price.change({ action: i === 0 ? 'text' : 'append', id: 'root', value: line }, revision)
      revision++
    }
    const text = Array.from({ length: 300 }, () => line).join('\n')
    const render = menu.buildPriceMenuRender('root', 'client')!
    expect(render.first.text.length).toBeLessThanOrEqual(4096)
    const joined = [render.first.text, ...render.rest].join('')
    expect(joined).toContain(text.slice(0, 200))
    expect(joined.replace(/\s+/g, '').length).toBeGreaterThanOrEqual(text.replace(/\s+/g, '').length)
  })
  it('делит текст по строкам и не теряет символы', async () => {
    const { menu } = await load()
    const text = 'а'.repeat(50) + '\n' + 'б'.repeat(50)
    const parts = menu.splitPriceText(text, 60)
    expect(parts.join('')).toBe(text)
    expect(parts.every(p => p.length <= 60)).toBe(true)
  })
})

describe('вывод одинаков на всех устройствах', () => {
  it('обновляет ранее отправленные сообщения покупателей после правки раздела', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [] } })
    const api = vi.fn().mockResolvedValue({ message_id: 77 })
    const telegram = { editMessageText: api, sendMessage: api, deleteMessage: api } as never
    const updated = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(updated.updated).toBe(1)
    expect(api.mock.calls[0]![0]).toBe(555)
    expect(api.mock.calls[0]![1]).toBe(42)
    expect(api.mock.calls[0]![3]).toContain('Apple')
  })
  it('не трогает сообщения, где показан другой раздел', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [] } })
    const api = vi.fn().mockResolvedValue({ message_id: 77 })
    const telegram = { editMessageText: api, sendMessage: api, deleteMessage: api } as never
    expect((await menu.refreshPriceMessages(telegram, ['samsung'])).updated).toBe(0)
    expect(api).not.toHaveBeenCalled()
  })
  it('обновляет приветствие покупателей после его правки', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES, 'Добро пожаловать в Bender Shop! Актуальные цены по кнопке ПРАЙС.')
    writeViews({ '777:11': { messageId: 11, nodeId: menu.WELCOME_NODE, home: 'client', extraIds: [] } })
    const api = vi.fn().mockResolvedValue({ message_id: 78 })
    const telegram = { editMessageText: api, sendMessage: api, deleteMessage: api } as never
    expect((await menu.refreshPriceMessages(telegram, [menu.WELCOME_NODE])).updated).toBe(1)
    expect(api.mock.calls[0]![3]).toContain('Добро пожаловать')
  })
  it('подхватывает правку раздела, сделанную вне процесса бота', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [] } })
    const api = vi.fn().mockResolvedValue({ message_id: 77 })
    const telegram = { editMessageText: api, sendMessage: api, deleteMessage: api } as never
    await menu.refreshPriceMessages(telegram, ['apple'])
    const outside = JSON.parse(fs.readFileSync(menuFile, 'utf8'))
    outside.nodes.apple.text = 'Новый прайс'
    fs.writeFileSync(menuFile, JSON.stringify(outside, null, 2))
    expect((await menu.refreshPriceMessages(telegram, ['apple'])).updated).toBe(1)
    expect(api.mock.calls[api.mock.calls.length - 1]![3]).toContain('Новый прайс')
  })
})

describe('реестр отправленных сообщений', () => {
  it('запоминает и переживает перезапуск процесса', async () => {
    const { views } = await load()
    const registry = new views.PriceMenuViews(viewsFile)
    registry.record(1, 2, { messageId: 2, nodeId: 'apple', home: 'client', extraIds: [3], staleIds: [] })
    const restored = new views.PriceMenuViews(viewsFile)
    expect(restored.get(1, 2)).toEqual({ messageId: 2, nodeId: 'apple', home: 'client', extraIds: [3], staleIds: [], sentAt: {} })
    expect(restored.list()).toHaveLength(1)
  })
  it('переживает удаление сообщения покупателем', async () => {
    const { views } = await load()
    const registry = new views.PriceMenuViews(viewsFile)
    registry.record(1, 2, { messageId: 2, nodeId: 'apple', home: 'client', extraIds: [], staleIds: [] })
    registry.forget(1, 2)
    expect(new views.PriceMenuViews(viewsFile).list()).toHaveLength(0)
  })
})

describe('навигация покупателя и реестр', () => {
  it('записывает показанный раздел в реестр', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    const bot = new Telegraf('100:LOCAL_TEST_ONLY')
    bot.botInfo = BOT
    const api = vi.fn().mockResolvedValue({ message_id: 99 })
    bot.use(async (ctx, next) => { ctx.telegram.callApi = api as never; return next() })
    menu.registerPriceMenuHandlers(bot)
    const update = {
      update_id: 1,
      callback_query: {
        id: 'click', from: USER, chat_instance: 'private', data: 'price:client:root',
        message: { message_id: 42, date: 1, from: BOT, chat: { id: USER.id, type: 'private' }, text: 'Меню' },
      },
    } as Update
    await bot.handleUpdate(update)
    const registry = new views.PriceMenuViews(viewsFile)
    expect(registry.get(USER.id, 42)?.nodeId).toBe('root')
  })
  it('не правит сообщения, отправленные не ботом', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    const bot = new Telegraf('100:LOCAL_TEST_ONLY')
    bot.botInfo = BOT
    const api = vi.fn().mockResolvedValue({ message_id: 99 })
    bot.use(async (ctx, next) => { ctx.telegram.callApi = api as never; return next() })
    menu.registerPriceMenuHandlers(bot)
    const update = {
      update_id: 2,
      callback_query: {
        id: 'click2', from: USER, chat_instance: 'private', data: 'price:client:apple',
        message: { message_id: 43, date: 1, from: { id: 999, is_bot: false, first_name: 'Other' }, chat: { id: USER.id, type: 'private' }, text: 'Меню' },
      },
    } as Update
    await bot.handleUpdate(update)
    const editCalls = api.mock.calls.filter(call => call[0] === 'editMessageText')
    expect(editCalls).toHaveLength(0)
  })
})

describe('сообщения, которые убрать не удалось', () => {
  const failure = (code: number, description: string) =>
    Object.assign(new Error(description), { response: { error_code: code, description } })

  it('не теряет идентификатор сообщения, которое Telegram удалить не дал', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    // Раздел сократился: продолжение больше не нужно, а сообщению покупателя больше 48 часов.
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const edit = vi.fn().mockResolvedValue({ message_id: 42 })
    const telegram = {
      editMessageText: edit,
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: vi.fn().mockRejectedValue(failure(400, "Bad Request: message can't be deleted")),
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result).toEqual({ updated: 0, partial: 1, mainFailed: 0, stale: 1, tooOld: 1, cleared: 1 })
    expect(edit).toHaveBeenCalledWith(555, 43, undefined, menu.BLANK_MESSAGE_CANDIDATES[0])
    expect(new views.PriceMenuViews(viewsFile).get(555, 42))
      .toEqual({ messageId: 42, nodeId: 'apple', home: 'client', extraIds: [], staleIds: [43], sentAt: {} })
  })

  it('повторяет удаление при следующей правке', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [], staleIds: [43] } })
    const remove = vi.fn().mockResolvedValue(true)
    const telegram = {
      editMessageText: vi.fn().mockResolvedValue({ message_id: 42 }),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: remove,
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(remove).toHaveBeenCalledWith(555, 43)
    expect(result).toEqual({ updated: 1, partial: 0, mainFailed: 0, stale: 0, tooOld: 0, cleared: 0 })
    expect(new views.PriceMenuViews(viewsFile).get(555, 42)?.staleIds).toEqual([])
  })

  it('не считает обновление выполненным, если правка продолжения не прошла', async () => {
    const { menu, views } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const edit = vi.fn(async (_chatId: number, messageId: number) => {
      if (messageId === 43) throw failure(429, 'Too Many Requests: retry after 5')
      return { message_id: messageId }
    })
    const telegram = {
      editMessageText: edit,
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: vi.fn(),
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result.partial).toBe(1)
    expect(result.updated).toBe(0)
    expect(new views.PriceMenuViews(viewsFile).get(555, 42)?.extraIds[0]).toBe(43)
  })

  it('забывает запись, если покупатель удалил сообщение', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [], staleIds: [] } })
    const telegram = {
      editMessageText: vi.fn().mockRejectedValue(failure(400, 'Bad Request: message to edit not found')),
      sendMessage: vi.fn(),
      deleteMessage: vi.fn(),
    } as never
    await menu.refreshPriceMessages(telegram, ['apple'])
    expect(new views.PriceMenuViews(viewsFile).list()).toHaveLength(0)
  })

  it('после нажатия ПРАЙС не забывает сообщение, которое убрать не удалось', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '200:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const bot = new Telegraf('100:LOCAL_TEST_ONLY')
    bot.botInfo = BOT
    const api = vi.fn(async (method: string) => {
      if (method === 'deleteMessage') throw failure(400, "Bad Request: message can't be deleted")
      return { message_id: 99 }
    })
    bot.use(async (ctx, next) => { ctx.telegram.callApi = api as never; return next() })
    menu.registerPriceMenuHandlers(bot)
    const update = {
      update_id: 3,
      callback_query: {
        id: 'click3', from: USER, chat_instance: 'private', data: 'price:client:root',
        message: { message_id: 42, date: 1, from: BOT, chat: { id: USER.id, type: 'private' }, text: 'Меню' },
      },
    } as Update
    await bot.handleUpdate(update)
    expect(new views.PriceMenuViews(viewsFile).get(USER.id, 42)?.staleIds).toEqual([43])
  })

  it('если очистить не удалось, сообщение остаётся в реестре', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const edit = vi.fn(async (_chatId: number, messageId: number) => {
      if (messageId === 43) throw failure(400, 'Bad Request: message text is empty')
      return { message_id: messageId }
    })
    const telegram = {
      editMessageText: edit,
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: vi.fn().mockRejectedValue(failure(400, "Bad Request: message can't be deleted")),
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result.cleared).toBe(0)
    expect(result.tooOld).toBe(1)
    expect(new views.PriceMenuViews(viewsFile).get(555, 42)?.staleIds).toEqual([43])
  })

  it('не считает ошибкой повторную очистку того же сообщения', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const edit = vi.fn(async (_chatId: number, messageId: number) => {
      if (messageId === 43) throw failure(400, 'Bad Request: message is not modified')
      return { message_id: messageId }
    })
    const telegram = {
      editMessageText: edit,
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: vi.fn().mockRejectedValue(failure(400, "Bad Request: message can't be deleted")),
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result.cleared).toBe(1)
  })
})

describe('отказ правки главного сообщения', () => {
  const failure = (code: number, description: string) =>
    Object.assign(new Error(description), { response: { error_code: code, description } })

  it('не пропускает просмотр, если главное сообщение уже показывает текущий текст', async () => {
    const { menu } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const render = menu.buildPriceMenuRender('apple', 'client')!
    const edit = vi.fn(async (_chatId: number, messageId: number) => {
      if (messageId === 42) throw failure(400, 'Bad Request: message is not modified')
      return { message_id: messageId }
    })
    const telegram = {
      editMessageText: edit,
      sendMessage: vi.fn().mockResolvedValue({ message_id: 44 }),
      deleteMessage: vi.fn(),
    } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result).toEqual({ updated: 1, partial: 0, mainFailed: 0, stale: 0, tooOld: 0, cleared: 0 })
    // Продолжение переписано текущим текстом: старой цены у покупателя не осталось.
    expect(edit).toHaveBeenCalledWith(555, 43, undefined, render.rest[0])
  })

  it('не пропускает просмотр и не молчит, если правка главного сообщения отказала', async () => {
    const { menu } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const render = menu.buildPriceMenuRender('apple', 'client')!
    const edit = vi.fn(async (_chatId: number, messageId: number) => {
      if (messageId === 42) throw failure(429, 'Too Many Requests: retry after 5')
      return { message_id: messageId }
    })
    const telegram = { editMessageText: edit, sendMessage: vi.fn(), deleteMessage: vi.fn() } as never
    const result = await menu.refreshPriceMessages(telegram, ['apple'])
    expect(result).toEqual({ updated: 0, partial: 1, mainFailed: 1, stale: 0, tooOld: 0, cleared: 0 })
    expect(edit).toHaveBeenCalledWith(555, 43, undefined, render.rest[0])
  })

  it('после нажатия ПРАЙС приводит продолжения к текущему тексту, если главное сообщение не изменилось', async () => {
    const { menu, views } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    writeViews({ '200:42': { messageId: 42, nodeId: 'root', home: 'client', extraIds: [43], staleIds: [] } })
    const render = menu.buildPriceMenuRender('apple', 'client')!
    const bot = new Telegraf('100:LOCAL_TEST_ONLY')
    bot.botInfo = BOT
    const api = vi.fn(async (method: string, payload: { message_id?: number } = {}) => {
      if (method === 'editMessageText' && payload.message_id === 42) {
        throw failure(400, 'Bad Request: message is not modified')
      }
      return { message_id: 99 }
    })
    bot.use(async (ctx, next) => { ctx.telegram.callApi = api as never; return next() })
    menu.registerPriceMenuHandlers(bot)
    const update = {
      update_id: 4,
      callback_query: {
        id: 'click4', from: USER, chat_instance: 'private', data: 'price:client:apple',
        message: { message_id: 42, date: 1, from: BOT, chat: { id: USER.id, type: 'private' }, text: 'Меню' },
      },
    } as Update
    await bot.handleUpdate(update)
    const continuation = api.mock.calls.filter(call => call[0] === 'editMessageText' && call[1]?.message_id === 43)
    expect(continuation).toHaveLength(1)
    expect(continuation[0]![1].text).toBe(render.rest[0])
    expect(new views.PriceMenuViews(viewsFile).get(USER.id, 42)?.nodeId).toBe('apple')
  })

  it('сообщает администратору, у скольких покупателей главное сообщение осталось прежним', async () => {
    const { menu } = await load()
    vi.stubEnv('ADMIN_IDS', String(ADMIN.id))
    writeMenu(BASE_NODES)
    writeViews({ '300:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [], staleIds: [] } })
    const bot = new Telegraf('100:LOCAL_TEST_ONLY')
    bot.botInfo = BOT
    const api = vi.fn(async (method: string, payload: { message_id?: number } = {}) => {
      if (method === 'editMessageText' && payload.message_id === 42) {
        throw failure(429, 'Too Many Requests: retry after 5')
      }
      return { message_id: 88 }
    })
    bot.use(async (ctx, next) => { ctx.telegram.callApi = api as never; return next() })
    const { registerPriceMenuAdmin } = await import('../bot/price-menu-admin')
    registerPriceMenuAdmin(bot)
    await bot.handleUpdate({
      update_id: 5,
      callback_query: {
        id: 'admin1', from: ADMIN, chat_instance: 'private', data: 'pm:text:apple',
        message: { message_id: 42, date: 1, from: BOT, chat: { id: ADMIN.id, type: 'private' }, text: 'Меню' },
      },
    } as Update)
    await bot.handleUpdate({
      update_id: 6,
      message: {
        message_id: 3, date: 1, from: ADMIN, chat: { id: ADMIN.id, type: 'private' },
        text: 'iPhone 18 Pro — 188 000 ₽',
        reply_to_message: { message_id: 88, date: 1, from: BOT, chat: { id: ADMIN.id, type: 'private' }, text: 'Ответьте на это сообщение' },
      },
    } as Update)
    const replies = api.mock.calls.filter(call => call[0] === 'sendMessage').map(call => String(call[1]?.text ?? ''))
    expect(replies.some(text => text.includes('Главное сообщение переписать не удалось: 1'))).toBe(true)
    expect(menu.buildPriceMenuRender('apple', 'client')!.first.text).toContain('188 000')
  })
})

describe('уборка сообщений-продолжений по возрасту', () => {
  const HOUR = 60 * 60 * 1000
  const NOW = 1_800_000_000_000
  const failure = (code: number, description: string) =>
    Object.assign(new Error(description), { response: { error_code: code, description } })

  it('убирает продолжения старше суток и не трогает главное сообщение', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43, 44], staleIds: [],
      sentAt: { '43': NOW - 25 * HOUR, '44': NOW - 2 * HOUR } } })
    const remove = vi.fn().mockResolvedValue(true)
    const edit = vi.fn().mockResolvedValue({ message_id: 42 })
    const telegram = { deleteMessage: remove, editMessageText: edit, sendMessage: vi.fn() } as never
    const result = await menu.sweepAgedContinuations(telegram, NOW)
    expect(result).toEqual({ views: 1, deleted: 2, failed: 0, cleared: 0 })
    expect(remove.mock.calls).toEqual([[555, 43], [555, 44]])
    expect(edit).not.toHaveBeenCalled()
    const view = new views.PriceMenuViews(viewsFile).get(555, 42)!
    expect(view.nodeId).toBe('apple')
    expect(view.extraIds).toEqual([])
    expect(view.staleIds).toEqual([])
    expect(view.sentAt).toEqual({})
  })

  it('не трогает продолжения моложе суток', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [],
      sentAt: { '43': NOW - 2 * HOUR } } })
    const remove = vi.fn().mockResolvedValue(true)
    const telegram = { deleteMessage: remove, editMessageText: vi.fn(), sendMessage: vi.fn() } as never
    const result = await menu.sweepAgedContinuations(telegram, NOW)
    expect(result).toEqual({ views: 0, deleted: 0, failed: 0, cleared: 0 })
    expect(remove).not.toHaveBeenCalled()
  })

  it('сообщение без метки времени считается устаревшим', async () => {
    const { menu } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [] } })
    const remove = vi.fn().mockResolvedValue(true)
    const telegram = { deleteMessage: remove, editMessageText: vi.fn(), sendMessage: vi.fn() } as never
    const result = await menu.sweepAgedContinuations(telegram, NOW)
    expect(result).toEqual({ views: 1, deleted: 1, failed: 0, cleared: 0 })
    expect(remove).toHaveBeenCalledWith(555, 43)
  })

  it('если удалить нельзя, сообщение очищается и убирается из реестра', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [],
      sentAt: { '43': NOW - 49 * HOUR } } })
    const remove = vi.fn().mockRejectedValue(failure(400, "Bad Request: message can't be deleted"))
    const edit = vi.fn().mockResolvedValue({ message_id: 43 })
    const telegram = { deleteMessage: remove, editMessageText: edit, sendMessage: vi.fn() } as never
    const result = await menu.sweepAgedContinuations(telegram, NOW)
    expect(result).toEqual({ views: 1, deleted: 0, failed: 1, cleared: 1 })
    expect(edit).toHaveBeenCalledWith(555, 43, undefined, menu.BLANK_MESSAGE_CANDIDATES[0])
    const view = new views.PriceMenuViews(viewsFile).get(555, 42)!
    expect(view.extraIds).toEqual([])
    expect(view.staleIds).toEqual([])
    expect(view.sentAt).toEqual({})
  })

  it('если очистить не удалось, сообщение остаётся в реестре с меткой времени', async () => {
    const { menu, views } = await load()
    writeMenu(BASE_NODES)
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [],
      sentAt: { '43': NOW - 49 * HOUR } } })
    const remove = vi.fn().mockRejectedValue(failure(400, "Bad Request: message can't be deleted"))
    const edit = vi.fn().mockRejectedValue(failure(400, 'Bad Request: message text is empty'))
    const telegram = { deleteMessage: remove, editMessageText: edit, sendMessage: vi.fn() } as never
    const result = await menu.sweepAgedContinuations(telegram, NOW)
    expect(result).toEqual({ views: 1, deleted: 0, failed: 1, cleared: 0 })
    const view = new views.PriceMenuViews(viewsFile).get(555, 42)!
    expect(view.extraIds).toEqual([])
    expect(view.staleIds).toEqual([43])
    expect(view.sentAt).toEqual({ '43': NOW - 49 * HOUR })
  })

  it('переписанное на месте продолжение не молодеет', async () => {
    const { menu, views } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    const sentAt = { '43': 1_700_000_000_000 }
    writeViews({ '555:42': { messageId: 42, nodeId: 'apple', home: 'client', extraIds: [43], staleIds: [], sentAt } })
    const telegram = {
      editMessageText: vi.fn().mockResolvedValue({ message_id: 43 }),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 99 }),
      deleteMessage: vi.fn(),
    } as never
    await menu.refreshPriceMessages(telegram, ['apple'])
    const view = new views.PriceMenuViews(viewsFile).get(555, 42)!
    // Переписанное на месте сообщение сохраняет исходное время отправки,
    // новые продолжения получают текущее.
    expect(view.extraIds).toContain(43)
    expect(view.sentAt['43']).toBe(sentAt['43'])
    for (const id of view.extraIds) {
      if (id !== 43) expect(view.sentAt[id]).toBeGreaterThan(sentAt['43']!)
    }
  })

  it('новое продолжение получает время отправки', async () => {
    const { menu, views } = await load()
    const long = 'Строка прайса — 12 000 ₽\n'.repeat(400)
    writeMenu({ ...BASE_NODES, apple: { title: 'Apple', parent: 'root', text: long } })
    let next = 50
    const send = vi.fn(async () => ({ message_id: next++ }))
    const telegram = { sendMessage: send, editMessageText: vi.fn(), deleteMessage: vi.fn() } as never
    const before = Date.now()
    await menu.sendPriceMenu(telegram, 555, 'apple', 'client')
    const view = new views.PriceMenuViews(viewsFile).get(555, 50)!
    expect(view.extraIds.length).toBeGreaterThan(0)
    for (const id of view.extraIds) expect(view.sentAt[id]).toBeGreaterThanOrEqual(before)
  })
})

export { ADMIN }
