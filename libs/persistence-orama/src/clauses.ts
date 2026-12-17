/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The pieces of the clauses the library sends, read alike by the executor and by the test of a nested list's elements.

import { InvalidRequestException, UnsupportedOperationException } from 'wdc-persistence-domain'

import { BACKEND } from './OramaIndex.js'

export type Obj = { readonly [key: string]: unknown }

/** A feature Orama has no index for, refused by name. */
export function unsupported(feature: string): UnsupportedOperationException {
    return new UnsupportedOperationException(feature, BACKEND)
}

export const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value])

/** The single field and its parameters of a clause such as `{ term: { field: value } }`. */
export function single(body: unknown, clause: string): [string, unknown] {
    const entries = Object.entries((body ?? {}) as Obj)
    if (entries.length !== 1) throw new InvalidRequestException(`${clause} takes one field`)
    return entries[0]!
}

/** The value of a `prefix` or `wildcard` clause, refused case-insensitive (the folded subfield is the way). */
export function clauseValue(params: unknown, clause: string): unknown {
    if (typeof params !== 'object' || params === null) return params
    const p = params as Obj
    if (p['case_insensitive'] === true) throw unsupported(`${clause} with case_insensitive`)
    return p['value'] ?? p['wildcard']
}

/** The literal of a `*literal*` wildcard, its escapes undone; `undefined` for any other pattern. */
export function containsPattern(pattern: string): string | undefined {
    if (pattern.length < 2 || !pattern.startsWith('*') || !pattern.endsWith('*')) return undefined
    const body = pattern.slice(1, -1)
    let out = ''
    for (let i = 0; i < body.length; i++) {
        const ch = body[i]!
        if (ch === '\\') {
            const next = body[i + 1]
            if (next === undefined) return undefined
            out += next
            i++
        } else if (ch === '*' || ch === '?') {
            return undefined
        } else {
            out += ch
        }
    }
    return out
}
