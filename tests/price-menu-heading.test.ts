import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Telegraf } from 'telegraf'
import type { Update } from 'telegraf/types'
import { registerPriceMenuAdmin } from '../bot/price-menu-admin'

const BOT = { id: 100, is_bot: true as const, first_name: 'Test', username: 'test_bot', can_join_groups: true, can_read_all_messages: false, supports_inline_queries: false }
const ADMIN = { id: 200, is_bot: false, first_name: 'Owner' }

let dir: string
let menuFile: string
let viewsFile: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-heading-'))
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
  const menu = await import('../bot/price-menu')
  return { store, menu }
}

function makeBot(store: unknown) {
  const bot = new Telegraf('100:TEST')
  bot.botInfo = BOT
  const api = vi.fn().mockResolvedValue({ message_id: 88 })
  bot.use(async (ctx, next) => { ctx.telegram.callApi = api; return next() })
  registerPriceMenuAdmin(bot, () => store as never)
  return { bot, api }
}

function click(data: string): Update {
  return { update_id: 1, callback_query: { id: 'click', from: ADMIN, chat_instance: 'chat', data,
    message: { message_id: 42, date: 1, from: BOT, chat: { id: 200, type: 'private' }, text: 'Menu' },
  } } as Update
}

describe('название раздела не дублируется в тексте', () => {
  it.each([
    ['точное повторение', 'Mac Studio / Mini', 'Mac Studio / Mini'],
    ['другой регистр', 'Телевизоры', 'ТЕЛЕВИЗОРЫ'],
    ['хвостовая точка', 'Пылесосы', 'Пылесосы:'],
    ['укороченная запись', 'iPhone 18 Pro / Pro Max', 'iPhone 18 Pro'],
    ['название с уточнением', 'Xiaomi', 'Xiaomi / Redmi'],
    ['хвост названия', 'Dyson Стайлеры', 'СТАЙЛЕРЫ'],
  ])('убирает заголовок, повторяющий название: %s', async (_case, title, heading) => {
    const { menu } = await load()
    expect(menu.stripRepeatedHeading(title, `${heading}\n\nПозиция — 1 000 ₽`))
      .toBe('Позиция — 1 000 ₽')
  })

  it.each([
    ['позиция с ценой', 'AirPods', 'AirPods 4 - 9400'],
    ['позиция с названием и ценой', 'MacBook Pro', 'MacBook Pro 14″ M5 Pro 16GB/1TB - цена по запросу'],
    ['подзаголовок другого блока', 'Honor/Huawei', 'GOOGLE PIXEL'],
    ['подзаголовок блока', 'Наушники', 'AirPods:'],
    ['подраздел раздела', 'Apple', 'iPhone 18 Pro / Pro Max'],
  ])('не трогает то, что не повторяет название: %s', async (_case, title, heading) => {
    const { menu } = await load()
    const text = `${heading}\n\nПозиция — 1 000 ₽`
    expect(menu.stripRepeatedHeading(title, text)).toBe(text)
  })

  it('текст из одного заголовка остаётся как есть', async () => {
    const { menu } = await load()
    expect(menu.stripRepeatedHeading('AirPods', 'AirPods')).toBe('AirPods')
  })

  it('пустой текст не трогает', async () => {
    const { menu } = await load()
    expect(menu.stripRepeatedHeading('AirPods', '')).toBe('')
  })

  it('покупатель видит название раздела один раз', async () => {
    const { store, menu } = await load()
    const price = new store.PriceMenuStore(menuFile, {
      root: { title: 'Прайс', parent: 'home', children: ['mac'] },
      mac: { title: 'Mac Studio / Mini', parent: 'root' },
    })
    price.change({ action: 'text', id: 'mac', value: 'Mac Studio / Mini\n\n➖MacMini M6 16Gb/256Gb - 78700' }, 0)
    const render = menu.buildPriceMenuRender('mac', 'client')!
    expect(render.first.text).toBe('Mac Studio / Mini\n\n➖MacMini M6 16Gb/256Gb - 78700')
    expect(render.first.text.match(/Mac Studio \/ Mini/g)).toHaveLength(1)
  })

  it('админ-панель показывает то же, что увидит покупатель', async () => {
    vi.stubEnv('ADMIN_IDS', '200')
    const { store } = await load()
    const price = new store.PriceMenuStore(menuFile, {
      root: { title: 'Прайс', parent: 'home', children: ['mac'] },
      mac: { title: 'Mac Studio / Mini', parent: 'root' },
    })
    price.change({ action: 'text', id: 'mac', value: 'Mac Studio / Mini\n\n➖MacMini M6 16Gb/256Gb - 78700' }, 0)
    const { bot, api } = makeBot(price)
    await bot.handleUpdate(click('pm:view:mac'))
    const sent = api.mock.calls.at(-1)![1].text as string
    expect(sent.match(/Mac Studio \/ Mini/g)).toHaveLength(1)
    expect(sent).toContain('➖MacMini M6 16Gb/256Gb - 78700')
  })

  it('счётчик сообщений покупателя считает по очищенному тексту', async () => {
    const { store, menu } = await load()
    const price = new store.PriceMenuStore(menuFile, {
      root: { title: 'Прайс', parent: 'home', children: ['mac'] },
      mac: { title: 'Mac Studio / Mini', parent: 'root' },
    })
    const line = '➖MacMini M6 16Gb/256Gb - 78700'
    price.change({ action: 'text', id: 'mac', value: `Mac Studio / Mini\n\n${line}\n${line}` }, 0)
    const render = menu.buildPriceMenuRender('mac', 'client')!
    const buyerText = [render.first.text, ...render.rest].join('')
    expect(buyerText.match(/Mac Studio \/ Mini/g)).toHaveLength(1)
    expect(buyerText).toContain(line)
  })
})
