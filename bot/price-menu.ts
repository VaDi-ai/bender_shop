import type { Telegraf, Telegram } from 'telegraf'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from 'telegraf/types'

export type PriceHomeVariant = 'client' | 'quick'
export type PriceMenuPage = { text: string; reply_markup: InlineKeyboardMarkup }
/** Первый ответ + продолжения длинного текста раздела отдельными сообщениями. */
export type PriceMenuRender = { first: PriceMenuPage; rest: string[] }
import path from 'node:path'
import { PriceMenuStore, type PriceNode, TELEGRAM_TEXT_LIMIT } from './price-menu-store'
import { PriceMenuViews } from './price-menu-views'

export const WELCOME_NODE = 'welcome'

export const PRICE_MENU_NODES: Record<string, PriceNode> = {
  root: { title: 'Каталог Bender Shop', parent: 'home', children: [
    'info', 'order', 'apple', 'samsung', 'dyson', 'cameras', 'headphones',
    'xiaomi', 'one_plus', 'google_pixel', 'honor_huawei', 'gaming_vr',
    'vacuum_cleaners', 'tv', 'accessories',
  ] },
  info: { title: 'Основная информация', parent: 'root', text: 'Барклая 8, ТЦ Горбушка, Павильон 202\nЕжедневно с 11:00 до 20:00' },
  order: { title: 'Оформить заказ у менеджера', parent: 'root', text: 'Для оформления заказа напишите @BenderManager.' },
  apple: { title: 'Apple', parent: 'root', children: [
    'iphone_18_pro', 'iphone_17_pro', 'iphone_17_air', 'iphone_13_16',
    'airpods', 'apple_watch', 'ipad', 'macbook_air', 'macbook_pro', 'mac_studio_mini',
  ] },
  iphone_18_pro: { title: 'iPhone 18 Pro / Pro Max', parent: 'apple' },
  iphone_17_pro: { title: 'iPhone 17 Pro / Pro Max', parent: 'apple' },
  iphone_17_air: { title: 'iPhone 17 / Air', parent: 'apple' },
  iphone_13_16: { title: 'iPhone 13–16', parent: 'apple' },
  airpods: { title: 'AirPods', parent: 'apple' },
  apple_watch: { title: 'Apple Watch', parent: 'apple' },
  ipad: { title: 'iPad', parent: 'apple' },
  macbook_air: { title: 'MacBook Air', parent: 'apple' },
  macbook_pro: { title: 'MacBook Pro', parent: 'apple' },
  mac_studio_mini: { title: 'Mac Studio / Mini', parent: 'apple' },
  samsung: { title: 'Samsung', parent: 'root', children: ['galaxy_a', 'galaxy_s', 'galaxy_z', 'samsung_tablets'] },
  galaxy_a: { title: 'Galaxy A', parent: 'samsung' },
  galaxy_s: { title: 'Galaxy S', parent: 'samsung' },
  galaxy_z: { title: 'Galaxy Z', parent: 'samsung' },
  samsung_tablets: { title: 'Планшеты', parent: 'samsung' },
  dyson: { title: 'Dyson', parent: 'root' },
  cameras: { title: 'Камеры', parent: 'root' },
  headphones: { title: 'Наушники', parent: 'root' },
  xiaomi: { title: 'Xiaomi', parent: 'root' },
  one_plus: { title: 'One Plus', parent: 'root' },
  google_pixel: { title: 'Google Pixel', parent: 'root' },
  honor_huawei: { title: 'Honor/Huawei', parent: 'root' },
  gaming_vr: { title: 'Игровые консоли/VR', parent: 'root' },
  vacuum_cleaners: { title: 'Пылесосы', parent: 'root' },
  tv: { title: 'Телевизоры', parent: 'root' },
  accessories: { title: 'Аксессуары', parent: 'root' },
}

export const DEFAULT_CLIENT_WELCOME_TEXT = [
  'Привет! 👋 Добро пожаловать в Bender Shop!',
  '',
  '🛍 У нас можно купить технику по лучшим ценам — iPhone, MacBook, PlayStation, Dyson и многое другое.',
  '',
  '📍 Мы работаем:',
  '   Барклая 8, ТЦ Горбушка, Павильон 202',
  '   ⏰ Ежедневно с 11:00 до 20:00',
  '',
  '💬 Напишите что вас интересует — ответим быстро!',
  'Актуальные цены — по кнопке «ПРАЙС» ниже.',
].join('\n')

export function getClientWelcomeText(store: PriceMenuStore = getPriceMenuStore()): string {
  return store.snapshot().welcomeText ?? DEFAULT_CLIENT_WELCOME_TEXT
}

export function buildClientWelcome(): PriceMenuPage {
  const text = getClientWelcomeText()
  return { text, reply_markup: { inline_keyboard: [
    [{ text: 'ПРАЙС', callback_data: 'price:client:root' }],
  ] } }
}

export function buildQuickEntry(shopUrl: string, adminUrl: string): PriceMenuPage {
  return { text: 'Быстрый вход:', reply_markup: { inline_keyboard: [
    [
      { text: '🛍 Открыть магазин', web_app: { url: shopUrl } },
      { text: '🛠 Админка', web_app: { url: adminUrl } },
    ],
    [{ text: 'ПРАЙС', callback_data: 'price:quick:root' }],
    [{ text: '✏️ Управление прайсом', callback_data: 'pm:view:root' }],
  ] } }
}

let store: PriceMenuStore | undefined
export function getPriceMenuStore(): PriceMenuStore {
  if (!store) {
    const file = process.env.PRICE_MENU_FILE || (process.env.PHOTOS_DIR
      ? path.join(process.env.PHOTOS_DIR, '.bender-price-menu', 'menu.json') : undefined)
    store = new PriceMenuStore(file, PRICE_MENU_NODES)
  }
  return store
}

let views: PriceMenuViews | undefined
/** Реестр сообщений прайса, уже отправленных покупателям. */
export function getPriceMenuViews(): PriceMenuViews {
  if (!views) {
    const menuFile = process.env.PRICE_MENU_FILE || (process.env.PHOTOS_DIR
      ? path.join(process.env.PHOTOS_DIR, '.bender-price-menu', 'menu.json') : undefined)
    const file = process.env.PRICE_MENU_VIEWS_FILE
      ?? (menuFile ? path.join(path.dirname(menuFile), 'views.json') : undefined)
    views = new PriceMenuViews(file)
  }
  return views
}

const MANAGER_URL = 'https://t.me/BenderManager'
const ORDER_LABEL = 'Оформить заказ у менеджера'

/** Делит текст на части не длиннее limit, не разрывая строки по возможности. */
export function splitPriceText(text: string, limit: number): string[] {
  if (limit <= 0) return [text]
  const chunks: string[] = []
  let current = ''
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    // Перенос строки остаётся в тексте: части складываются обратно без потерь.
    const piece = i === lines.length - 1 ? lines[i]! : `${lines[i]!}\n`
    if (piece.length > limit) {
      if (current) { chunks.push(current); current = '' }
      let rest = piece
      while (rest.length > limit) { chunks.push(rest.slice(0, limit)); rest = rest.slice(limit) }
      current = rest
      continue
    }
    if (current.length + piece.length > limit) { chunks.push(current); current = '' }
    current += piece
  }
  if (current) chunks.push(current)
  return chunks.length ? chunks : ['']
}

/** Заголовок раздела сравниваем без регистра, лишних пробелов и хвостовой точки. */
function normalizeHeading(value: string): string {
  return value
    .toLowerCase()
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:\s]+$/, '')
}

/**
 * Заголовок текста повторяет название раздела? Проверяем четыре близких случая:
 * то же самое, укороченную запись, название с уточнением через «/» и хвост названия.
 * Позиции с ценами и подзаголовки блоков под правило не попадают.
 */
function repeatsHeading(heading: string, section: string): boolean {
  if (heading === section) return true
  // «iPhone 18 Pro» в разделе «iPhone 18 Pro / Pro Max».
  if (heading.length >= 4 && section.startsWith(heading)
    && /^[ /:·-]/.test(section.slice(heading.length))) return true
  // «Xiaomi / Redmi» в разделе «Xiaomi»: уточнение через разделитель, без цифр.
  if (heading.startsWith(section) && /^[ /:·-]/.test(heading.slice(section.length))
    && !/\d/.test(heading) && /[/-]/.test(heading.slice(section.length))) return true
  // «СТАЙЛЕРЫ» в разделе «Dyson Стайлеры».
  if (heading.length >= 4 && section.endsWith(heading)
    && /[ /:·-]$/.test(section.slice(0, section.length - heading.length))) return true
  return false
}

/**
 * Название раздела уже показано заголовком сообщения. Если текст раздела
 * начинается с него же — не показываем название второй раз.
 */
export function stripRepeatedHeading(title: string, text: string): string {
  const lines = text.split('\n')
  const index = lines.findIndex(line => line.trim().length > 0)
  if (index < 0) return text
  const heading = normalizeHeading(lines[index]!)
  const section = normalizeHeading(title)
  if (!heading || !section || !repeatsHeading(heading, section)) return text
  let rest = lines.slice(index + 1)
  while (rest.length > 0 && rest[0]!.trim().length === 0) rest = rest.slice(1)
  // Текст состоит только из заголовка — показываем как есть.
  if (rest.join('').trim().length === 0) return text
  return rest.join('\n')
}

export function buildPriceMenuRender(nodeId: string, home: PriceHomeVariant): PriceMenuRender | undefined {
  const nodes = getPriceMenuStore().snapshot().nodes
  if (!Object.prototype.hasOwnProperty.call(nodes, nodeId)) return undefined
  const node = nodes[nodeId]!
  const rows: InlineKeyboardButton[][] = (node.children ?? []).map((childId) => [
    childId === 'order'
      ? { text: nodes[childId]!.title === 'Оформить заказ' ? ORDER_LABEL : nodes[childId]!.title, url: MANAGER_URL }
      : { text: nodes[childId]!.title, callback_data: `price:${home}:${childId}` },
  ])
  // Keep earlier order callbacks usable, including menus saved before the manager link.
  if (nodeId === 'order') rows.push([{ text: ORDER_LABEL, url: MANAGER_URL }])
  rows.push([{ text: 'Назад', callback_data: `price:${home}:${node.parent}` }])
  const text = nodeId === 'order' && node.text === 'Для заказа откройте магазин в главном меню или напишите менеджеру.'
    ? 'Для оформления заказа напишите @BenderManager.' : node.text
  const body = stripRepeatedHeading(node.title, text ?? (node.children?.length ? 'Выберите раздел:' : 'Прайс скоро появится.'))
  const header = `${node.title}\n\n`
  const parts = splitPriceText(body, Math.max(1, TELEGRAM_TEXT_LIMIT - header.length))
  return {
    first: { text: header + parts[0]!, reply_markup: { inline_keyboard: rows } },
    rest: parts.slice(1),
  }
}

/** Один ответ раздела — как раньше; длинный текст требует buildPriceMenuRender. */
export function buildPriceMenuPage(nodeId: string, home: PriceHomeVariant): PriceMenuPage | undefined {
  return buildPriceMenuRender(nodeId, home)?.first
}

export function buildClientWelcomeRender(): PriceMenuRender {
  const text = getClientWelcomeText()
  const parts = splitPriceText(text, TELEGRAM_TEXT_LIMIT)
  return {
    first: { text: parts[0]!, reply_markup: { inline_keyboard: [[{ text: 'ПРАЙС', callback_data: 'price:client:root' }]] } },
    rest: parts.slice(1),
  }
}

function messageIdOf(result: unknown): number | undefined {
  const id = (result as { message_id?: number } | undefined)?.message_id
  return typeof id === 'number' ? id : undefined
}

/** Запоминает, что покупателю показано в этом сообщении: раздел, кнопки, продолжения. */
export function recordPriceMessage(
  chatId: number,
  messageId: number,
  nodeId: string,
  home: PriceHomeVariant,
  extraIds: number[] = [],
  staleIds: number[] = [],
  sentAt: Record<string, number> = {},
): void {
  try { getPriceMenuViews().record(chatId, messageId, { messageId, nodeId, home, extraIds, staleIds, sentAt }) }
  catch { /* реестр не критичен для показа текста */ }
}

type TelegramFailure = { response?: { error_code?: number; description?: string } }

/** Сообщения не существует: покупатель удалил его сам. */
function isMissingMessage(error: unknown): boolean {
  const response = (error as TelegramFailure)?.response
  return response?.error_code === 400 && /not found/i.test(response.description ?? '')
}

/** Telegram отказал в удалении: сообщение старше 48 часов, убрать его уже нельзя. */
function isTooOldToDelete(error: unknown): boolean {
  const response = (error as TelegramFailure)?.response
  return response?.error_code === 400 && /can't be deleted|cannot be deleted/i.test(response.description ?? '')
}

/** Telegram отвечает так, когда сообщение уже показывает этот же текст: отказа нет. */
function isNotModified(error: unknown): boolean {
  const response = (error as TelegramFailure)?.response
  return response?.error_code === 400 && /not modified/i.test(response.description ?? '')
}

/** Итог обновления ранее отправленных сообщений. */
export type PriceRefreshResult = {
  updated: number
  partial: number
  /** Главное сообщение переписать не удалось: покупатель видит прежний текст раздела. */
  mainFailed: number
  stale: number
  tooOld: number
  cleared: number
}

type ContinuationSync = {
  extraIds: number[]
  staleIds: number[]
  sentAt: Record<string, number>
  failed: number
  tooOld: number
  cleared: number
}

/**
 * Чем переписываем сообщение, которое Telegram не даёт удалить.
 * Пустой текст Telegram не принимает: сообщение должно содержать хотя бы один
 * видимый символ, поэтому невидимые варианты пробуются по очереди.
 */
export const BLANK_MESSAGE_CANDIDATES = ['\u3164', '\u200B']

/** Очищает сообщение, которое нельзя удалить, чтобы покупатель не видел старый текст. */
async function clearMessage(telegram: Telegram, chatId: number, messageId: number): Promise<boolean> {
  for (const blank of BLANK_MESSAGE_CANDIDATES) {
    try {
      await telegram.editMessageText(chatId, messageId, undefined, blank)
      return true
    } catch (error) {
      // Сообщение уже очищено прошлой правкой — это не отказ.
      if (isNotModified(error)) return true
    }
  }
  return false
}

/**
 * Приводит сообщения-продолжения к текущему тексту раздела.
 * Существующие сообщения переписываются на месте: покупатель не получает новых
 * уведомлений и не видит дубликатов. Сообщения, которые убрать не удалось,
 * не теряются — их идентификаторы остаются в реестре, удаление повторяется.
 */
async function syncContinuations(
  telegram: Telegram,
  chatId: number,
  chunks: string[],
  existingIds: number[],
  staleIds: number[],
  sentAt: Record<string, number>,
  now: number = Date.now(),
): Promise<ContinuationSync> {
  const extraIds: number[] = []
  const stale: number[] = []
  const nextSentAt: Record<string, number> = {}
  let failed = 0
  let tooOld = 0
  let cleared = 0

  // Переписанное на месте сообщение не молодеет: время его отправки остаётся прежним.
  const keep = (id: number): void => {
    const at = sentAt[id]
    if (at !== undefined) nextSentAt[id] = at
  }
  const drop = async (id: number): Promise<void> => {
    try { await telegram.deleteMessage(chatId, id) }
    catch (error) {
      if (isMissingMessage(error)) return
      stale.push(id)
      keep(id)
      failed++
      if (isTooOldToDelete(error)) {
        tooOld++
        // Убрать такое сообщение уже нельзя: переписываем его, чтобы покупатель не видел старые цены.
        if (await clearMessage(telegram, chatId, id)) cleared++
      }
    }
  }
  const send = async (chunk: string): Promise<void> => {
    try {
      const id = messageIdOf(await telegram.sendMessage(chatId, chunk))
      if (id !== undefined) { extraIds.push(id); nextSentAt[id] = now }
      else failed++
    } catch { failed++ }
  }

  const total = Math.max(chunks.length, existingIds.length)
  let resendFrom = -1
  for (let index = 0; index < total; index++) {
    const chunk = chunks[index]
    const existing = existingIds[index]
    if (chunk === undefined) {
      if (existing !== undefined) await drop(existing)
      continue
    }
    if (existing === undefined) { resendFrom = index; break }
    try {
      await telegram.editMessageText(chatId, existing, undefined, chunk)
      extraIds.push(existing)
      keep(existing)
    } catch (error) {
      if (isMissingMessage(error)) { resendFrom = index; break }
      // Правка не прошла: сообщение остаётся прежним, но бот о нём знает.
      extraIds.push(existing)
      keep(existing)
      failed++
    }
  }
  if (resendFrom >= 0) {
    // Ниже по чату порядок уже не восстановить: старые убираем, новые отправляем по порядку.
    for (let i = resendFrom; i < existingIds.length; i++) {
      const id = existingIds[i]
      if (id !== undefined) await drop(id)
    }
    for (let i = resendFrom; i < chunks.length; i++) await send(chunks[i]!)
  }
  for (const id of staleIds) await drop(id)

  return { extraIds, staleIds: stale, sentAt: nextSentAt, failed, tooOld, cleared }
}

/**
 * Обновляет ранее отправленные сообщения прайса, в которых показывался раздел.
 * Без этого правка раздела оставалась бы только у того, кто открыл его заново.
 */
export async function refreshPriceMessages(telegram: Telegram, nodeIds: string[]): Promise<PriceRefreshResult> {
  const registry = getPriceMenuViews()
  const result: PriceRefreshResult = { updated: 0, partial: 0, mainFailed: 0, stale: 0, tooOld: 0, cleared: 0 }
  for (const { chatId, messageId, view } of registry.list()) {
    if (!nodeIds.includes(view.nodeId)) continue
    const render = view.nodeId === WELCOME_NODE
      ? buildClientWelcomeRender()
      : buildPriceMenuRender(view.nodeId, view.home)
    if (!render) continue
    let mainFailed = false
    try {
      await telegram.editMessageText(chatId, messageId, undefined, render.first.text, {
        reply_markup: render.first.reply_markup,
      })
    } catch (error) {
      if (isMissingMessage(error)) {
        // Покупатель удалил сообщение: убираем продолжения и забываем запись.
        const remaining: number[] = []
        for (const id of [...view.extraIds, ...view.staleIds]) {
          try { await telegram.deleteMessage(chatId, id) }
          catch (deleteError) { if (!isMissingMessage(deleteError)) remaining.push(id) }
        }
        if (remaining.length) {
          const remainingSentAt: Record<string, number> = {}
          for (const id of remaining) {
            const at = view.sentAt[id]
            if (at !== undefined) remainingSentAt[id] = at
          }
          registry.record(chatId, messageId, {
            messageId, nodeId: view.nodeId, home: view.home,
            extraIds: [], staleIds: remaining, sentAt: remainingSentAt,
          })
        } else registry.forget(chatId, messageId)
        continue
      }
      // Главное сообщение уже показывает текущий текст — отказа нет, идём к продолжениям.
      // Любой другой отказ не глушится: просмотр не пропускается целиком, продолжения приводим
      // к текущему тексту, а администратор узнаёт, что главное сообщение осталось прежним.
      if (!isNotModified(error)) mainFailed = true
    }
    const sync = await syncContinuations(telegram, chatId, render.rest, view.extraIds, view.staleIds, view.sentAt)
    registry.record(chatId, messageId, {
      messageId, nodeId: view.nodeId, home: view.home,
      extraIds: sync.extraIds, staleIds: sync.staleIds, sentAt: sync.sentAt,
    })
    result.stale += sync.staleIds.length
    result.tooOld += sync.tooOld
    result.cleared += sync.cleared
    if (mainFailed) result.mainFailed++
    if (sync.failed > 0 || mainFailed) result.partial++
    else result.updated++
  }
  return result
}


/**
 * Сколько живут сообщения-продолжения прайса.
 * Telegram не даёт удалить сообщение старше 48 часов, поэтому продолжения убираются
 * заранее: старых цен у покупателя не остаётся, он открывает прайс заново.
 */
export const CONTINUATION_TTL_MS = 24 * 60 * 60 * 1000

/** Итог уборки сообщений-продолжений по возрасту. */
export type PriceSweepResult = { views: number; deleted: number; failed: number; cleared: number }

/**
 * Убирает сообщения-продолжения, которые живут дольше CONTINUATION_TTL_MS.
 * Уборка идёт по всему просмотру: устарело самое старое продолжение — убираются все,
 * чтобы покупатель не видел середину списка. Главное сообщение с кнопками не трогается.
 * Сообщение без метки времени датировать нечем — оно считается устаревшим.
 */
export async function sweepAgedContinuations(telegram: Telegram, now: number = Date.now()): Promise<PriceSweepResult> {
  const registry = getPriceMenuViews()
  const result: PriceSweepResult = { views: 0, deleted: 0, failed: 0, cleared: 0 }
  for (const { chatId, messageId, view } of registry.list()) {
    const ids = [...view.extraIds, ...view.staleIds]
    if (!ids.length) continue
    const oldest = Math.min(...ids.map(id => view.sentAt[id] ?? 0))
    if (now - oldest < CONTINUATION_TTL_MS) continue
    result.views++
    const remaining: number[] = []
    const remainingSentAt: Record<string, number> = {}
    for (const id of ids) {
      try {
        await telegram.deleteMessage(chatId, id)
        result.deleted++
      } catch (error) {
        if (isMissingMessage(error)) continue
        result.failed++
        // Убрать нельзя: пробуем очистить, чтобы покупатель не видел старые цены.
        if (isTooOldToDelete(error) && await clearMessage(telegram, chatId, id)) { result.cleared++; continue }
        remaining.push(id)
        const at = view.sentAt[id]
        if (at !== undefined) remainingSentAt[id] = at
      }
    }
    registry.record(chatId, messageId, {
      messageId, nodeId: view.nodeId, home: view.home,
      extraIds: [], staleIds: remaining, sentAt: remainingSentAt,
    })
  }
  return result
}

/** Отправляет раздел покупателю: первый ответ с кнопками + продолжения длинного текста. */
export async function sendPriceMenu(telegram: Telegram, chatId: number, nodeId: string, home: PriceHomeVariant): Promise<void> {
  const render = buildPriceMenuRender(nodeId, home)
  if (!render) return
  const sent = await telegram.sendMessage(chatId, render.first.text, { reply_markup: render.first.reply_markup })
  const messageId = messageIdOf(sent)
  const extraIds: number[] = []
  const sentAt: Record<string, number> = {}
  const now = Date.now()
  for (const chunk of render.rest) {
    try {
      const extra = await telegram.sendMessage(chatId, chunk)
      const id = messageIdOf(extra)
      if (id !== undefined) { extraIds.push(id); sentAt[id] = now }
    } catch { /* покупатель мог заблокировать бота */ }
  }
  if (messageId !== undefined) recordPriceMessage(chatId, messageId, nodeId, home, extraIds, [], sentAt)
}

/** Приветствие покупателя с кнопкой ПРАЙС. */
export async function sendClientWelcome(telegram: Telegram, chatId: number): Promise<void> {
  const render = buildClientWelcomeRender()
  const sent = await telegram.sendMessage(chatId, render.first.text, { reply_markup: render.first.reply_markup })
  const messageId = messageIdOf(sent)
  const extraIds: number[] = []
  const sentAt: Record<string, number> = {}
  const now = Date.now()
  for (const chunk of render.rest) {
    try {
      const extra = await telegram.sendMessage(chatId, chunk)
      const id = messageIdOf(extra)
      if (id !== undefined) { extraIds.push(id); sentAt[id] = now }
    } catch { /* ignore */ }
  }
  if (messageId !== undefined) recordPriceMessage(chatId, messageId, WELCOME_NODE, 'client', extraIds, [], sentAt)
}

export function registerPriceMenuHandlers(bot: Telegraf, getQuickHome?: (userId: number) => PriceMenuPage | Promise<PriceMenuPage>): void {
  bot.on('callback_query', async (ctx, next) => {
    const query = ctx.callbackQuery
    if (!('data' in query) || !query.data.startsWith('price:')) return next()
    const match = /^price:(client|quick):([a-z0-9_]+)$/.exec(query.data)
    const msg = query.message
    // Never edit channel posts, forwarded messages, or inaccessible messages.
    if (!match || !msg || msg.date === 0 || !('text' in msg) || typeof msg.text !== 'string'
      || 'forward_origin' in msg || msg.chat.type !== 'private'
      || msg.from?.id !== ctx.botInfo.id || !msg.from.is_bot) {
      await ctx.answerCbQuery()
      return
    }
    const home = match[1] as PriceHomeVariant
    const nodeId = match[2]!
    let render: PriceMenuRender | undefined
    if (nodeId === 'home') {
      if (home === 'client') render = buildClientWelcomeRender()
      else {
        const quick = await getQuickHome?.(ctx.from.id)
        if (quick) render = { first: quick, rest: splitPriceText(quick.text, TELEGRAM_TEXT_LIMIT).slice(1) }
      }
    } else {
      render = buildPriceMenuRender(nodeId, home) ?? buildPriceMenuRender('root', home)
    }
    await ctx.answerCbQuery()
    if (!render) return
    const registry = getPriceMenuViews()
    const previous = registry.get(msg.chat.id, msg.message_id)
    try {
      await ctx.telegram.editMessageText(msg.chat.id, msg.message_id, undefined, render.first.text, {
        reply_markup: render.first.reply_markup,
      })
    } catch (error) {
      // Сообщение уже показывает этот текст: отказа нет — продолжения всё равно приводим к текущему.
      if (!isNotModified(error)) throw error
    }
    // Продолжения длинного текста: прежние переписываем на месте, лишние убираем.
    const sync = await syncContinuations(
      ctx.telegram, msg.chat.id, render.rest,
      previous?.extraIds ?? [], previous?.staleIds ?? [], previous?.sentAt ?? {},
    )
    recordPriceMessage(
      msg.chat.id, msg.message_id, nodeId === 'home' ? WELCOME_NODE : nodeId, home,
      sync.extraIds, sync.staleIds, sync.sentAt,
    )
  })
}
