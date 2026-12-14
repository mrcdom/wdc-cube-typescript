/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException, UnsupportedOperationException } from 'wdc-persistence-domain'

const TOKENS = /yyyy|MM|dd|HH|mm|ss|SSS|'[^']*'|./g

/**
 * The epoch milliseconds of a date as Elasticsearch reads it: in the field's `format` (the patterns `yyyy`, `MM`,
 * `dd`, `HH`, `mm`, `ss`, `SSS`, and literal characters), in UTC; without a format, an ISO text or epoch
 * milliseconds (`strict_date_optional_time||epoch_millis`).
 */
export function parseDate(value: unknown, format: string | undefined, field: string): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime()
    if (typeof value !== 'string') throw invalid(value, field)
    if (format === undefined || /date_optional_time|epoch_millis/.test(format)) {
        if (/^-?\d+$/.test(value)) return Number(value)
        const ms = Date.parse(value)
        if (!Number.isFinite(ms)) throw invalid(value, field)
        return ms
    }
    if (format.includes('||')) {
        throw new UnsupportedOperationException(`the date format ${format}`, 'orama')
    }
    const parts = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0, S: 0 }
    let at = 0
    for (const token of format.match(TOKENS) ?? []) {
        const width =
            token === 'yyyy' ? 4 : token === 'SSS' ? 3 : token.length === 2 && /^[A-Za-z]+$/.test(token) ? 2 : 0
        if (width > 0) {
            const digits = value.slice(at, at + width)
            if (!/^\d+$/.test(digits) || digits.length !== width) throw invalid(value, field)
            parts[token[0] as keyof typeof parts] = Number(digits)
            at += width
            continue
        }
        const literal = token.startsWith("'") ? token.slice(1, -1) : token
        if (/^[A-Za-z]$/.test(literal)) {
            throw new UnsupportedOperationException(`the date pattern ${token} (format ${format})`, 'orama')
        }
        if (value.slice(at, at + literal.length) !== literal) throw invalid(value, field)
        at += literal.length
    }
    if (at !== value.length) throw invalid(value, field)
    const ms = Date.UTC(parts.y, parts.M - 1, parts.d, parts.H, parts.m, parts.s, parts.S)
    const back = new Date(ms)
    if (back.getUTCMonth() !== parts.M - 1 || back.getUTCDate() !== parts.d) throw invalid(value, field)
    return ms
}

function invalid(value: unknown, field: string): InvalidRequestException {
    return new InvalidRequestException(`the field ${field} takes a date, not ${JSON.stringify(value)}`)
}
