/**
 * Админ-API (ADMIN-DESIGN §2, Этап 1 / PR-2).
 *
 * Auth: x-telegram-init-data (та же подпись, что у Кабинета) + запись в AdminUser
 * (isActive). env ADMIN_IDS роуты НЕ гейтит — только сидирует AdminUser при старте.
 *
 * Отказоустойчивость (ADMIN-DESIGN §10.5): в окно, когда сид ещё не добежал
 * (таблица пуста) — 403; БД недоступна — 503. Никаких 500 со стектрейсом.
 *
 * Роли: owner — всё; manager — без системного раздела и вне-коридорных
 * применений цен (гейт закладывается здесь, использоваться начнёт с PR-7).
 */
import crypto from 'crypto'
import express, { Router, Request, Response, NextFunction } from 'express'
import type { Telegraf } from 'telegraf'
import rateLimit from 'express-rate-limit'
import { prisma } from '../lib/prisma'
import { Prisma } from '../generated/prisma/client'
import { log } from '../lib/logger'
import { logSecurityEvent } from '../lib/security-log'
import { validateTelegramWebApp } from '../lib/telegram-webapp-auth'
import { logAdminAction } from '../lib/audit'
import { validateSupplierInput, supplierDelta } from '../lib/supplier-validation'
import { MAX_INPUT_TEXT } from '../bot/price-menu-store'

export type AdminRole = 'owner' | 'manager'

export interface AdminContext {
  telegramId: string
  name: string | null
  role: AdminRole
}

/** req.admin после requireAdmin */
export interface AdminRequest extends Request {
  admin?: AdminContext
}

export function requireAdmin(minRole?: 'owner') {
  return async function (req: AdminRequest, res: Response, next: NextFunction): Promise<void> {
    const initData = req.headers['x-telegram-init-data'] as string | undefined
    if (!initData) {
      res.status(401).json({ error: 'Требуется авторизация Telegram' })
      return
    }
    const { valid, userId } = validateTelegramWebApp(initData)
    if (!valid || !userId) {
      // admin_invalid_signature — не-critical: сканер с мусорным заголовком
      // не будит админов (§ hardening 1а); витринное событие осталось critical.
      logSecurityEvent('admin_invalid_signature', { ip: req.ip, scope: 'admin_api' })
      res.status(401).json({ error: 'Неверная подпись Telegram' })
      return
    }

    let admin: { telegramId: string; name: string | null; role: string } | null
    try {
      admin = await prisma.adminUser.findUnique({
        where: { telegramId: String(userId) },
        select: { telegramId: true, name: true, role: true, isActive: true },
      }).then(a => (a && a.isActive ? a : null))
    } catch (e) {
      // Деградация, не краш: БД моргнула — админка отвечает 503, витрину не трогаем.
      log.error('Admin auth DB error', { error: e instanceof Error ? e.message : String(e) })
      res.status(503).json({ error: 'База данных недоступна, попробуйте позже' })
      return
    }

    if (!admin) {
      // Сюда же попадает окно незавершённого сида после рестарта — это deny, не ошибка.
      logSecurityEvent('admin_access_denied', { ip: req.ip, telegramId: String(userId) })
      res.status(403).json({ error: 'Нет доступа к админке' })
      return
    }
    if (minRole === 'owner' && admin.role !== 'owner') {
      logSecurityEvent('admin_role_denied', { ip: req.ip, telegramId: admin.telegramId, role: admin.role })
      res.status(403).json({ error: 'Недостаточно прав (нужна роль owner)' })
      return
    }

    req.admin = { telegramId: admin.telegramId, name: admin.name, role: admin.role as AdminRole }
    next()
  }
}

// ─── Дашборд «Что сегодня»: границы суток по МСК (магазин живёт в МСК) ────────

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000

export function mskDayStart(now: Date, daysAgo = 0): Date {
  const msk = new Date(now.getTime() + MSK_OFFSET_MS)
  const dayStartMsk = Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate() - daysAgo)
  return new Date(dayStartMsk - MSK_OFFSET_MS)
}

export async function dashboard(req: AdminRequest, res: Response): Promise<void> {
  const now = new Date()
  const today = mskDayStart(now)
  const yesterday = mskDayStart(now, 1)

  const [ordersToday, ordersYesterday, lastSync, rates] = await Promise.all([
    prisma.order.aggregate({
      where: { createdAt: { gte: today } },
      _count: true, _sum: { totalAmount: true },
    }),
    prisma.order.aggregate({
      where: { createdAt: { gte: yesterday, lt: today } },
      _count: true, _sum: { totalAmount: true },
    }),
    prisma.syncRun.findFirst({ orderBy: { startedAt: 'desc' } }),
    // Информер курса USD (read-only): данные уже посчитаны getSavedRates,
    // обновляются существующим ежедневным кроном 10:00 МСК (bot/index.ts)
    import('../lib/currency').then(m => m.getSavedRates()).catch(() => []),
  ])
  const usd = rates.find(r => r.currency === 'USD') ?? null

  // Решение владельца (hardening №2): выручка — только owner; счётчики
  // заказов и статус синка — всем активным админам. Manager получает null.
  const showRevenue = req.admin?.role === 'owner'

  res.json({
    orders: {
      today: { count: ordersToday._count, revenue: showRevenue ? Number(ordersToday._sum.totalAmount ?? 0) : null },
      yesterday: { count: ordersYesterday._count, revenue: showRevenue ? Number(ordersYesterday._sum.totalAmount ?? 0) : null },
    },
    // null, пока PR-4 не начнёт заполнять SyncRun — UI показывает «нет данных»
    lastSync: lastSync && {
      startedAt: lastSync.startedAt,
      finishedAt: lastSync.finishedAt,
      ok: lastSync.ok,
      trigger: lastSync.trigger,
      errors: lastSync.errors,
    },
    // Курс ЦБ — публичная величина, показываем обеим ролям
    usd: usd && {
      rate: usd.newRate,
      previousRate: usd.previousRate,
      changePercent: usd.changePercent,
      direction: usd.direction,
    },
  })
}

// ─── Поставщики (Этап 1 / PR-5) ───────────────────────────────────────────────
//
// Утверждено владельцем: create/update — owner+manager; deactivate/activate —
// owner-only; жёсткого DELETE нет как класса (Cascade снёс бы историю цен).
// chatId сервер ВСЕГДА генерит сам (web:<uuid>) — привязка к реальному чату
// делается из бота; матчер входящих прайсов сравнивает числовой Telegram
// chat.id и на web:<uuid> не сматчится никогда.

const SUPPLIER_SELECT = {
  id: true, name: true, markup: true, priceTtlDays: true, notes: true,
  isActive: true, chatId: true, chatType: true, lastPriceAt: true, createdAt: true,
} as const

function isUniqueConflict(e: unknown): string | null {
  const err = e as { code?: string; meta?: { target?: string[] } }
  if (err?.code !== 'P2002') return null
  return err.meta?.target?.[0] ?? 'name'
}

export async function listSuppliers(req: AdminRequest, res: Response): Promise<void> {
  const includeInactive = String(req.query.includeInactive ?? '') === '1'
  const suppliers = await prisma.supplier.findMany({
    where: includeInactive ? {} : { isActive: true },
    orderBy: { name: 'asc' },
    select: SUPPLIER_SELECT,
  })
  res.json(suppliers.map(s => ({ ...s, markup: Number(s.markup) })))
}

export async function createSupplier(req: AdminRequest, res: Response): Promise<void> {
  const { errors, data } = validateSupplierInput(req.body ?? {}, { partial: false })
  if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
  try {
    const supplier = await prisma.supplier.create({
      data: {
        name: data.name as string,
        markup: (data.markup as number) ?? 5,
        priceTtlDays: (data.priceTtlDays as number) ?? 3,
        notes: (data.notes as string | null) ?? null,
        // Placeholder до привязки чата из бота; на Telegram chat.id не похож
        chatId: 'web:' + crypto.randomUUID(),
        chatType: 'private',
      },
      select: SUPPLIER_SELECT,
    })
    const admin = req.admin!
    void logAdminAction({ adminTelegramId: admin.telegramId, action: 'create', entity: 'Supplier', entityId: supplier.id, after: data })
    void logSecurityEvent('supplier_created', { name: supplier.name, via: 'web' }, admin.telegramId)
    res.status(201).json({ ...supplier, markup: Number(supplier.markup) })
  } catch (e) {
    const field = isUniqueConflict(e)
    if (field) { res.status(409).json({ error: `Поставщик с таким ${field === 'name' ? 'именем' : field} уже есть`, field }); return }
    throw e
  }
}

// ── Новый поставщик из формы «Загрузить прайс» ───────────────────────────────
// Форма сознательно узкая: только name + «цена свежа, дней» (priceTtlDays).
// Наценки у поставщика в этом флоу нет — розница считается по интервалам
// MarkupRule; markup/notes и прочие ключи → 422, не молчаливый игнор.
export function validateBatchNewSupplier(raw: unknown): {
  errors: Array<{ field: string; message: string }>
  data: { name: string; priceTtlDays: number | null }
} {
  const empty = { name: '', priceTtlDays: null }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { errors: [{ field: 'newSupplier', message: 'Заполните нового поставщика' }], data: empty }
  }
  const body = raw as Record<string, unknown>
  const errors: Array<{ field: string; message: string }> = []
  for (const key of Object.keys(body)) {
    if (key !== 'name' && key !== 'priceTtlDays') errors.push({ field: key, message: 'Поле не задаётся при загрузке прайса' })
  }
  const input: Record<string, unknown> = { name: body.name }
  if (body.priceTtlDays !== undefined && body.priceTtlDays !== null && body.priceTtlDays !== '') input.priceTtlDays = body.priceTtlDays
  const base = validateSupplierInput(input, { partial: false })
  errors.push(...base.errors)
  if (errors.length) return { errors, data: empty }
  return { errors: [], data: { name: base.data.name as string, priceTtlDays: (base.data.priceTtlDays as number | undefined) ?? null } }
}

export async function updateSupplier(req: AdminRequest, res: Response): Promise<void> {
  const id = parseInt(String(req.params.id), 10)
  if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
  const { errors, data } = validateSupplierInput(req.body ?? {}, { partial: true })
  if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
  if (!Object.keys(data).length) { res.status(422).json({ error: 'validation', fields: [{ field: 'body', message: 'Нет полей для изменения' }] }); return }

  const existing = await prisma.supplier.findUnique({ where: { id }, select: SUPPLIER_SELECT })
  if (!existing) { res.status(404).json({ error: 'Поставщик не найден' }); return }

  try {
    const updated = await prisma.supplier.update({ where: { id }, data, select: SUPPLIER_SELECT })
    const admin = req.admin!
    const { before, after } = supplierDelta(existing as unknown as Record<string, unknown>, data)
    if (Object.keys(after).length) {
      void logAdminAction({ adminTelegramId: admin.telegramId, action: 'update', entity: 'Supplier', entityId: id, before, after })
      void logSecurityEvent('supplier_updated', { name: updated.name, fields: Object.keys(after), via: 'web' }, admin.telegramId)
      if ('markup' in after) {
        void logSecurityEvent('supplier_markup_changed', { name: updated.name, from: before.markup, to: after.markup, via: 'web' }, admin.telegramId)
      }
    }
    res.json({ ...updated, markup: Number(updated.markup) })
  } catch (e) {
    const field = isUniqueConflict(e)
    if (field) { res.status(409).json({ error: `Поставщик с таким ${field === 'name' ? 'именем' : field} уже есть`, field }); return }
    throw e
  }
}

export function setSupplierActive(active: boolean) {
  return async function (req: AdminRequest, res: Response): Promise<void> {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const existing = await prisma.supplier.findUnique({ where: { id }, select: { id: true, name: true, isActive: true } })
    if (!existing) { res.status(404).json({ error: 'Поставщик не найден' }); return }
    if (existing.isActive === active) { res.json({ ok: true, unchanged: true }); return }
    await prisma.supplier.update({ where: { id }, data: { isActive: active } })
    const admin = req.admin!
    void logAdminAction({
      adminTelegramId: admin.telegramId,
      action: active ? 'activate' : 'deactivate',
      entity: 'Supplier',
      entityId: id,
      before: { isActive: existing.isActive },
      after: { isActive: active },
    })
    void logSecurityEvent('supplier_updated', { name: existing.name, fields: ['isActive'], to: active, via: 'web' }, admin.telegramId)
    res.json({ ok: true })
  }
}

// ─── Правила наценки (Этап 1 / PR-9) ─────────────────────────────────────────
//
// create/update — owner+manager (операционка; AuditLog-дельта + SecurityLog
// markup_rule_changed); enable/disable — owner-only (двигает ВСЕ цены канала
// при пересчёте); жёсткого DELETE нет как класса (как у поставщиков).
// Изменение правил НЕ пересчитывает существующие цены немедленно — влияет на
// следующий синк (path 1) и применение батчей.

const MARKUP_SELECT = { id: true, minCost: true, maxCost: true, mode: true, value: true, channel: true, enabled: true, updatedAt: true } as const

function numRule(r: Record<string, unknown>): Record<string, unknown> {
  return { ...r, minCost: Number(r.minCost), maxCost: r.maxCost === null ? null : Number(r.maxCost), value: Number(r.value) }
}

async function channelRules(channel: string) {
  const rules = await prisma.markupRule.findMany({ where: { channel }, select: MARKUP_SELECT })
  return rules.map(r => ({ id: r.id, minCost: Number(r.minCost), maxCost: r.maxCost === null ? null : Number(r.maxCost), mode: r.mode, value: Number(r.value), enabled: r.enabled }))
}

export async function listMarkupRules(_req: AdminRequest, res: Response): Promise<void> {
  const rules = await prisma.markupRule.findMany({ orderBy: [{ channel: 'asc' }, { minCost: 'asc' }], select: MARKUP_SELECT })
  res.json(rules.map(r => numRule(r as unknown as Record<string, unknown>)))
}

export async function createMarkupRule(req: AdminRequest, res: Response): Promise<void> {
  const { validateMarkupRuleInput, evaluateIntegrityTransition } = await import('../lib/markup-rule-validation')
  const { errors, data } = validateMarkupRuleInput(req.body ?? {}, { partial: false })
  if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
  const channel = (data.channel as string) ?? 'site'
  const integrity = evaluateIntegrityTransition(await channelRules(channel), { data: { ...data, enabled: data.enabled !== false } as never })
  if (integrity.block) { res.status(422).json({ error: `Набор правил канала «${channel}» ломается: ${integrity.error}` }); return }
  const rule = await prisma.markupRule.create({ data: data as never, select: MARKUP_SELECT })
  const admin = req.admin!
  void logAdminAction({ adminTelegramId: admin.telegramId, action: 'create', entity: 'MarkupRule', entityId: rule.id, after: data })
  void logSecurityEvent('markup_rule_changed', { action: 'create', ruleId: rule.id, channel, via: 'web' }, admin.telegramId)
  res.status(201).json({ ...numRule(rule as unknown as Record<string, unknown>), integrityWarning: integrity.warning ?? null })
}

export async function updateMarkupRule(req: AdminRequest, res: Response): Promise<void> {
  const id = parseInt(String(req.params.id), 10)
  if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
  const { validateMarkupRuleInput, evaluateIntegrityTransition } = await import('../lib/markup-rule-validation')
  const { errors, data } = validateMarkupRuleInput(req.body ?? {}, { partial: true })
  if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
  if (!Object.keys(data).length) { res.status(422).json({ error: 'validation', fields: [{ field: 'body', message: 'Нет полей для изменения' }] }); return }
  // enable/disable — только отдельными owner-роутами
  if ('enabled' in data) { res.status(422).json({ error: 'validation', fields: [{ field: 'enabled', message: 'Включение/выключение — отдельной кнопкой (owner)' }] }); return }
  const existing = await prisma.markupRule.findUnique({ where: { id }, select: MARKUP_SELECT })
  if (!existing) { res.status(404).json({ error: 'Правило не найдено' }); return }
  const channel = (data.channel as string) ?? existing.channel
  const integrity = evaluateIntegrityTransition(await channelRules(channel), { id, data: data as never })
  if (integrity.block) { res.status(422).json({ error: `Набор правил канала «${channel}» ломается: ${integrity.error}` }); return }
  const updated = await prisma.markupRule.update({ where: { id }, data: data as never, select: MARKUP_SELECT })
  const admin = req.admin!
  const { supplierDelta } = await import('../lib/supplier-validation')
  const { before, after } = supplierDelta(existing as unknown as Record<string, unknown>, data)
  if (Object.keys(after).length) {
    void logAdminAction({ adminTelegramId: admin.telegramId, action: 'update', entity: 'MarkupRule', entityId: id, before, after })
    void logSecurityEvent('markup_rule_changed', { action: 'update', ruleId: id, fields: Object.keys(after), via: 'web' }, admin.telegramId)
  }
  res.json(numRule(updated as unknown as Record<string, unknown>))
}

export function setMarkupRuleEnabled(enabled: boolean) {
  return async function (req: AdminRequest, res: Response): Promise<void> {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const existing = await prisma.markupRule.findUnique({ where: { id }, select: MARKUP_SELECT })
    if (!existing) { res.status(404).json({ error: 'Правило не найдено' }); return }
    if (existing.enabled === enabled) { res.json({ ok: true, unchanged: true }); return }
    const { evaluateIntegrityTransition } = await import('../lib/markup-rule-validation')
    const integrity = evaluateIntegrityTransition(await channelRules(existing.channel), { id, data: { enabled } })
    if (integrity.block) { res.status(422).json({ error: `Набор правил канала «${existing.channel}» ломается: ${integrity.error}` }); return }
    await prisma.markupRule.update({ where: { id }, data: { enabled } })
    const admin = req.admin!
    void logAdminAction({ adminTelegramId: admin.telegramId, action: enabled ? 'enable' : 'disable', entity: 'MarkupRule', entityId: id, before: { enabled: existing.enabled }, after: { enabled } })
    void logSecurityEvent('markup_rule_changed', { action: enabled ? 'enable' : 'disable', ruleId: id, via: 'web' }, admin.telegramId)
    res.json({ ok: true })
  }
}

/** Сколько строк пикер показывает за раз (остальное — уточнением запроса). */
export const VARIANT_SEARCH_TAKE = 50

/** Столько товаров отдаёт товарный пикер за раз. */
export const PRODUCT_SEARCH_TAKE = 20

/**
 * Сколько строк вычитываем из БД, чтобы отсортировать страницу по имени
 * варианта. Порядок по attributes.fullName в SQL недоступен (JSON-путь), а
 * сортировать только показанные 50 бессмысленно — сортируем осмысленную
 * выборку и режем её. Точное «из скольких» приходит отдельным count().
 */
const VARIANT_SEARCH_SCAN = 300

/** Токены запроса: до 8 слов, пустые отброшены. */
export function variantSearchTokens(q: string): string[] {
  return q.trim().split(/\s+/).filter(Boolean).slice(0, 8)
}

/**
 * Условие поиска вариантов для пикера привязки (/variants) — вынесено чистой
 * функцией, чтобы фильтр архивных был закрыт тестом и его нельзя было потерять.
 *
 * archivedAt: null — из выдачи убраны схлопнутые дубли и варианты товаров-
 * призраков (из-за них пикер двоил одинаковые с виду строки). Живой
 * распроданный вариант архивом НЕ считается и в поиске остаётся: именно на
 * него чаще всего и приходит прайс (находка сквозного QA).
 *
 * Ищем по имени товара, SKU И имени варианта (attributes.fullName). Без
 * fullName пикер был слеп к вариантной оси: у «MacBook Air 15 M5» имя товара —
 * «Macbook Air M5» (размер срезан на разборе), и запрос «MacBook Air 15» не
 * находил НИЧЕГО, а по «Macbook Air M5» первые 20 строк оказывались 13"-ми.
 *
 * Токены соединяются через AND: каждое слово запроса должно найтись хотя бы в
 * одном из трёх полей. Так «macbook air 15 m5» сходится, хотя ни имя товара,
 * ни имя варианта не содержат всю фразу целиком.
 */
export function variantSearchWhere(q: string): Prisma.ProductVariantWhereInput {
  const tokens = variantSearchTokens(q)
  return {
    archivedAt: null,
    AND: tokens.map(t => ({
      OR: [
        { product: { name: { contains: t, mode: 'insensitive' } } },
        { sku: { contains: t, mode: 'insensitive' } },
        { attributes: { path: ['fullName'], string_contains: t, mode: 'insensitive' } },
      ],
    })),
  }
}

/** owner-гейт для отдельных роутов (базовый requireAdmin уже отработал). */
export function ownerOnly(req: AdminRequest, res: Response, next: NextFunction): void {
  if (req.admin?.role !== 'owner') {
    logSecurityEvent('admin_role_denied', { ip: req.ip, telegramId: req.admin?.telegramId, role: req.admin?.role })
    res.status(403).json({ error: 'Недостаточно прав (нужна роль owner)' })
    return
  }
  next()
}

/** Обёртка: любой неожиданный reject роута → 503 без стектрейса наружу. */
function safe(handler: (req: AdminRequest, res: Response) => Promise<void>) {
  return async (req: AdminRequest, res: Response): Promise<void> => {
    try {
      await handler(req, res)
    } catch (e) {
      log.error('Admin API error', { path: req.path, error: e instanceof Error ? e.message : String(e) })
      if (!res.headersSent) res.status(503).json({ error: 'Сервис временно недоступен' })
    }
  }
}

/**
 * Потолок массового обогащения на один прогон. Не бюджет, а страховка: если
 * таблица вдруг наплодит сотню новых товаров, один тап не превратится
 * в неожиданный счёт. Остаток добирается повторным запуском.
 */
const ENRICH_BATCH_MAX = 50

export function adminApiRouter(bot?: Telegraf): Router {
  const router = express.Router()
  // Админов единицы — лимит скорее от залипшего фронта, чем от людей
  router.use(rateLimit({ windowMs: 60_000, max: 120 }))
  router.use(express.json({ limit: '256kb' }))
  router.use(requireAdmin())

  router.get('/me', (req: AdminRequest, res: Response) => {
    res.json(req.admin)
  })

  router.get('/settings/bot-welcome', safe(async (_req, res) => {
    const { getPriceMenuStore, DEFAULT_CLIENT_WELCOME_TEXT } = await import('../bot/price-menu')
    const { welcomeText, revision } = getPriceMenuStore().snapshot()
    res.json({ text: welcomeText ?? DEFAULT_CLIENT_WELCOME_TEXT, revision })
  }))

  router.put('/settings/bot-welcome', safe(async (req, res) => {
    const { text, revision } = req.body ?? {}
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_INPUT_TEXT) {
      res.status(422).json({ error: `Введите приветствие длиной до ${MAX_INPUT_TEXT} символов.` })
      return
    }
    if (!Number.isSafeInteger(revision) || revision < 0) {
      res.status(422).json({ error: 'Откройте приветствие заново, чтобы загрузить текущую версию.' })
      return
    }
    const { getPriceMenuStore, DEFAULT_CLIENT_WELCOME_TEXT } = await import('../bot/price-menu')
    const store = getPriceMenuStore()
    const current = store.snapshot()
    if (current.revision !== revision) {
      res.status(409).json({ text: current.welcomeText ?? DEFAULT_CLIENT_WELCOME_TEXT, revision: current.revision })
      return
    }
    store.change({ action: 'welcome', id: 'root', value: text }, revision)
    // Уже отправленные покупателям приветствия приводим к тому же тексту.
    if (bot) {
      const { refreshPriceMessages, WELCOME_NODE } = await import('../bot/price-menu')
      await refreshPriceMessages(bot.telegram, [WELCOME_NODE])
    }
    res.json({ text, revision: store.snapshot().revision })
  }))

  router.get('/dashboard', safe(dashboard))

  // ── Разбор прайсов (PR-6, СТРОГО READ-ONLY) ───────────────────────────────
  // Создание/просмотр — owner+manager (это не применение). Применение с
  // owner-гейтом вне коридора — PR-7. Цены вариантов и таблица не трогаются.
  router.post('/price-batches', safe(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const source = body.source === 'file' ? 'file' as const : 'paste' as const
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text.length < 15) { res.status(422).json({ error: 'validation', fields: [{ field: 'text', message: 'Вставьте текст прайса (от 15 символов)' }] }); return }
    if (text.length > 64_000) { res.status(422).json({ error: 'validation', fields: [{ field: 'text', message: 'Текст длиннее 64 КБ — разбейте на части' }] }); return }
    let supplierId: number | null = null
    let createdSupplier: { id: number; name: string; priceTtlDays: number } | null = null
    if (body.newSupplier !== undefined) {
      // Экран «Загрузить прайс»: поставщика можно завести не выходя из формы.
      // Права те же, что у POST /suppliers (owner+manager, requireAdmin выше).
      const { errors, data } = validateBatchNewSupplier(body.newSupplier)
      if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
      try {
        const sup = await prisma.supplier.create({
          data: {
            name: data.name,
            priceTtlDays: data.priceTtlDays ?? 3,
            // Placeholder до привязки чата из бота — как в createSupplier.
            // Наценку не задаём: розница считается по интервалам MarkupRule.
            chatId: 'web:' + crypto.randomUUID(),
            chatType: 'private',
          },
          select: { id: true, name: true, priceTtlDays: true },
        })
        createdSupplier = sup
        supplierId = sup.id
        const admin = req.admin!
        void logAdminAction({ adminTelegramId: admin.telegramId, action: 'create', entity: 'Supplier', entityId: sup.id, after: { name: sup.name, priceTtlDays: sup.priceTtlDays } })
        void logSecurityEvent('supplier_created', { name: sup.name, via: 'web-price-upload' }, admin.telegramId)
      } catch (e) {
        if (isUniqueConflict(e)) { res.status(409).json({ error: 'Поставщик с таким именем уже есть — выберите его в списке', field: 'name' }); return }
        throw e
      }
    } else if (body.supplierId !== undefined && body.supplierId !== null && body.supplierId !== '') {
      supplierId = parseInt(String(body.supplierId), 10)
      if (!Number.isInteger(supplierId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'supplierId', message: 'Неверный поставщик' }] }); return }
      const sup = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { isActive: true } })
      if (!sup) { res.status(404).json({ error: 'Поставщик не найден' }); return }
    }
    const { createPriceBatch } = await import('../lib/price-batch')
    const result = await createPriceBatch({ source, text, supplierId, createdBy: req.admin!.telegramId })
    res.status(result.reused ? 200 : 201).json(createdSupplier ? { ...result, supplier: createdSupplier } : result)
  }))

  router.get('/price-batches', safe(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 100)
    const batches = await prisma.priceApplyBatch.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, source: true, status: true, supplierId: true, createdBy: true, createdAt: true, stats: true, supplier: { select: { name: true } } },
    })
    res.json(batches)
  }))

  router.get('/price-batches/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { getBatchPreview } = await import('../lib/price-batch')
    const { resolveApplyMode } = await import('../lib/price-apply')
    const preview = await getBatchPreview(id)
    if (!preview) { res.status(404).json({ error: 'Батч не найден' }); return }
    const mode = resolveApplyMode()
    const qaId = parseInt(process.env.QA_SUPPLIER_ID ?? '', 10) || null
    res.json({
      ...preview,
      applyMode: mode,
      // dry-run доступен всегда; реальное применение — по режиму/поставщику
      canApply: mode === 'on' || (mode === 'test' && qaId !== null && preview.batch.supplierId === qaId),
    })
  }))

  // ── Движок «лучший поставщик»: собрать превью-батч (только владелец) ──────
  // Ничего не применяет: батч уходит в обычный флоу «Проверьте и примените»,
  // apply/rollback — те же ручки, что у батчей разбора.
  router.post('/price-batches/best-supplier', ownerOnly, safe(async (req, res) => {
    const { buildBestSupplierBatch } = await import('../lib/best-supplier')
    const r = await buildBestSupplierBatch(req.admin!.telegramId)
    res.status(r.status).json(r.ok ? { ok: true, batchId: r.batchId, stats: r.stats } : { error: r.error })
  }))

  // ── Применение / откат (PR-7) ─────────────────────────────────────────────
  router.post('/price-batches/:id/apply', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const body = (req.body ?? {}) as Record<string, unknown>
    const { applyPriceBatch } = await import('../lib/price-apply')
    const result = await applyPriceBatch({
      batchId: id,
      actor: { telegramId: req.admin!.telegramId, role: req.admin!.role },
      dryRun: body.dryRun === true,
      includeOutOfCorridor: body.includeOutOfCorridor === true,
    })
    res.status(result.status).json(result)
  }))

  router.post('/price-batches/:id/rollback', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { rollbackPriceBatch } = await import('../lib/price-apply')
    const result = await rollbackPriceBatch({ batchId: id, actor: { telegramId: req.admin!.telegramId, role: req.admin!.role } })
    res.status(result.status).json(result)
  }))

  router.post('/price-batches/:id/retry-writeback', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { retryWriteback } = await import('../lib/price-apply')
    const result = await retryWriteback(id, { telegramId: req.admin!.telegramId, role: req.admin!.role })
    res.status(result.status).json(result)
  }))

  // ── Очередь «не узнал» + обучение алиасами (PR-8) ─────────────────────────
  router.get('/unmatched', safe(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '100'), 10) || 100, 1), 300)
    const { listUnmatched } = await import('../lib/price-alias')
    res.json(await listUnmatched(limit))
  }))

  // Поиск вариантов для связывания «не узнал» — по ВСЕМУ каталогу, включая
  // товары не в наличии: витринный /api/products их скрывает, а прайс чаще
  // всего приходит именно на закончившийся товар (находка сквозного QA).
  //
  // Архивные (archivedAt) из выдачи убраны: это схлопнутые дубли и варианты
  // товаров-призраков — из-за них пикер двоил одинаковые с виду строки.
  // Живой распроданный вариант архивом НЕ считается и в поиске остаётся:
  // именно на него чаще всего и приходит прайс.
  //
  // Отдаём { items, total }: усечение выдачи должно быть видно. Молчаливый
  // take:20 по id и был корнем истории с MacBook Air — у товара с 85
  // вариантами в пикер попадали только первые двадцать (все 13"), и 15"
  // нельзя было привязать в принципе.
  router.get('/variants', safe(async (req, res) => {
    const q = String(req.query.q ?? '').trim()
    if (q.length < 2) { res.json({ items: [], total: 0 }); return }
    const where = variantSearchWhere(q)
    const [variants, total] = await Promise.all([
      prisma.productVariant.findMany({
        where,
        take: VARIANT_SEARCH_SCAN,
        orderBy: { id: 'asc' },
        select: { id: true, attributes: true, price: true, inStock: true, product: { select: { name: true } } },
      }),
      prisma.productVariant.count({ where }),
    ])
    const rows = variants.map(v => {
      const attrs = (v.attributes ?? {}) as Record<string, string>
      return {
        variantId: v.id,
        productName: v.product.name,
        // Имя варианта из листа: 13" от 15" глазами не отличить по атрибутам,
        // когда размер срезан из имени товара
        fullName: typeof attrs.fullName === 'string' ? attrs.fullName : '',
        attrs: Object.entries(attrs).filter(([k, x]) => k !== 'fullName' && typeof x === 'string').map(([, x]) => x).join(' · '),
        price: Number(v.price),
        inStock: v.inStock,
      }
    })
    // Сортировка по имени: id — порядок заведения, он рвёт соседние
    // конфигурации одного товара. Имя варианта человек читает.
    const byName = (a: typeof rows[0], b: typeof rows[0]) =>
      a.productName.localeCompare(b.productName, 'ru') ||
      (a.fullName || '').localeCompare(b.fullName || '', 'ru') ||
      a.variantId - b.variantId
    res.json({ items: rows.sort(byName).slice(0, VARIANT_SEARCH_TAKE), total })
  }))

  // ── Управление привязками (Фаза B) ────────────────────────────────────────
  // Права по образцу markup/sim: список и правка — owner+manager (операционка),
  // забыть и откат эффекта — owner-only. Кэш витрины не бампается: привязки
  // влияют на разбор прайсов, покупателю показывать нечего.

  router.get('/aliases', safe(async (req, res) => {
    const { listAliases } = await import('../lib/price-alias')
    const limit = parseInt(String(req.query.limit ?? '50'), 10) || 50
    res.json(await listAliases({ query: String(req.query.q ?? ''), limit }))
  }))

  // Строки, которые система узнала сама (алиаса нет) — их тоже можно переиграть
  router.get('/aliases/auto-matched', safe(async (req, res) => {
    const { listAutoMatched } = await import('../lib/price-alias')
    const limit = parseInt(String(req.query.limit ?? '100'), 10) || 100
    res.json(await listAutoMatched(limit))
  }))

  // Перепривязка ЛЮБОГО прочтения прайса — в т.ч. уже привязанного или
  // авто-узнанного (создаёт override-алиас). Штатная операция, не 409.
  router.post('/aliases/rebind', safe(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const supplierPriceId = parseInt(String(body.supplierPriceId), 10)
    const variantId = parseInt(String(body.variantId), 10)
    if (!Number.isInteger(supplierPriceId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'supplierPriceId', message: 'Укажите строку прайса' }] }); return }
    if (!Number.isInteger(variantId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'variantId', message: 'Укажите вариант' }] }); return }
    const { rebindSupplierPriceRow } = await import('../lib/price-alias')
    const result = await rebindSupplierPriceRow({ supplierPriceId, variantId, actor: { telegramId: req.admin!.telegramId } })
    res.status(result.status).json(result)
  }))

  router.put('/aliases/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const body = (req.body ?? {}) as Record<string, unknown>
    const variantId = body.variantId !== undefined ? parseInt(String(body.variantId), 10) : undefined
    if (variantId !== undefined && !Number.isInteger(variantId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'variantId', message: 'Неверный вариант' }] }); return }
    const { updateAlias } = await import('../lib/price-alias')
    const result = await updateAlias({ id, variantId, ignore: body.ignore === true ? true : undefined, actor: { telegramId: req.admin!.telegramId } })
    res.status(result.status).json(result)
  }))

  router.delete('/aliases/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { deleteAlias } = await import('../lib/price-alias')
    const result = await deleteAlias({ id, actor: { telegramId: req.admin!.telegramId } })
    res.status(result.status).json(result)
  }))

  router.post('/aliases/:id/rollback', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { rollbackAliasEffect } = await import('../lib/price-alias')
    const result = await rollbackAliasEffect({ id, actor: { telegramId: req.admin!.telegramId } })
    res.status(result.status).json(result)
  }))

  router.post('/aliases', safe(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const supplierPriceId = parseInt(String(body.supplierPriceId), 10)
    if (!Number.isInteger(supplierPriceId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'supplierPriceId', message: 'Укажите строку прайса' }] }); return }
    const ignore = body.ignore === true
    const variantId = body.variantId !== undefined ? parseInt(String(body.variantId), 10) : undefined
    if (!ignore && !Number.isInteger(variantId)) { res.status(422).json({ error: 'validation', fields: [{ field: 'variantId', message: 'Укажите вариант или ignore' }] }); return }
    const { linkSupplierPriceRow } = await import('../lib/price-alias')
    const result = await linkSupplierPriceRow({ supplierPriceId, variantId: ignore ? undefined : variantId, ignore, actor: { telegramId: req.admin!.telegramId } })
    res.status(result.status).json(result)
  }))

  // Заведение нового товара из строки «не узнал» — owner-only; товар создаётся
  // ВСЕГДА СКРЫТЫМ (isAvailable=false), цена на витрину не пишется.
  // Тело (опционально, экран «Проверьте товар»): правки разбора
  // {model, brand, storage, color, country, simType} + тумблер {inStock}.
  router.post('/unmatched/:id/create-product', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const { createProductFromPriceRow, validateCreateEdits } = await import('../lib/product-from-price')
    const body = (req.body ?? {}) as Record<string, unknown>
    const { errors, edits } = validateCreateEdits(Object.keys(body).length ? body : undefined)
    if (errors.length) { res.status(422).json({ error: 'validation', fields: errors }); return }
    const result = await createProductFromPriceRow({ supplierPriceId: id, actor: { telegramId: req.admin!.telegramId }, edits })
    res.status(result.status).json(result)
  }))

  // ── Правила наценки (PR-9) ────────────────────────────────────────────────
  router.get('/markup-rules', safe(listMarkupRules))
  router.post('/markup-rules', safe(createMarkupRule))
  router.put('/markup-rules/:id', safe(updateMarkupRule))
  router.post('/markup-rules/:id/enable', ownerOnly, safe(setMarkupRuleEnabled(true)))
  router.post('/markup-rules/:id/disable', ownerOnly, safe(setMarkupRuleEnabled(false)))

  // ── Словарь SIM по странам (Этап 2 / PR-A) ────────────────────────────────
  // Учат owner+manager (операционка); удаление seed-правил — owner-only.
  router.get('/sim-rules', safe(async (_req, res) => {
    const rules = await prisma.simRule.findMany({ orderBy: [{ countryNorm: 'asc' }, { modelGenFrom: 'asc' }] })
    res.json(rules)
  }))

  router.post('/sim-rules', safe(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const { SIM_CANON, norm } = await import('../lib/sim-rules')
    const simType = String(b.simType ?? '')
    if (!(SIM_CANON as readonly string[]).includes(simType)) {
      res.status(422).json({ error: 'validation', fields: [{ field: 'simType', message: `Тип SIM — один из: ${SIM_CANON.join(', ')}` }] }); return
    }
    const country = typeof b.country === 'string' && b.country.trim() ? b.country.trim() : null
    const modelMatch = typeof b.modelMatch === 'string' && b.modelMatch.trim() ? b.modelMatch.trim().toLowerCase() : null
    const brand = typeof b.brand === 'string' && b.brand.trim() ? b.brand.trim() : null
    if (!country && !modelMatch && !brand) {
      res.status(422).json({ error: 'validation', fields: [{ field: 'country', message: 'Укажите страну, модель или бренд' }] }); return
    }
    const modelGenFrom = b.modelGenFrom === undefined || b.modelGenFrom === null || b.modelGenFrom === ''
      ? null : parseInt(String(b.modelGenFrom), 10)
    if (modelGenFrom !== null && (!Number.isInteger(modelGenFrom) || modelGenFrom < 5 || modelGenFrom > 30)) {
      res.status(422).json({ error: 'validation', fields: [{ field: 'modelGenFrom', message: 'Поколение — целое от 5 до 30 или пусто' }] }); return
    }
    const key = { countryNorm: norm(country), brandNorm: norm(brand), modelMatch: modelMatch ?? '', modelGenFrom: modelGenFrom ?? 0 }
    const where = { countryNorm_brandNorm_modelMatch_modelGenFrom: key }
    const before = await prisma.simRule.findUnique({ where })
    const rule = await prisma.simRule.upsert({
      where,
      update: { simType, source: 'learned', note: typeof b.note === 'string' ? b.note.slice(0, 300) : undefined },
      create: { ...key, country, brand, simType, source: 'learned', note: typeof b.note === 'string' ? b.note.slice(0, 300) : null },
    })
    void logAdminAction({
      adminTelegramId: req.admin!.telegramId,
      action: before ? 'update' : 'create', entity: 'SimRule', entityId: rule.id,
      before: before ? { simType: before.simType } : undefined,
      after: { country, modelMatch, modelGenFrom, simType },
    })
    res.status(before ? 200 : 201).json(rule)
  }))

  router.delete('/sim-rules/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'validation', fields: [{ field: 'id', message: 'Неверный ID' }] }); return }
    const rule = await prisma.simRule.findUnique({ where: { id } })
    if (!rule) { res.status(404).json({ error: 'Правило не найдено' }); return }
    await prisma.simRule.delete({ where: { id } })
    void logAdminAction({ adminTelegramId: req.admin!.telegramId, action: 'delete', entity: 'SimRule', entityId: id, before: { country: rule.country, simType: rule.simType, source: rule.source } })
    res.json({ ok: true })
  }))

  // Очередь обучения словаря: «SIM не определён» + «SIM стоит без правила».
  // Логика в lib/sim-recalc.ts — тот же признак «телефон», что у пересчёта.
  router.get('/sim-queue', safe(async (_req, res) => {
    const { loadSimQueue } = await import('../lib/sim-recalc')
    res.json(await loadSimQueue())
  }))

  // ── Пересчёт SIM по каталогу (PR-B) ──────────────────────────────────────
  // Предпросмотр read-only: четыре раздела, чтобы смысл был виден отдельно от
  // первичного проставления и косметики. Применение и откат — owner-only,
  // одной транзакцией под локом синка, с AuditLog как источником отката.
  router.get('/sim-recalc/preview', safe(async (_req, res) => {
    const { previewRecalc, lastRecalcState } = await import('../lib/sim-recalc')
    const [preview, last] = await Promise.all([previewRecalc(), lastRecalcState()])
    res.json({
      counts: preview.counts,
      byCountry: preview.byCountry,
      addedByCountry: preview.addedByCountry,
      semantic: preview.semantic.slice(0, 200),
      added: preview.added.slice(0, 200),
      canonical: preview.canonical.slice(0, 100),
      inherited: preview.inherited.slice(0, 100),
      lastRecalc: last,
    })
  }))

  router.post('/sim-recalc/apply', ownerOnly, safe(async (req, res) => {
    const { applyRecalc } = await import('../lib/sim-recalc')
    const r = await applyRecalc(req.admin!.telegramId)
    res.status(r.status).json(r)
  }))

  router.post('/sim-recalc/rollback', ownerOnly, safe(async (req, res) => {
    const { rollbackRecalc } = await import('../lib/sim-recalc')
    const r = await rollbackRecalc(req.admin!.telegramId)
    res.status(r.status).json(r)
  }))

  // ── ВИТРИНА (пласт 1): баннеры, категории, бегущая строка, хиты ───────────
  //
  // Права: смотреть — оба; менять — owner+manager (операционка витрины);
  // удалять баннер — owner (единственное необратимое действие раздела).
  // Каждая мутация пишет AuditLog, каждая картинка проходит валидацию по
  // содержимому, а не по имени файла.
  router.get('/storefront', safe(async (_req, res) => {
    const sf = await import('../lib/storefront-admin')
    const [banners, categories, brands, marquee, hits] = await Promise.all([
      sf.listBanners(), sf.listCategories(), sf.listBrandPhotos(), sf.getMarquee(), sf.listHits(),
    ])
    res.json({ banners, categories, brands, marquee, hits })
  }))

  // Загрузка картинки: тело — сам файл (image/*), не base64. Ответ — публичная
  // ссылка /photos/…webp, её кладут в баннер, категорию или в ячейку фото.
  router.post('/photos/upload',
    express.raw({ type: ['image/*', 'application/octet-stream'], limit: '6mb' }),
    safe(async (req, res) => {
      const { storePhoto } = await import('../lib/photo-store')
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const hint = String((req.query.name ?? 'photo')).slice(0, 60)
      const r = await storePhoto(body, hint)
      if (!r.ok) { res.status(r.status).json({ error: r.error }); return }
      void logAdminAction({
        adminTelegramId: req.admin!.telegramId, action: 'create', entity: 'Photo',
        entityId: r.photo!.fileName, after: { url: r.photo!.url, bytes: r.photo!.bytes },
      })
      res.status(201).json(r.photo)
    }))

  // Загрузка видео для рассылок: тело — сам файл, БЕЗ перекодирования (sharp
  // ломает видео). Лимит 20 МБ — больше Telegram по ссылке не скачает.
  router.post('/videos/upload',
    express.raw({ type: ['video/*', 'application/octet-stream'], limit: '21mb' }),
    safe(async (req, res) => {
      const { storeVideo } = await import('../lib/photo-store')
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const hint = String((req.query.name ?? 'video')).slice(0, 60)
      const r = await storeVideo(body, hint)
      if (!r.ok) { res.status(r.status).json({ error: r.error }); return }
      void logAdminAction({
        adminTelegramId: req.admin!.telegramId, action: 'create', entity: 'Video',
        entityId: r.photo!.fileName, after: { url: r.photo!.url, bytes: r.photo!.bytes },
      })
      res.status(201).json(r.photo)
    }))

  router.post('/banners', safe(async (req, res) => {
    const { createBanner } = await import('../lib/storefront-admin')
    const r = await createBanner(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? r.data : { error: r.error })
  }))

  router.put('/banners/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { updateBanner } = await import('../lib/storefront-admin')
    const r = await updateBanner(req.admin!.telegramId, id, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.post('/banners/:id/move', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    const dir = (req.body as { dir?: unknown })?.dir === 'down' ? 1 : -1
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { moveBanner } = await import('../lib/storefront-admin')
    const r = await moveBanner(req.admin!.telegramId, id, dir as -1 | 1)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  router.delete('/banners/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { deleteBanner } = await import('../lib/storefront-admin')
    const r = await deleteBanner(req.admin!.telegramId, id)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  router.put('/categories/:id/photo', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setCategoryPhoto } = await import('../lib/storefront-admin')
    const body = (req.body ?? {}) as { imageUrl?: unknown }
    const r = await setCategoryPhoto(req.admin!.telegramId, id, body.imageUrl ?? null)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  // Лого бренда: бренд — не сущность БД, поэтому адресуем по имени в теле,
  // а не по id в пути. Права те же, что у фото категории (owner+manager).
  router.put('/brands/photo', safe(async (req, res) => {
    const { setBrandPhoto } = await import('../lib/storefront-admin')
    const body = (req.body ?? {}) as { brand?: unknown; imageUrl?: unknown }
    const r = await setBrandPhoto(req.admin!.telegramId, body.brand, body.imageUrl ?? null)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  router.put('/settings/marquee', safe(async (req, res) => {
    const { setMarquee } = await import('../lib/storefront-admin')
    const r = await setMarquee(req.admin!.telegramId, (req.body as { value?: unknown })?.value)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.post('/hits/:productId', safe(async (req, res) => {
    const productId = parseInt(String(req.params.productId), 10)
    if (!Number.isInteger(productId)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setHit } = await import('../lib/storefront-admin')
    const r = await setHit(req.admin!.telegramId, productId, (req.body as { featured?: unknown })?.featured === true)
    res.status(r.status).json(r.ok ? { ok: true, ...((r.data as object) ?? {}) } : { error: r.error })
  }))

  // Пауза приёма заказов — owner: это остановка продаж.
  router.get('/maintenance', safe(async (_req, res) => {
    const { getMaintenance } = await import('../lib/storefront-admin')
    res.json(await getMaintenance())
  }))

  router.put('/maintenance', ownerOnly, safe(async (req, res) => {
    const b = (req.body ?? {}) as { enabled?: unknown; note?: unknown }
    const { setMaintenance } = await import('../lib/storefront-admin')
    const r = await setMaintenance(req.admin!.telegramId, b.enabled === true, b.note)
    res.status(r.status).json({ ok: true, ...(r.data as object) })
  }))

  // Тарифы доставки — owner: это деньги покупателя. Чтение — всем админам
  // (видеть текущие цифры полезно и менеджеру), запись — только владельцу.
  router.get('/settings/delivery-pricing', safe(async (_req, res) => {
    const { getDeliveryPricing } = await import('../lib/storefront-admin')
    res.json(await getDeliveryPricing())
  }))

  router.put('/settings/delivery-pricing', ownerOnly, safe(async (req, res) => {
    const { setDeliveryPricing } = await import('../lib/storefront-admin')
    const r = await setDeliveryPricing(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  // Промо «2 недели VPN»: рубильник и адрес кнопки. Чтение — всем админам
  // (видеть, включено ли промо, полезно и менеджеру), запись — только
  // владельцу: это то, что видит каждый покупатель на главной.
  router.get('/settings/promo-vpn', safe(async (_req, res) => {
    const { getPromoVpn } = await import('../lib/storefront-admin')
    res.json(await getPromoVpn())
  }))

  router.put('/settings/promo-vpn', ownerOnly, safe(async (req, res) => {
    const { setPromoVpn } = await import('../lib/storefront-admin')
    const r = await setPromoVpn(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  // Рубильники фоновых задач и уведомлений (lib/jobs-switches.ts). Чтение —
  // всем админам (менеджеру полезно видеть, почему что-то не пришло), запись —
  // только владельцу.
  router.get('/settings/jobs', safe(async (_req, res) => {
    const { loadJobs } = await import('../lib/jobs-switches')
    res.json(await loadJobs())
  }))

  router.put('/settings/jobs', ownerOnly, safe(async (req, res) => {
    const { setJobs } = await import('../lib/jobs-switches')
    const r = await setJobs(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...r.data } : { error: r.error })
  }))

  router.post('/cache-reset', safe(async (req, res) => {
    const { bumpCacheVersion } = await import('../lib/storefront-admin')
    const r = await bumpCacheVersion(req.admin!.telegramId)
    res.status(r.status).json({ ok: true, ...(r.data as object) })
  }))

  // Поиск товаров (хиты, карточка товара, замена позиции в «Рекомендуем»).
  // Ищем по ВСЕМУ каталогу, включая скрытые — иначе не подсказать, почему
  // товара нет на витрине.
  //
  // Отдаёт { items, total }, как вариантный пикер: усечение выдачи должно быть
  // ВИДНО. Молчаливый take ровно этим и был плох — товар за 20-й позицией
  // выглядел как «такого нет», и его заводили заново.
  router.get('/products', safe(async (req, res) => {
    const q = String(req.query.q ?? '').trim()
    if (q.length < 2) { res.json({ items: [], total: 0 }); return }
    const where = { OR: [{ name: { contains: q, mode: 'insensitive' as const } }, { sku: { contains: q, mode: 'insensitive' as const } }] }
    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        take: PRODUCT_SEARCH_TAKE,
        orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true, name: true, sku: true, photoUrl: true, coverPhoto: true, isFeatured: true, isAvailable: true,
          category: { select: { name: true } },
          variants: { where: { inStock: true, quantity: { gt: 0 } }, select: { id: true }, take: 1 },
        },
      }),
      prisma.product.count({ where }),
    ])
    res.json({
      items: products.map(p => ({
        id: p.id, name: p.name, sku: p.sku, photoUrl: p.coverPhoto || p.photoUrl || null,
        category: p.category?.name ?? null, isFeatured: p.isFeatured,
        inStock: p.isAvailable && p.variants.length > 0,
      })),
      total,
    })
  }))

  // ── ТОВАРЫ (пласт 2): карточка, фото, описание, скрытие с витрины ─────────
  //
  // Фото и описание уходят ПИСБЭКОМ в таблицу и только потом в БД: синк —
  // зеркало листа, и запись «только в базу» он бы стёр ближайшим прогоном.
  // Ошибки в товарах: идём ОТ проблем, а не от словаря. Только видимое покупателю.
  router.get('/products/issues', safe(async (_req, res) => {
    const { listProductIssues } = await import('../lib/product-admin')
    res.json(await listProductIssues())
  }))

  router.get('/products/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { getProductCard } = await import('../lib/product-admin')
    const card = await getProductCard(id)
    if (!card) { res.status(404).json({ error: 'Товар не найден' }); return }
    res.json(card)
  }))

  router.put('/products/:id/photo', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setProductMainPhoto } = await import('../lib/photo-writeback')
    const body = (req.body ?? {}) as { imageUrl?: unknown }
    const r = await setProductMainPhoto(req.admin!.telegramId, id, body.imageUrl == null ? null : String(body.imageUrl))
    res.status(r.status).json(r.ok ? { ok: true, photoUrl: r.photoUrl, productPhotos: r.productPhotos } : { error: r.error })
  }))

  router.put('/variants/:id/photo', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setVariantPhoto } = await import('../lib/photo-writeback')
    const body = (req.body ?? {}) as { imageUrl?: unknown }
    const r = await setVariantPhoto(req.admin!.telegramId, id, body.imageUrl == null ? null : String(body.imageUrl))
    res.status(r.status).json(r.ok ? { ok: true, photoUrl: r.photoUrl, productPhotos: r.productPhotos, fullName: r.fullName } : { error: r.error })
  }))

  // ── ПАРСЕР: что выучено, что предлагается, журнал обучения ────────────────
  router.get('/parser/dictionary', safe(async (_req, res) => {
    const { listDictionary, ripePatterns, learningLog } = await import('../lib/rule-learning')
    const { detectBrandFromName } = await import('../lib/product-from-price')
    const [rules, patterns, journal, lastRow] = await Promise.all([
      listDictionary(), ripePatterns(), learningLog(),
      prisma.supplierPrice.findFirst({
        orderBy: { id: 'desc' },
        select: { rawMessage: true, model: true, storage: true, color: true, country: true, simType: true, price: true, parsedAt: true, supplierName: true },
      }),
    ])
    const lastParse = lastRow
      ? { ...lastRow, price: Number(lastRow.price), brand: detectBrandFromName(lastRow.model) || null }
      : null
    res.json({ rules, patterns, journal, lastParse })
  }))

  // Запись правила — owner: меняет поведение системы на весь каталог
  router.post('/parser/learn', ownerOnly, safe(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const { learnRule } = await import('../lib/rule-learning')
    const r = await learnRule(req.admin!.telegramId, {
      attr: String(b.attr ?? ''), value: String(b.value ?? ''),
      brand: b.brand ? String(b.brand) : null, country: b.country ? String(b.country) : null,
    })
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  // «Чтение» (написание → канон, любое поле) — owner: влияет на все будущие
  // разборы. Это НЕ правило «бренд+страна→значение» — такое есть только у SIM.
  router.post('/parser/learn-alias', ownerOnly, safe(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const { learnAlias } = await import('../lib/rule-learning')
    const r = await learnAlias(req.admin!.telegramId, String(b.attrKey ?? ''), String(b.from ?? ''), String(b.to ?? ''))
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.delete('/parser/rules/:kind/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { forgetRule } = await import('../lib/rule-learning')
    const r = await forgetRule(req.admin!.telegramId, String(req.params.kind), id)
    res.status(r.status).json(r.ok ? { ok: true, ...((r.data as object) ?? {}) } : { error: r.error })
  }))

  // Ручная правка атрибутов предложения (owner+manager): override сильнее словаря
  router.put('/variants/:id/attributes', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setVariantAttributes } = await import('../lib/product-admin')
    const body = (req.body ?? {}) as Record<string, unknown>
    const r = await setVariantAttributes(req.admin!.telegramId, id, body)
    if (!r.ok) { res.status(r.status).json({ error: r.error }); return }

    // Появился ли повторяющийся паттерн — покажем владельцу формулировку ДО
    // записи. Само правило не пишется: только по нажатию «Запомнить».
    let suggestion = null
    try {
      const { patternFor } = await import('../lib/rule-learning')
      const v = await prisma.productVariant.findUnique({
        where: { id }, select: { attributes: true, product: { select: { brand: true } } },
      })
      const attrs = (v?.attributes ?? {}) as Record<string, string>
      for (const [attr, val] of Object.entries(body)) {
        if (attr === 'attrOverrides' || !val) continue
        const found = await patternFor(attr, v?.product.brand ?? null, attrs['Страна'] ?? null, String(val))
        if (found) { suggestion = found; break }
      }
    } catch (e) { log.warn('pattern detect failed', { error: e instanceof Error ? e.message : String(e) }) }

    res.json({ ok: true, ...(r.data as object), suggestion })
  }))

  router.put('/products/:id/description', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setProductDescription } = await import('../lib/product-admin')
    const r = await setProductDescription(req.admin!.telegramId, id, (req.body as { text?: unknown })?.text)
    res.status(r.status).json(r.ok ? { ok: true, ...((r.data as object) ?? {}) } : { error: r.error })
  }))

  // ── Обогащение карточки из интернета (owner+manager) ─────────────────────
  //
  // Кнопка на карточке — единственное место, где перезапись разрешена: владелец
  // видит текущее описание и жмёт осознанно (фронт переспрашивает). Запрос не
  // ждёт OpenRouter — 202 и опрос статуса, иначе Mini App висел бы 10-20 секунд.
  router.post('/products/:id/enrich', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const product = await prisma.product.findUnique({ where: { id }, select: { id: true, name: true } })
    if (!product) { res.status(404).json({ error: 'Товар не найден' }); return }

    const { startCardEnrich } = await import('../lib/enrich-job')
    const { started, job } = startCardEnrich(id, req.admin!.telegramId)
    if (!started) { res.status(409).json({ error: 'По этому товару обогащение уже идёт — дождитесь результата' }); return }
    log.info('Enrich started from web admin', { productId: id, actor: req.admin!.telegramId })
    res.status(202).json({ started: true, startedAt: job.startedAt })
  }))

  router.get('/products/:id/enrich-status', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { getCardJob } = await import('../lib/enrich-job')
    const job = getCardJob(id)
    if (!job) { res.json({ status: 'idle' }); return }
    res.json({
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      filled: job.filled ?? null,
      reason: job.reason ?? null,
      message: job.message ?? null,
    })
  }))

  // ── Массовое обогащение «все пустые» (только владелец) ───────────────────
  //
  // Каждый товар — платный запрос, поэтому: сначала превью со счётчиком и
  // суммой, потом фоновый прогон БЕЗ перезаписи (заполняются только пустые
  // поля), с потолком на прогон и возможностью остановить.
  router.get('/enrich/preview', ownerOnly, safe(async (req, res) => {
    const { countEnrichCandidates, ENRICH_COST_USD } = await import('../lib/enrich')
    const { getBatchJob } = await import('../lib/enrich-job')
    const scope = String(req.query.scope ?? 'empty_description') === 'empty_specs' ? 'empty_specs' as const : 'empty_description' as const
    const [candidates, allWithScope, rates] = await Promise.all([
      countEnrichCandidates({ scope, onlyWithVariants: true }),
      countEnrichCandidates({ scope, onlyWithVariants: false }),
      import('../lib/currency').then(m => m.getSavedRates()).catch(() => []),
    ])
    const usdRate = rates.find(r => r.currency === 'USD')?.newRate ?? null
    const willRun = Math.min(candidates, ENRICH_BATCH_MAX)
    const usd = willRun * ENRICH_COST_USD
    res.json({
      scope,
      candidates,
      // Товары без вариантов в прогон не берём — показываем, скольких минуем
      skippedWithoutVariants: Math.max(0, allWithScope - candidates),
      maxItems: ENRICH_BATCH_MAX,
      willRun,
      costUsd: Number(usd.toFixed(2)),
      costRub: usdRate ? Math.round(usd * usdRate) : null,
      running: getBatchJob()?.status === 'running',
    })
  }))

  router.post('/enrich/run', ownerOnly, safe(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const scope = body.scope === 'empty_specs' ? 'empty_specs' as const : 'empty_description' as const
    const { startBatchEnrich } = await import('../lib/enrich-job')
    const { started, job } = startBatchEnrich(req.admin!.telegramId, { scope, maxItems: ENRICH_BATCH_MAX })
    if (!started) { res.status(409).json({ error: 'Обогащение уже идёт — дождитесь или остановите его' }); return }
    log.info('Enrich batch started from web admin', { scope, actor: req.admin!.telegramId })
    void logSecurityEvent('enrich_batch_started', { scope, maxItems: ENRICH_BATCH_MAX }, req.admin!.telegramId)
    res.status(202).json({ started: true, startedAt: job!.startedAt })
  }))

  router.get('/enrich/status', ownerOnly, safe(async (_req, res) => {
    const { getBatchJob } = await import('../lib/enrich-job')
    const job = getBatchJob()
    res.json(job ?? { status: 'idle' })
  }))

  // Тумблер автообогащения после синка. Выключен по умолчанию: включение
  // означает регулярный расход без нажатия кнопки, это решение владельца.
  router.get('/enrich/after-sync', ownerOnly, safe(async (_req, res) => {
    const { isEnrichAfterSyncEnabled, ENRICH_AFTER_SYNC_MAX } = await import('../lib/enrich-after-sync')
    res.json({ enabled: await isEnrichAfterSyncEnabled(), maxItems: ENRICH_AFTER_SYNC_MAX })
  }))

  router.put('/enrich/after-sync', ownerOnly, safe(async (req, res) => {
    const enabled = (req.body ?? {}).enabled === true
    const { setEnrichAfterSyncEnabled, ENRICH_AFTER_SYNC_MAX } = await import('../lib/enrich-after-sync')
    await setEnrichAfterSyncEnabled(req.admin!.telegramId, enabled)
    res.json({ ok: true, enabled, maxItems: ENRICH_AFTER_SYNC_MAX })
  }))

  router.post('/enrich/abort', ownerOnly, safe(async (req, res) => {
    const { abortBatchEnrich } = await import('../lib/enrich-job')
    const stopped = abortBatchEnrich()
    if (stopped) log.info('Enrich batch aborted from web admin', { actor: req.admin!.telegramId })
    res.json({ ok: true, stopping: stopped })
  }))

  // ── Предзаказ: условия товара и дефолты магазина (только владелец) ────────
  //
  // Флаг «Предзаказ» приезжает из таблицы и здесь не правится — это ассортимент.
  // Здесь правится ДЕНЕЖНАЯ политика: сколько берём вперёд, срок и условия
  // выкупа. Пустая строка в поле = «убрать своё значение, взять из дефолтов».
  router.put('/products/:id/preorder', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setProductPreorder } = await import('../lib/product-admin')
    const r = await setProductPreorder(req.admin!.telegramId, id, req.body)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  // ── «Рекомендуем»: ручные замены слотов (только владелец) ────────────────
  //
  // Лента считается алгоритмом на витрине; здесь хранятся ТОЛЬКО замены, по
  // слотам, где 0 = «слот на авто». Пустой список = возврат к чистому
  // авто-подбору. Менеджеру нельзя: это то, что видит каждый покупатель.
  router.put('/products/:id/recommendations', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setProductRecommendations } = await import('../lib/product-admin')
    const r = await setProductRecommendations(req.admin!.telegramId, id, req.body)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  router.get('/settings/preorder', ownerOnly, safe(async (_req, res) => {
    const { loadPreorderDefaults, SUGGESTED_PREORDER_DEFAULTS } = await import('../lib/preorder')
    const d = await loadPreorderDefaults()
    const saved = d.mode !== null || d.kind !== null || d.value !== null || d.terms !== null
    res.json({
      saved,
      mode: d.mode, kind: d.kind,
      value: d.value ? d.value.toString() : null,
      terms: d.terms, eta: d.eta,
      // Согласованные с владельцем значения. Отдаём отдельным полем, а не
      // подставляем в d: пока настройка не сохранена, дефолтов действительно
      // нет, и отмеченный товар честно «не дозаполнен».
      suggested: SUGGESTED_PREORDER_DEFAULTS,
    })
  }))

  router.put('/settings/preorder', ownerOnly, safe(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const { parsePreorderDefaults, savePreorderDefaults, serializePreorderDefaults } = await import('../lib/preorder')
    // Через тот же парсер, что читает настройку: что не прошло валидацию —
    // не сохраняется, и владелец видит в ответе, что именно применилось.
    const cleaned = parsePreorderDefaults(JSON.stringify({
      mode: b.mode ?? null, kind: b.kind ?? null, value: b.value ?? null,
      terms: b.terms ?? null, eta: b.eta ?? null,
    }))
    if (b.mode && !cleaned.mode) { res.status(422).json({ error: 'Тип предоплаты — «full» или «partial»' }); return }
    if (b.kind && !cleaned.kind) { res.status(422).json({ error: 'Вид предоплаты — «percent» или «fixed»' }); return }
    if (b.value !== undefined && b.value !== null && b.value !== '' && !cleaned.value) {
      res.status(422).json({ error: 'Размер предоплаты — положительное число, процент не больше 100' }); return
    }
    await savePreorderDefaults(cleaned)
    void logAdminAction({
      adminTelegramId: req.admin!.telegramId, action: 'update', entity: 'Setting',
      entityId: 'preorder', after: JSON.parse(serializePreorderDefaults(cleaned)),
    })
    void logSecurityEvent('preorder_defaults_changed', {
      mode: cleaned.mode, kind: cleaned.kind, value: cleaned.value?.toString() ?? null,
    }, req.admin!.telegramId)
    res.json({
      ok: true,
      mode: cleaned.mode, kind: cleaned.kind,
      value: cleaned.value ? cleaned.value.toString() : null,
      terms: cleaned.terms, eta: cleaned.eta,
    })
  }))

  // Скрытие товара с витрины — owner: это прямое вычитание из продаж.
  router.post('/products/:id/visibility', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { setProductVisible } = await import('../lib/product-admin')
    const r = await setProductVisible(req.admin!.telegramId, id, (req.body as { visible?: unknown })?.visible === true)
    res.status(r.status).json(r.ok ? { ok: true, ...((r.data as object) ?? {}) } : { error: r.error })
  }))

  // ── АКЦИИ (пласт 3): черновик → предпросмотр → запуск → отмена ────────────
  //
  // Черновик и предпросмотр — операционка (owner+manager). Запуск, остановка
  // и «отменить все» двигают ЦЕНЫ, поэтому только owner.
  router.get('/promotions', safe(async (_req, res) => {
    const { listPromotions, filterOptions } = await import('../lib/promotion-admin')
    const [promotions, options] = await Promise.all([listPromotions(), filterOptions()])
    res.json({ promotions, options })
  }))

  router.post('/promotions/preview', safe(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const { previewPromotion } = await import('../lib/promotion-admin')
    const r = await previewPromotion(
      b.filterType as never, String(b.filterValue ?? ''),
      b.discountType as never, Number(b.discountValue),
    )
    res.status(r.status).json(r.ok ? r.data : { error: r.error })
  }))

  router.post('/promotions', safe(async (req, res) => {
    const { createPromotion } = await import('../lib/promotion-admin')
    const r = await createPromotion(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.post('/promotions/stop-all', ownerOnly, safe(async (req, res) => {
    const { stopAllPromotions } = await import('../lib/promotion-admin')
    const r = await stopAllPromotions(req.admin!.telegramId)
    res.status(r.status).json({ ok: true, ...(r.data as object) })
  }))

  router.post('/promotions/:id/launch', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { launchPromotion } = await import('../lib/promotion-admin')
    const r = await launchPromotion(req.admin!.telegramId, id)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.post('/promotions/:id/stop', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { stopPromotion } = await import('../lib/promotion-admin')
    const r = await stopPromotion(req.admin!.telegramId, id)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.delete('/promotions/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { deleteDraft } = await import('../lib/promotion-admin')
    const r = await deleteDraft(req.admin!.telegramId, id)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  // ── АНАЛИТИКА, КЛИЕНТЫ, РАССЫЛКИ (пласт 4) ────────────────────────────────
  //
  // Аналитика и клиенты — чтение; суммы и полные контакты видит только
  // владелец (деньги и ПДн). Рассылка уходит живым людям и не отменяется —
  // отправка owner-only, с обязательным предпросмотром и репетицией «себе».
  router.get('/insights', safe(async (req, res) => {
    const { getInsights } = await import('../lib/insights-admin')
    const days = parseInt(String(req.query.days ?? '30'), 10) || 30
    res.json(await getInsights(req.admin!.role as never, days))
  }))

  router.get('/clients', safe(async (req, res) => {
    const { findClients } = await import('../lib/insights-admin')
    res.json(await findClients(req.admin!.role as never, String(req.query.q ?? '')))
  }))

  router.get('/clients/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { getClientCard } = await import('../lib/insights-admin')
    const card = await getClientCard(req.admin!.role as never, id)
    if (!card) { res.status(404).json({ error: 'Клиент не найден' }); return }
    res.json(card)
  }))

  router.get('/broadcasts', safe(async (_req, res) => {
    const { broadcastHistory } = await import('../lib/broadcast-admin')
    res.json(await broadcastHistory(20))
  }))

  // Теги для таргетинга рассылки (?segmentId= — теги внутри сегмента)
  router.get('/broadcast-tags', safe(async (req, res) => {
    const { listBroadcastTags } = await import('../lib/broadcast-admin')
    const segmentId = parseInt(String(req.query.segmentId ?? ''), 10)
    res.json(await listBroadcastTags(Number.isInteger(segmentId) ? segmentId : undefined))
  }))

  router.post('/broadcasts/preview', safe(async (req, res) => {
    const b = (req.body ?? {}) as { text?: unknown; target?: unknown }
    const { previewBroadcast, parseTarget } = await import('../lib/broadcast-admin')
    const t = parseTarget(b.target)
    if (!t.ok) { res.status(t.status).json({ error: t.error }); return }
    const r = await previewBroadcast(b.text, t.data)
    res.status(r.status).json(r.ok ? r.data : { error: r.error })
  }))

  router.post('/broadcasts/send', ownerOnly, safe(async (req, res) => {
    const b = (req.body ?? {}) as { text?: unknown; mode?: unknown; target?: unknown; media?: unknown }
    const { sendBroadcast, parseTarget, parseMedia } = await import('../lib/broadcast-admin')
    const t = parseTarget(b.target)
    if (!t.ok) { res.status(t.status).json({ error: t.error }); return }
    const m = parseMedia(b.media)
    if (!m.ok) { res.status(m.status).json({ error: m.error }); return }
    // mode: 'self' — репетиция себе, 'dry' — только счёт получателей, иначе всей аудитории
    const opts = b.mode === 'self'
      ? { onlyTo: req.admin!.telegramId, target: t.data, media: m.data }
      : b.mode === 'dry' ? { dryRun: true, target: t.data, media: m.data } : { target: t.data, media: m.data }
    const r = await sendBroadcast(req.admin!.telegramId, b.text, opts)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  // ── Сегменты клиентов (перенос bot/admin/segments.ts) ─────────────────────
  router.get('/segments', safe(async (_req, res) => {
    const { listSegments } = await import('../lib/segments-admin')
    res.json(await listSegments())
  }))

  router.post('/segments', safe(async (req, res) => {
    const { createSegment } = await import('../lib/segments-admin')
    const r = await createSegment(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.put('/segments/:id', safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { renameSegment } = await import('../lib/segments-admin')
    const r = await renameSegment(req.admin!.telegramId, id, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true } : { error: r.error })
  }))

  // Удаление двигает клиентов между сегментами — только владелец
  router.delete('/segments/:id', ownerOnly, safe(async (req, res) => {
    const id = parseInt(String(req.params.id), 10)
    if (!Number.isInteger(id)) { res.status(422).json({ error: 'Неверный ID' }); return }
    const { deleteSegment } = await import('../lib/segments-admin')
    const r = await deleteSegment(req.admin!.telegramId, id)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  // ── AI-агент: пульт (перенос bot/admin/ai_settings.ts; логика агента не тронута) ──
  // Чтение — owner+manager (статус видят все); смена режима/расписания/ключа —
  // ownerOnly: это клиентское поведение ИИ.
  router.get('/ai-agent', safe(async (_req, res) => {
    const { getAIMode } = await import('../bot/ai/agent')
    const { getApiKeyValue } = await import('../lib/api-key-store')
    const [mode, schedule, dbKey] = await Promise.all([
      getAIMode(),
      getApiKeyValue('ai_schedule_enabled'),
      getApiKeyValue('openrouter_key'),
    ])
    // Ключ НИКОГДА не отдаём — только факт наличия
    res.json({ mode, scheduleEnabled: schedule === 'true', keySet: !!(dbKey || process.env.OPENROUTER_API_KEY) })
  }))

  router.post('/ai-agent/mode', ownerOnly, safe(async (req, res) => {
    const mode = String((req.body ?? {}).mode ?? '')
    if (!['off', 'manual', 'semi', 'auto'].includes(mode)) {
      res.status(422).json({ error: 'Неизвестный режим' }); return
    }
    const { setAIMode } = await import('../bot/ai/agent')
    await setAIMode(mode as 'off' | 'manual' | 'semi' | 'auto')
    void logAdminAction({ adminTelegramId: req.admin!.telegramId, action: 'update', entity: 'AIAgent', after: { mode } })
    await logSecurityEvent('ai_mode_changed', { mode, via: 'web' }, req.admin!.telegramId)
    res.json({ ok: true, mode })
  }))

  router.post('/ai-agent/schedule', ownerOnly, safe(async (req, res) => {
    const enabled = (req.body ?? {}).enabled === true
    const { getAIMode, setAIMode } = await import('../bot/ai/agent')
    const { setApiKeyValue } = await import('../lib/api-key-store')
    await setApiKeyValue('ai_schedule_enabled', enabled ? 'true' : 'false')
    let mode = await getAIMode()
    let switched: { from: string; mskHour: number } | null = null
    if (enabled) {
      // Как в боте: немедленная проверка МСК-часа с сохранением прежнего режима
      const mskHour = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Moscow' })).getHours()
      const isWorkHours = mskHour >= 11 && mskHour < 20
      if (!isWorkHours && mode !== 'auto' && mode !== 'off') {
        await setApiKeyValue('ai_mode_before_night', mode)
        await setAIMode('auto')
        switched = { from: mode, mskHour }
        mode = 'auto'
      }
    }
    void logAdminAction({ adminTelegramId: req.admin!.telegramId, action: 'update', entity: 'AIAgent', after: { schedule: enabled } })
    await logSecurityEvent('ai_mode_changed', { action: enabled ? 'schedule_on' : 'schedule_off', via: 'web' }, req.admin!.telegramId)
    res.json({ ok: true, enabled, mode, switched })
  }))

  // Ключ OpenRouter — write-only: принимаем и проверяем, назад не отдаём никогда
  router.post('/ai-agent/openrouter-key', ownerOnly, safe(async (req, res) => {
    const key = String((req.body ?? {}).key ?? '').trim()
    if (!key.startsWith('sk-or-') || key.length < 20) {
      res.status(422).json({ error: 'Ключ OpenRouter должен начинаться с «sk-or-»' }); return
    }
    // Живая проверка перед сохранением — как в боте
    try {
      const { default: OpenAI } = await import('openai')
      const test = new OpenAI({ baseURL: 'https://openrouter.ai/api/v1', apiKey: key })
      await test.chat.completions.create({
        model: 'anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: 'test' }],
        max_tokens: 5,
      })
    } catch {
      res.status(422).json({ error: 'Ключ не прошёл проверку OpenRouter — не сохранён' }); return
    }
    const { setApiKeyValue } = await import('../lib/api-key-store')
    await setApiKeyValue('openrouter_key', key)
    process.env.OPENROUTER_API_KEY = key
    ;(await import('../bot/ai/agent')).reinitClient(key)
    ;(await import('../lib/ai-parser')).reinitClient(key)
    // Обогащение тоже кэширует клиента: без сброса оно до рестарта ходило бы
    // со старым ключом и отвечало «ключ отозван» уже после замены.
    ;(await import('../lib/enrich')).reinitEnrichClient(key)
    await logSecurityEvent('ai_key_changed', { via: 'web' }, req.admin!.telegramId)
    res.json({ ok: true })
  }))

  // ── Команда магазина: кто имеет доступ (owner-only) ───────────────────────
  router.get('/team', ownerOnly, safe(async (req, res) => {
    const { listTeam } = await import('../lib/admin-team')
    res.json(await listTeam(req.admin!.telegramId))
  }))

  router.post('/team', ownerOnly, safe(async (req, res) => {
    const { addTeamMember } = await import('../lib/admin-team')
    const r = await addTeamMember(req.admin!.telegramId, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...(r.data as object) } : { error: r.error })
  }))

  router.put('/team/:telegramId', ownerOnly, safe(async (req, res) => {
    const id = String(req.params.telegramId ?? '')
    if (!/^\d{5,15}$/.test(id)) { res.status(422).json({ error: 'Неверный Telegram ID' }); return }
    const { updateTeamMember } = await import('../lib/admin-team')
    const r = await updateTeamMember(req.admin!.telegramId, id, (req.body ?? {}) as Record<string, unknown>)
    res.status(r.status).json(r.ok ? { ok: true, ...((r.data as object) ?? {}) } : { error: r.error })
  }))

  // ── Синк (PR-4): журнал прогонов + ручной запуск ──────────────────────────
  router.get('/sync-runs', safe(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 100)
    const runs = await prisma.syncRun.findMany({ orderBy: { startedAt: 'desc' }, take: limit })
    res.json(runs)
  }))

  // ── Поставщики (PR-5) ─────────────────────────────────────────────────────
  router.get('/suppliers', safe(listSuppliers))
  router.post('/suppliers', safe(createSupplier))
  router.put('/suppliers/:id', safe(updateSupplier))
  router.post('/suppliers/:id/deactivate', ownerOnly, safe(setSupplierActive(false)))
  router.post('/suppliers/:id/activate', ownerOnly, safe(setSupplierActive(true)))

  router.post('/sync', safe(async (req, res) => {
    // Долгий прогон (десятки секунд) — не держим запрос: конкурентность закрыта
    // advisory-lock'ом внутри syncProductsFromSheets, повторный тап просто скипнется.
    const admin = req.admin!
    const { syncProductsFromSheets } = await import('../lib/sheets-sync')
    void syncProductsFromSheets(undefined, { trigger: 'manual', startedBy: admin.telegramId })
      .catch(e => log.error('Manual sync from admin API failed', { error: e instanceof Error ? e.message : String(e) }))
    void logAdminAction({ adminTelegramId: admin.telegramId, action: 'sync_trigger', entity: 'SyncRun' })
    res.status(202).json({ started: true })
  }))

  return router
}
