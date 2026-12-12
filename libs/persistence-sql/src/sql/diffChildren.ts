/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { and, type Condition } from './Field.js'
import { deleteFrom, insertInto, update, type ColumnSetter, type SqlExecutor } from './Statement.js'
import type { Column, Table } from './Table.js'

/**
 * An owned list stored as child rows, one per position: what {@link diffChildren} needs to write it.
 *
 * @typeParam T the child table
 * @typeParam I the item type
 * @typeParam K the owner's key type
 */
export interface ChildListSpec<T extends Table, I, K> {
    /** The child table. */
    readonly table: T
    /** The column of the child holding the owner's key. */
    readonly ownerColumn: Column<K>
    /** The owner's key. */
    readonly ownerKey: K
    /**
     * The column of the child holding the item's position in the list, from 1: the stored row of a position is found
     * by the owner's key and the position. Give this or {@link key}.
     */
    readonly positionColumn?: Column<number>
    /**
     * For a list without a position column (the rows ordered by a key of their own): the stored row of a position is
     * found by its key, `of(oldItems[i])` — as the memory `diffChildren` writes by each stored row's key. A new row's
     * key is the `write`'s to set (or the column's default).
     */
    readonly key?: { readonly column: Column<unknown>; readonly of: (old: I) => unknown }
    /**
     * The list as stored (as last read). `null`/`undefined`: not known — every row of the owner is deleted and the new
     * list inserted again.
     */
    readonly oldItems: readonly I[] | null | undefined
    /** The list to store; `null`/`undefined` stores an empty list. */
    readonly newItems: readonly I[] | null | undefined
    /**
     * Writes the item's columns (the owner key and the position are written by the helper) — the memory `write`
     * returns the whole row instead. On an insert `old` is `undefined`: write everything; on an update it is the item
     * stored at that position: write what changed — a column left alone keeps its value (a translation of another
     * language, say). `index` is the item's position, from 0.
     */
    readonly write: (row: ColumnSetter, item: I, old: I | undefined, index: number) => void
    /** Whether the item at a position changed; a structural comparison by default. */
    readonly changed?: (newItem: I, oldItem: I) => boolean
    /** At most this many rows per `INSERT` (the bound parameters of one statement are limited); 1000 by default. */
    readonly batchSize?: number
}

/** What {@link diffChildren} did. */
export interface ChildListDiff {
    readonly inserted: number
    readonly updated: number
    readonly deleted: number
}

/** Structural equality of plain values: primitives, dates, byte arrays, arrays and plain objects. */
export function sameValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
        // null and undefined are the same absence
        return a == null && b == null
    }
    if (a instanceof Date || b instanceof Date) {
        return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    }
    if (a instanceof Uint8Array || b instanceof Uint8Array) {
        return (
            a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i])
        )
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]))
    }
    const ra = a as Record<string, unknown>
    const rb = b as Record<string, unknown>
    const keys = new Set([...Object.keys(ra), ...Object.keys(rb)])
    for (const key of keys) {
        if (!sameValue(ra[key], rb[key])) return false
    }
    return true
}

/**
 * Writes an owned list (a customer's phones, a visit's events) as the difference from what is stored, position by
 * position: the positions whose item changed are updated, the new tail is inserted (one multi-row `INSERT`), the
 * positions beyond the new length are deleted. Rows that did not change are not touched.
 *
 * Unlike deleting the owner's rows and inserting the list again, the columns the item does not carry survive — the
 * translations into the other languages of a translatable text, a column only the database fills.
 *
 * ```ts
 * await diffChildren(executor, {
 *     table: EN_VISIT_EVENT,
 *     ownerColumn: EN_VISIT_EVENT.VISIT_ID,
 *     ownerKey: visit.id,
 *     positionColumn: EN_VISIT_EVENT.POS,
 *     oldItems: oldVisit?.events,
 *     newItems: visit.events,
 *     write: (row, event, old) => {
 *         if (old === undefined || event.at !== old.at) row.set(EN_VISIT_EVENT.AT, event.at)
 *         if (old === undefined || event.note !== old.note) row.set(languageColumn, event.note)
 *         if (old === undefined) row.set(EN_VISIT_EVENT.NOTE, event.note) // a new row: the default language too
 *     }
 * })
 * ```
 */
export async function diffChildren<T extends Table, I, K>(
    executor: SqlExecutor,
    spec: ChildListSpec<T, I, K>
): Promise<ChildListDiff> {
    const { table, ownerColumn, ownerKey, positionColumn, key } = spec
    if ((positionColumn === undefined) === (key === undefined)) {
        throw new Error('diffChildren: give either the positionColumn or the key')
    }
    const newItems = spec.newItems ?? []
    const changed = spec.changed ?? ((a: I, b: I) => !sameValue(a, b))
    /** The stored row of position `i` (0-based), holding `old`. */
    const at = (i: number, old: I): Condition =>
        positionColumn !== undefined
            ? and(ownerColumn.eq(ownerKey), positionColumn.eq(i + 1))
            : and(ownerColumn.eq(ownerKey), key!.column.eq(key!.of(old)))

    let deleted = 0
    let oldItems: readonly I[]
    if (spec.oldItems == null) {
        deleted = await deleteFrom(table).where(ownerColumn.eq(ownerKey)).execute(executor)
        oldItems = []
    } else {
        oldItems = spec.oldItems
        if (oldItems.length > newItems.length) {
            const beyond =
                positionColumn !== undefined
                    ? positionColumn.gt(newItems.length)
                    : key!.column.in(oldItems.slice(newItems.length).map((old) => key!.of(old)))
            deleted = await deleteFrom(table).where(ownerColumn.eq(ownerKey), beyond).execute(executor)
        }
    }

    let updated = 0
    const common = Math.min(oldItems.length, newItems.length)
    for (let i = 0; i < common; i++) {
        const item = newItems[i]
        const old = oldItems[i]
        if (!changed(item, old)) continue
        const step = update(table)
        spec.write(step, item, old, i)
        if (!step.hasValues()) continue
        updated += await step.where(at(i, old)).execute(executor)
    }

    let inserted = 0
    const batch = Math.max(1, spec.batchSize ?? 1000)
    for (let from = common; from < newItems.length; from += batch) {
        const rows = newItems.slice(from, Math.min(from + batch, newItems.length))
        inserted += await insertInto(table)
            .values(rows, (row, item, index) => {
                row.set(ownerColumn, ownerKey)
                if (positionColumn !== undefined) row.set(positionColumn, from + index + 1)
                spec.write(row, item, undefined, from + index)
            })
            .execute(executor)
    }
    return { inserted, updated, deleted }
}
