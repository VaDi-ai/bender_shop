import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Telegraf } from 'telegraf'
import type { Update } from 'telegraf/types'
import { PriceMenuStore } from '../bot/price-menu-store'
import { registerPriceMenuAdmin } from '../bot/price-menu-admin'

const BOT = { id: 100, is_bot: true as const, first_name: 'Test', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false }
const ADMIN = { id: 200, is_bot: false, first_name: 'Owner' }
let dir: string, store: PriceMenuStore
beforeEach(() => {
  vi.stubEnv('ADMIN_IDS', '200')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-admin-test-'))
  store = new PriceMenuStore(path.join(dir, 'menu.json'), { root: { title: 'Прайс', parent: 'home', children: ['apple'] }, apple: { title: 'Apple', parent: 'root' } })
})
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }) })
function makeBot() {
  const bot = new Telegraf('100:TEST'); bot.botInfo = BOT
  const api = vi.fn().mockResolvedValue({ message_id: 88 })
  bot.use(async (ctx, next) => { ctx.telegram.callApi = api; return next() })
  registerPriceMenuAdmin(bot, () => store)
  const downstream = vi.fn()
  bot.use(async () => { downstream() })
  return { bot, api, downstream }
}
function click(data: string, userId = 200, chatType = 'private'): Update {
  return { update_id: 1, callback_query: { id: 'click', from: { ...ADMIN, id: userId }, chat_instance: 'chat', data,
    message: { message_id: 42, date: 1, from: BOT, chat: { id: userId, type: chatType }, text: 'Menu' },
  } } as Update
}
function text(text: string, reply?: number, userId = 200): Update {
  return { update_id: 2, message: { message_id: 3, date: 1, from: { ...ADMIN, id: userId },
    chat: { id: userId, type: 'private' }, text,
    entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.length }] : [],
    ...(reply ? { reply_to_message: { message_id: reply, date: 1, from: BOT, chat: { id: userId, type: 'private' }, text: 'Prompt' } } : {}),
  } } as Update
}
describe('manual price editing access and workflow', () => {
  it('opens the editor by command', async () => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(text('/price_menu'))
    expect(api.mock.calls[0]![1].text).toContain('Управление прайсом')
  })
  it.each(['pm:view:root', 'pm:add:root', 'pm:text:apple', 'pm:welcome:root', 'pm:delete:apple:0'])('denies non-admins: %s', async data => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(click(data, 300))
    expect(api.mock.calls.map(c => c[0])).toEqual(['answerCallbackQuery'])
    expect(store.snapshot().revision).toBe(0)
  })
  it('denies editing in group chats', async () => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(click('pm:text:apple', 200, 'group'))
    expect(api.mock.calls.map(c => c[0])).toEqual(['answerCallbackQuery'])
  })
  it('saves plain text only after an explicit reply to the edit prompt', async () => {
    const { bot, api, downstream } = makeBot()
    await bot.handleUpdate(click('pm:text:apple'))
    await bot.handleUpdate(text('Обычное сообщение'))
    expect(downstream).toHaveBeenCalledOnce()
    expect(store.snapshot().revision).toBe(0)
    await bot.handleUpdate(text('iPhone\n128 GB — 80 000 ₽\n<текст>', 88))
    expect(store.snapshot().nodes.apple!.text).toBe('iPhone\n128 GB — 80 000 ₽\n<текст>')
    expect(api.mock.calls.at(-1)![1].text).toContain('Сохранено.')
  })
  it('edits the full customer welcome from the root without changing any prices', async () => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(text('/price_menu'))
    expect(api.mock.calls[0]![1].reply_markup.inline_keyboard.flat()).toContainEqual({ text: '👋 Приветствие покупателя', callback_data: 'pm:welcome:root' })
    await bot.handleUpdate(click('pm:welcome:root'))
    expect(api.mock.calls.at(-1)![1].text).toContain('Добро пожаловать')
    const previous = store.snapshot()
    const value = 'Наши цены 👋\n\nВыберите раздел'
    await bot.handleUpdate(text(value, 87))
    expect(store.snapshot()).toEqual(previous)
    await bot.handleUpdate(text(value, 88))
    expect(store.snapshot()).toEqual({ ...previous, revision: 1, welcomeText: value })
    expect(api.mock.calls.at(-1)![1].text).toContain(value)
    await bot.handleUpdate(click('pm:welcome:root'))
    expect(api.mock.calls.at(-1)![1].text).toContain(value)
    store.change({ action: 'welcome', id: 'root', value: 'Из веб-панели' }, 1)
    await bot.handleUpdate(text('Из старого запроса', 88))
    expect(api.mock.calls.at(-1)![1].text).toContain('уже изменилось')
    expect(store.snapshot().welcomeText).toBe('Из веб-панели')
  })
  it('adds and renames buttons', async () => {
    const { bot } = makeBot()
    await bot.handleUpdate(click('pm:add:apple'))
    await bot.handleUpdate(text('iPhone', 88))
    const id = store.snapshot().nodes.apple!.children![0]!
    await bot.handleUpdate(click(`pm:title:${id}`))
    await bot.handleUpdate(text('Телефоны', 88))
    expect(store.snapshot().nodes[id]!.title).toBe('Телефоны')
  })
  it('does not delete until confirmation and rejects stale confirmation', async () => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(click('pm:confirm:apple'))
    expect(store.snapshot().nodes.apple).toBeDefined()
    expect(api.mock.calls.at(-1)![1].reply_markup.inline_keyboard[0][0].callback_data).toBe('pm:delete:apple:0')
    store.change({ action: 'text', id: 'apple', value: 'Changed elsewhere' }, 0)
    await bot.handleUpdate(click('pm:delete:apple:0'))
    expect(store.snapshot().nodes.apple).toBeDefined()
    await bot.handleUpdate(click('pm:delete:apple:1'))
    expect(store.snapshot().nodes.apple).toBeUndefined()
  })
  it('cancels input and leaves prices unchanged', async () => {
    const { bot } = makeBot()
    await bot.handleUpdate(click('pm:text:apple'))
    await bot.handleUpdate(text('/cancel'))
    await bot.handleUpdate(text('not saved', 88))
    expect(store.snapshot().revision).toBe(0)
  })
  it('rechecks admin rights on each reply', async () => {
    const { bot } = makeBot()
    await bot.handleUpdate(click('pm:text:apple'))
    vi.stubEnv('ADMIN_IDS', '')
    await bot.handleUpdate(text('not saved', 88))
    expect(store.snapshot().revision).toBe(0)
  })
  it('keeps unrelated callbacks and messages in their original routing', async () => {
    const { bot, downstream, api } = makeBot()
    await bot.handleUpdate(click('crm:card:1'))
    await bot.handleUpdate(text('Здравствуйте', undefined, 300))
    expect(downstream).toHaveBeenCalledTimes(2)
    expect(api).not.toHaveBeenCalled()
  })
})

describe('текст раздела в админ-панели', () => {
  const lines = (count: number, prefix: string): string =>
    Array.from({ length: count }, (_, i) => `${prefix} ${String(i + 1).padStart(4, '0')} — 100 000 ₽`).join('\n')

  it('показывает текст раздела целиком, пока он помещается в сообщение', async () => {
    const { bot, api } = makeBot()
    const value = lines(60, 'Позиция')
    store.change({ action: 'text', id: 'apple', value }, 0)
    await bot.handleUpdate(click('pm:view:apple'))
    const sent = api.mock.calls.at(-1)![1].text as string
    expect(sent).toContain(value)
    expect(sent).not.toContain('всего')
    expect(sent.length).toBeLessThanOrEqual(4096)
  })

  it('длинный текст: начало, пометка и число сообщений покупателя', async () => {
    const { bot, api } = makeBot()
    store.change({ action: 'text', id: 'apple', value: lines(120, 'Позиция') }, 0)
    store.change({ action: 'append', id: 'apple', value: lines(120, 'Позиция') }, 1)
    store.change({ action: 'append', id: 'apple', value: lines(120, 'Позиция') }, 2)
    const total = store.snapshot().nodes.apple!.text!.length
    expect(total).toBeGreaterThan(4096)
    await bot.handleUpdate(click('pm:view:apple'))
    const sent = api.mock.calls.at(-1)![1].text as string
    expect(sent.length).toBeLessThanOrEqual(4096)
    expect(sent).toContain(`всего ${total} символов`)
    expect(sent).toContain('покупатель получит текст целиком')
    expect(sent).toMatch(/сообщений: \d+/)
    expect(sent.endsWith('Выберите подраздел или действие. Изменения сохраняются после вашего ответа.')).toBe(true)
  })

  it('ответ после сохранения тоже не длиннее одного сообщения', async () => {
    const { bot, api } = makeBot()
    await bot.handleUpdate(click('pm:text:apple'))
    await bot.handleUpdate(text(lines(120, 'Позиция'), 88))
    const sent = api.mock.calls.at(-1)![1].text as string
    expect(sent).toContain('Сохранено.')
    expect(sent.length).toBeLessThanOrEqual(4096)
  })
})
