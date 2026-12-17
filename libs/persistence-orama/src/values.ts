/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The values of a document's source as the index reads them.

/** The value at a dotted path: a key with the dots, or the inner objects. */
export function valueAt(source: unknown, path: string): unknown {
    if (typeof source !== 'object' || source === null) return undefined
    const record = source as { [key: string]: unknown }
    if (path in record) return record[path]
    const dot = path.indexOf('.')
    return dot < 0 ? undefined : valueAt(record[path.slice(0, dot)], path.slice(dot + 1))
}

/** A value as the text a keyword holds: a text as it is, a number or a boolean written, anything else as JSON. */
export function textOf(value: unknown): string {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
    return JSON.stringify(value) ?? ''
}

/** Whether a value is there: not null, not absent, not an empty list. */
export function present(value: unknown): boolean {
    return value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)
}
