/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { deepEquals } from 'wdc-framework-domain'

import type { MemoryTable } from './MemoryTable.js'

/** What {@link diffChildren} wrote. */
export interface ChildDiff {
    readonly inserted: number
    readonly updated: number
    readonly deleted: number
}

/** How {@link diffChildren} turns the items into rows. */
export interface DiffChildrenOptions<Row, Item> {
    /**
     * The row the item stands for at `index` (0-based): its columns, with the parent's key and the position. `current`
     * is the row stored at that position, when there is one — keep its key (an owned list keyed by an id of its own),
     * or derive the key from the parent and the position.
     */
    row(item: Item, index: number, current: Readonly<Row> | undefined): Row
    /**
     * Whether the stored row already is the wanted one. Default: every column of the wanted row equals the stored one
     * (by content; `null` and `undefined` alike) — columns the wanted row does not have are not compared.
     */
    same?(current: Readonly<Row>, wanted: Row): boolean
}

function sameColumns<Row extends object>(current: Readonly<Row>, wanted: Row): boolean {
    for (const [name, value] of Object.entries(wanted)) {
        if (!deepEquals((current as Record<string, unknown>)[name] ?? null, value ?? null)) return false
    }
    return true
}

/**
 * Writes an **owned list** (the child rows of one parent, ordered by position) as a positional diff, instead of
 * deleting the parent's rows and inserting them again:
 *
 * - the position that exists on both sides and changed is **updated** (a patch: the columns the wanted row does not
 *   have — a translation column of another language — are kept);
 * - a position that holds the same row is left alone;
 * - the positions beyond the stored ones are **inserted**; the stored ones beyond the items are **deleted** (first, so
 *   that their keys are free).
 *
 * Every write goes through the table, so inside a transaction it is journaled and undone on rollback.
 *
 * ```ts
 * const current = events.filter((r) => r.visitId === visit.id).sort((a, b) => a.pos - b.pos)
 * diffChildren(events, current, visit.events, {
 *     row: (event, i) => ({ id: `${visit.id}:${i + 1}`, visitId: visit.id, pos: i + 1, kind: event.kind })
 * })
 * ```
 *
 * @param current - the parent's stored rows, **in position order**
 * @param items - the list as it must be (`null`/`undefined` is empty)
 */
export function diffChildren<Row extends object, K, Item>(
    table: MemoryTable<Row, K>,
    current: readonly Readonly<Row>[],
    items: Iterable<Item> | null | undefined,
    options: DiffChildrenOptions<Row, Item>
): ChildDiff {
    const wanted = items == null ? [] : [...items]
    const same = options.same ?? sameColumns
    let deleted = 0
    for (let i = wanted.length; i < current.length; i++) {
        if (table.delete(table.keyOf(current[i] as Row))) deleted++
    }
    let updated = 0
    let inserted = 0
    wanted.forEach((item, i) => {
        const stored = i < current.length ? current[i] : undefined
        const row = options.row(item, i, stored)
        if (stored === undefined) {
            table.insert(row)
            inserted++
        } else if (!same(stored, row)) {
            if (table.patch(table.keyOf(stored as Row), row)) updated++
        }
    })
    return { inserted, updated, deleted }
}
