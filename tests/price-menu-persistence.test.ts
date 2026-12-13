import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
let dir: string | undefined
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); if (dir) fs.rmSync(dir, { recursive: true, force: true }) })
it('shows manually saved text and buttons to buyers and keeps them after restart', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-persistence-test-'))
  vi.stubEnv('PHOTOS_DIR', dir)
  vi.stubEnv('PRICE_MENU_FILE', '')
  vi.resetModules()
  const menu = await import('../bot/price-menu')
  const store = menu.getPriceMenuStore()
  const id = store.change({ action: 'add', id: 'root', value: 'Новый раздел' }, 0)
  store.change({ action: 'text', id, value: 'Товар — 12 000 ₽\nПод заказ' }, 1)
  const page = menu.buildPriceMenuPage(id, 'client')!
  expect(page.text).toBe('Новый раздел\n\nТовар — 12 000 ₽\nПод заказ')
  expect(page.reply_markup.inline_keyboard).toEqual([[{ text: 'Назад', callback_data: 'price:client:root' }]])
  expect(menu.buildPriceMenuPage('root', 'client')!.reply_markup.inline_keyboard.flat()).toContainEqual({ text: 'Новый раздел', callback_data: `price:client:${id}` })
  vi.resetModules()
  const restarted = await import('../bot/price-menu')
  expect(restarted.buildPriceMenuPage(id, 'client')).toEqual(page)
  restarted.getPriceMenuStore().change({ action: 'delete', id }, 2)
  expect(restarted.buildPriceMenuPage(id, 'client')).toBeUndefined()
})

it('shares the saved welcome between the web API and Telegram across a restart', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-welcome-api-test-'))
  vi.stubEnv('PRICE_MENU_FILE', path.join(dir, 'menu.json'))
  vi.doMock('../lib/prisma', () => ({ prisma: {} }))
  try {
    async function openApp() {
      const menu = await import('../bot/price-menu')
      const { adminApiRouter } = await import('../api/admin')
      const router = adminApiRouter()
      async function request(method: 'get' | 'put', body?: unknown) {
        const route = router.stack.find(layer => layer.route?.path === '/settings/bot-welcome'
          && layer.route.stack.some(handler => handler.method === method))?.route
        if (!route) throw new Error(`Missing ${method.toUpperCase()} /settings/bot-welcome`)
        let status = 200
        let payload: unknown
        const response = {
          status(code: number) { status = code; return this },
          json(value: unknown) { payload = value },
        }
        // Authentication belongs to router middleware; exercise the real endpoint and file store.
        await route.stack.at(-1)!.handle({ body } as never, response as never, () => {})
        return { status, payload }
      }
      return { menu, request }
    }

    const first = await openApp()
    expect(await first.request('get')).toEqual({ status: 200, payload: { text: first.menu.DEFAULT_CLIENT_WELCOME_TEXT, revision: 0 } })
    const webText = 'Привет из веб-панели 👋\n\nТехника в наличии'
    expect(await first.request('put', { text: webText, revision: 0 })).toEqual({ status: 200, payload: { text: webText, revision: 1 } })
    expect(first.menu.buildClientWelcome().text).toBe(webText)

    vi.resetModules()
    const restarted = await openApp()
    expect(restarted.menu.buildClientWelcome().text).toBe(webText)
    expect(await restarted.request('get')).toEqual({ status: 200, payload: { text: webText, revision: 1 } })

    const botText = 'Новое приветствие из Telegram'
    restarted.menu.getPriceMenuStore().change({ action: 'welcome', id: 'root', value: botText }, 1)
    const current = { text: botText, revision: 2 }
    expect(await restarted.request('get')).toEqual({ status: 200, payload: current })
    expect(await restarted.request('put', { text: 'Устаревший черновик', revision: 1 })).toEqual({ status: 409, payload: current })
    for (const body of [null, { text: '  ', revision: 2 }, { text: 'x'.repeat(4097), revision: 2 }, { text: 'x', revision: -1 }]) {
      expect((await restarted.request('put', body)).status).toBe(422)
    }
    expect(await restarted.request('get')).toEqual({ status: 200, payload: current })
    expect(restarted.menu.buildClientWelcome().text).toBe(botText)
  } finally { vi.doUnmock('../lib/prisma') }
})
