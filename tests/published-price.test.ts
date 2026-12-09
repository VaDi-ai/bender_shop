/**
 * Витрина показывает опубликованное ровно как опубликовано — без шаблонов.
 *
 * Решение владелицы (09.12.2026): то, что опубликовано, выводится ровно так,
 * как опубликовано. Шаблоны поверх прайса, которые убраны из витрины:
 *   - клиентская нормализация регистра атрибутов (normalizeAttrCase);
 *   - подмена подписи значения («2 SIM» → «Dual SIM», displayAttrVal);
 *   - значения пикера и чипов из агрегата товара вместо опубликованных строк;
 *   - цена «от …» поверх единственной опубликованной цены;
 *   - подстановка одной строки вместо всех совместимых.
 *
 * Тест работает с РЕАЛЬНЫМ кодом витрины: блок между PURE-VARIANT-MATCH-START/END
 * в webapp/index.html извлекается и выполняется как есть.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

const root = path.join(__dirname, '..')
const html = fs.readFileSync(path.join(root, 'webapp/index.html'), 'utf8')
const m = html.match(/\/\/ ─── PURE-VARIANT-MATCH-START ─+([\s\S]*?)\/\/ ─── PURE-VARIANT-MATCH-END ─+/)
if (!m) throw new Error('PURE-VARIANT-MATCH блок не найден в webapp/index.html')

/* eslint-disable @typescript-eslint/no-explicit-any */
const helpers = new Function(
  `const fmt = (n) => Number(n).toLocaleString('ru-RU')\n${m[1]}\n  return { attrMatchKey, variantMatchesSelected, attributeKeysFromVariants, attributeValuesFromVariants, priceLabel }`,
)() as any
const { attrMatchKey, variantMatchesSelected, attributeKeysFromVariants, attributeValuesFromVariants, priceLabel } = helpers

describe('значения атрибутов показываются как опубликовано', () => {
  it('регистр и порядок — как в строках, дубли схлопываются только точные', () => {
    const variants = [
      { attributes: { 'Память': '512Gb', 'Цвет': 'Black' } },
      { attributes: { 'Память': '512GB', 'Цвет': 'Black' } },
      { attributes: { 'Память': '512Gb', 'Цвет': 'White' } },
    ]
    expect(attributeValuesFromVariants(variants, 'Память')).toEqual(['512Gb', '512GB'])
  })

  it('ключи берутся из строк, служебные (fullName, Регион) не показываются', () => {
    const variants = [
      { attributes: { 'Память': '1TB', fullName: 'iPhone 18 Pro 1TB', 'Регион': 'RU' } },
      { attributes: { 'Цвет': 'Black' } },
    ]
    expect(attributeKeysFromVariants(variants)).toEqual(['Память', 'Цвет'])
  })

  it('сопоставление регистронезависимое — вывод при этом не меняется', () => {
    const v = { attributes: { 'Память': '512Gb' } }
    expect(attrMatchKey('512Gb')).toBe(attrMatchKey('512GB'))
    expect(variantMatchesSelected(v, { 'Память': '512GB' })).toBe(true)
    expect(v.attributes['Память']).toBe('512Gb')
  })
})

describe('цена — по опубликованным строкам', () => {
  it('одна опубликованная цена — без «от»', () => {
    const p = { price: '100', variants: [{ price: '188000' }, { price: '188000' }] }
    expect(priceLabel(p).text.replace(/\u00A0/g, ' ')).toBe('188 000 ₽')
  })

  it('разные цены — от минимума', () => {
    const p = { price: '100', variants: [{ price: '188000' }, { price: '198000' }] }
    expect(priceLabel(p).text.replace(/\u00A0/g, ' ')).toBe('от 188 000 ₽')
  })
})

describe('шаблоны поверх прайса убраны из витрины', () => {
  it('клиентской нормализации регистра больше нет', () => {
    expect(html).not.toContain('normalizeAttrCase')
  })

  it('подписи значений не подменяются', () => {
    expect(html).not.toContain('displayAttrVal(')
  })

  it('список опубликованных строк выводится в модалке', () => {
    expect(html).toContain('modalVariantList')
    expect(html).toContain('renderModalVariantList')
  })

  it('отбор витрины по наличию не тронут — это отдельная сущность', () => {
    const server = fs.readFileSync(path.join(root, 'api/server.ts'), 'utf8')
    expect(server).toContain('VISIBLE_VARIANT_WHERE')
    expect(server).not.toContain('publishedVariantWhere')
  })
})
