import type { Context, Telegraf } from 'telegraf'
import type { InlineKeyboardButton } from 'telegraf/types'
import {
  getClientWelcomeText, getPriceMenuStore, refreshPriceMessages, splitPriceText, stripRepeatedHeading,
  WELCOME_NODE, type PriceMenuPage, type PriceRefreshResult,
} from './price-menu'
import type { PriceMenuStore } from './price-menu-store'
import { MAX_INPUT_TEXT, TELEGRAM_TEXT_LIMIT } from './price-menu-store'

type Input = {
  action: 'add' | 'title' | 'text' | 'append' | 'welcome'
  id: string
  revision: number
  prompt: number
  expires: number
}
type Draft = { action: Input['action']; id: string; value: string }

// Same explicit administrators as the existing legacy bot management panel.
function canEdit(ctx: Context): boolean {
  return ctx.chat?.type === 'private' && !!ctx.from
    && (process.env.ADMIN_IDS ?? '').split(',').map(id => id.trim()).includes(String(ctx.from.id))
}

/**
 * Текст раздела показываем целиком, пока он помещается в сообщение админки.
 * Если текст длиннее — начало и пометка: сколько символов всего и в скольких
 * сообщениях покупатель получит текст целиком.
 */
function preview(text: string | undefined, budget: number, buyerLimit: number): string {
  if (text === undefined) return 'Текст пока не заполнен.'
  if (text.length <= budget) return text
  const parts = splitPriceText(text, Math.max(1, buyerLimit)).length
  const note = `… (всего ${text.length} символов, покупатель получит текст целиком, сообщений: ${parts})`
  const room = Math.max(0, budget - note.length)
  return `${text.slice(0, room)}${note}`
}

/** Собирает сообщение админки так, чтобы оно не превысило предел одного сообщения Telegram. */
function compose(head: string, text: string | undefined, tail: string, buyerLimit: number, reserve = 0): string {
  const budget = TELEGRAM_TEXT_LIMIT - head.length - tail.length - reserve
  return `${head}${preview(text, budget, buyerLimit)}${tail}`
}

/** Частичное обновление не считается выполненным: администратор видит, что именно не удалось. */
function partialNotice(result: PriceRefreshResult): string {
  const parts = ['⚠️ У ' + result.partial + ' покупателей раздел обновился не полностью.']
  if (result.mainFailed > 0) {
    parts.push('Главное сообщение переписать не удалось: ' + result.mainFailed
      + ' — покупатель видит прежний текст раздела.')
  }
  if (result.stale > 0) parts.push('Старых сообщений убрать не удалось: ' + result.stale + '.')
  if (result.tooOld > 0) {
    parts.push('Из них старше 48 часов: ' + result.tooOld + ' — Telegram их удалить не даёт.')
    if (result.cleared > 0) {
      parts.push('Очищено, чтобы покупатель не видел старые цены: ' + result.cleared + '.')
    }
    if (result.cleared < result.tooOld) {
      parts.push('Очистить не удалось: ' + (result.tooOld - result.cleared)
        + ' — покупатель продолжает видеть старый текст.')
    }
  }
  if (result.stale > 0) parts.push('Бот запомнил эти сообщения и попробует убрать их при следующей правке.')
  return parts.join(' ')
}

function editor(store: PriceMenuStore, requestedId: string, reserve = 0): PriceMenuPage {
  const { nodes } = store.snapshot()
  const id = Object.prototype.hasOwnProperty.call(nodes, requestedId) ? requestedId : 'root'
  const node = nodes[id]!
  const rows: InlineKeyboardButton[][] = (node.children ?? []).map(child => [
    { text: nodes[child]!.title, callback_data: `pm:view:${child}` },
  ])
  if (id === 'root') rows.unshift([{ text: '👋 Приветствие покупателя', callback_data: 'pm:welcome:root' }])
  rows.push(
    [{ text: '➕ Добавить кнопку', callback_data: `pm:add:${id}` }],
    [{ text: '✏️ Название', callback_data: `pm:title:${id}` }, { text: '📝 Текст прайса', callback_data: `pm:text:${id}` }],
  )
  if (node.text !== undefined) {
    rows.push([{ text: '➕ Дописать текст прайса', callback_data: `pm:append:${id}` }])
  }
  rows.push([{ text: '👁 Посмотреть прайс', callback_data: `price:quick:${id}` }])
  if (id !== 'root') rows.push([{ text: '🗑 Удалить кнопку', callback_data: `pm:confirm:${id}` }])
  rows.push([{ text: 'Назад', callback_data: id === 'root' ? 'price:quick:home' : `pm:view:${node.parent}` }])
  return {
    text: compose(
      `Управление прайсом · ${node.title}\n\n`,
      node.text === undefined ? undefined : stripRepeatedHeading(node.title, node.text),
      '\n\nВыберите подраздел или действие. Изменения сохраняются после вашего ответа.',
      TELEGRAM_TEXT_LIMIT - `${node.title}\n\n`.length,
      reserve,
    ),
    reply_markup: { inline_keyboard: rows },
  }
}

/** Показывает ошибку и оставляет текст черновиком: его можно сохранить повторно. */
async function replyWithDraft(ctx: Context, draft: Draft, error?: string): Promise<void> {
  await ctx.reply(`${error ? error + '\n\n' : ''}Текст сохранён как черновик — его можно сохранить повторно.`, {
    reply_markup: { inline_keyboard: [[{ text: '💾 Сохранить черновик', callback_data: `pm:commit:${draft.action}:${draft.id}` }]] },
  })
}

export function registerPriceMenuAdmin(bot: Telegraf, resolveStore: () => PriceMenuStore = getPriceMenuStore): void {
  const inputs = new Map<number, Input>()
  const drafts = new Map<number, Draft>()
  bot.command('price_menu', async ctx => {
    if (!canEdit(ctx)) { await ctx.reply('Управление прайсом доступно администратору.'); return }
    inputs.delete(ctx.from.id)
    drafts.delete(ctx.from.id)
    const page = editor(resolveStore(), 'root')
    await ctx.reply(page.text, { reply_markup: page.reply_markup })
  })
  bot.on('callback_query', async (ctx, next) => {
    const query = ctx.callbackQuery
    if (!('data' in query) || !query.data.startsWith('pm:')) return next()
    const msg = query.message
    if (!canEdit(ctx) || !msg || msg.date === 0 || !('text' in msg)
      || msg.from?.id !== ctx.botInfo.id || 'forward_origin' in msg) {
      await ctx.answerCbQuery('Управление доступно администратору в личном чате.'); return
    }
    const match = /^pm:(view|add|title|text|append|welcome|commit|confirm|delete|cancel):([a-z0-9_]+)(?::(\d+))?$/.exec(query.data)
    await ctx.answerCbQuery()
    if (!match) return
    const action = match[1]!, id = match[2]!
    inputs.delete(ctx.from.id)
    const store = resolveStore()
    const data = store.snapshot()
    const node = Object.prototype.hasOwnProperty.call(data.nodes, id) ? data.nodes[id] : undefined
    if (!node) {
      const page = editor(store, 'root')
      await ctx.editMessageText(page.text, { reply_markup: page.reply_markup }); return
    }
    let page: PriceMenuPage
    if (action === 'commit') {
      // Черновик: ответ без «Ответить» — сохраняем ровно то, что админ написал.
      const draft = drafts.get(ctx.from.id)
      if (!draft) { await ctx.reply('Черновика нет. Ответьте на запрос или напишите текст заново.'); return }
      const saved = await saveText(ctx, store, draft.action, draft.id, draft.value, data.revision)
      if (saved.ok) { drafts.delete(ctx.from.id); return }
      await replyWithDraft(ctx, draft, saved.error)
      return
    } else if (action === 'welcome' && id !== 'root') return
    else if (action === 'add' || action === 'title' || action === 'text' || action === 'append' || action === 'welcome') {
      const prompt = action === 'welcome'
        ? compose(
            'Сейчас покупатели видят:\n\n',
            getClientWelcomeText(store),
            `\n\nОтветьте на это сообщение новым приветствием (до ${MAX_INPUT_TEXT} символов). Переносы строк и эмодзи сохранятся.`,
            TELEGRAM_TEXT_LIMIT,
            'Приветствие покупателя\n\n'.length + '\nОтмена: /cancel'.length,
          )
        : action === 'add' ? 'Ответьте на это сообщение названием новой кнопки (до 64 символов).'
        : action === 'title' ? 'Ответьте на это сообщение новым названием кнопки (до 64 символов).'
        : action === 'append'
          ? 'Ответьте на это сообщение продолжением текста прайса. Оно добавится к уже сохранённому тексту раздела. Переносы строк и эмодзи сохранятся.'
          : `Ответьте на это сообщение текстом прайса (до ${MAX_INPUT_TEXT} символов; длинный список — частями через «Дописать текст прайса»). Переносы строк и эмодзи сохранятся. Чтобы очистить текст, отправьте «-».`
      const sent = await ctx.reply(`${action === 'welcome' ? 'Приветствие покупателя' : node.title}\n\n${prompt}\nОтмена: /cancel`, {
        reply_markup: { force_reply: true, selective: true },
      })
      inputs.set(ctx.from.id, { action, id, revision: data.revision, prompt: sent.message_id, expires: Date.now() + 15 * 60_000 })
      return
    } else if (action === 'confirm' && id !== 'root') {
      page = { text: `Удалить кнопку «${node.title}»?\n\nБудут удалены также все её подразделы и тексты прайса.`, reply_markup: { inline_keyboard: [
        [{ text: 'Да, удалить', callback_data: `pm:delete:${id}:${data.revision}` }],
        [{ text: 'Отмена', callback_data: `pm:cancel:${id}` }],
      ] } }
    } else if (action === 'delete') {
      if (match[3] === undefined) return
      const removed = [...Object.keys(data.nodes)].filter(nodeId => {
        let cur: string | undefined = nodeId
        while (cur) {
          if (cur === id) return true
          cur = data.nodes[cur]?.parent
        }
        return false
      })
      try { page = editor(store, store.change({ action: 'delete', id }, Number(match[3]))) }
      catch (error) { await ctx.reply(error instanceof Error ? error.message : 'Не удалось сохранить прайс.'); return }
      const refreshed = await refreshPriceMessages(ctx.telegram, [...removed, data.nodes[id]?.parent ?? 'root'])
      if (refreshed.partial > 0) await ctx.reply(partialNotice(refreshed))
    } else page = editor(store, id)
    try { await ctx.editMessageText(page.text, { reply_markup: page.reply_markup }) }
    catch (error) {
      const r = (error as { response?: { error_code?: number; description?: string } }).response
      if (r?.error_code !== 400 || !r.description?.startsWith('Bad Request: message is not modified')) throw error
    }
  })
  bot.on('text', async (ctx, next) => {
    const input = inputs.get(ctx.from.id)
    if (!input) return next()
    if (!canEdit(ctx)) { inputs.delete(ctx.from.id); return next() }
    const text = ctx.message.text
    const isReply = ctx.message.reply_to_message?.message_id === input.prompt
    const cancel = /^\/cancel(?:@\w+)?(?:\s|$)/.test(text)
    if (text.startsWith('/') && (input.action !== 'welcome' || !isReply || cancel)) {
      inputs.delete(ctx.from.id)
      drafts.delete(ctx.from.id)
      if (cancel) { await ctx.reply('Изменение отменено. /price_menu — управление прайсом.'); return }
      return next()
    }
    if (!isReply) {
      // Ответ не привязан к запросу: написанное не теряем — держим черновик.
      // Само сообщение уходит дальше по прежнему маршруту (CRM) — как было раньше.
      drafts.set(ctx.from.id, { action: input.action, id: input.id, value: text })
      await ctx.reply('Текст сохранён как черновик. Нажмите «Сохранить черновик» или ответьте на запрос выше.', {
        reply_markup: { inline_keyboard: [[{ text: '💾 Сохранить черновик', callback_data: `pm:commit:${input.action}:${input.id}` }]] },
      })
      return next()
    }
    inputs.delete(ctx.from.id)
    if (input.expires < Date.now()) { await ctx.reply('Время ввода истекло. Откройте /price_menu заново.'); return }
    const store = resolveStore()
    // Написанное не теряем: при неудаче текст остаётся черновиком.
    drafts.set(ctx.from.id, { action: input.action, id: input.id, value: text })
    const saved = await saveText(ctx, store, input.action, input.id, text, input.revision)
    if (saved.ok) { drafts.delete(ctx.from.id); return }
    await replyWithDraft(ctx, { action: input.action, id: input.id, value: text }, saved.error)
  })

  /** Сохраняет текст и обновляет ранее отправленные покупателям сообщения. */
  async function saveText(
    ctx: Context,
    store: PriceMenuStore,
    action: Input['action'],
    id: string,
    value: string,
    revision: number,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const savedId = store.change({ action, id, value }, revision)
      const node = store.snapshot().nodes[savedId]
      const length = node?.text?.length ?? 0
      if (action === 'welcome') {
        await ctx.reply(compose(
          `Приветствие сохранено (${getClientWelcomeText(store).length} символов). Покупатели увидят:\n\n`,
          getClientWelcomeText(store),
          '',
          TELEGRAM_TEXT_LIMIT,
        ), {
          reply_markup: { inline_keyboard: [[{ text: 'К управлению прайсом', callback_data: 'pm:view:root' }]] },
        })
        const refreshed = await refreshPriceMessages(ctx.telegram, [WELCOME_NODE])
        if (refreshed.partial > 0) await ctx.reply(partialNotice(refreshed))
        return { ok: true }
      }
      const prefix = `Сохранено.${length ? ` Текст раздела — ${length} символов.` : ''}\n\n`
      const page = editor(store, savedId, prefix.length)
      await ctx.reply(`${prefix}${page.text}`, { reply_markup: page.reply_markup })
      // Ранее отправленные сообщения с этим разделом приводим к тому же тексту.
      const refreshed = await refreshPriceMessages(ctx.telegram, [savedId, store.snapshot().nodes[savedId]?.parent ?? 'root'])
      if (refreshed.partial > 0) await ctx.reply(partialNotice(refreshed))
    return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Не удалось сохранить прайс. Откройте /price_menu и повторите.' }
    }
  }
}
