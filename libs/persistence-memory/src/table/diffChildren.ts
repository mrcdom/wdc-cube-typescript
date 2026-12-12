/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { deepEquals } from 'wdc-persistence-domain'

import type { MemoryTable } from './MemoryTable.js'

/** What {@link diffChildren} wrote — the same result as the SQL `diffChildren`. */
export interface ChildListDiff {
    readonly inserted: number
    readonly updated: number
    readonly deleted: number
}

/**
 * An owned list stored as child rows, one per position: what {@link diffChildren} needs to write it — the counterpart
 * of the SQL `ChildListSpec`. SQL addresses the stored rows by the owner's key and the position column; memory is
 * given them (`oldRows`), and writes by each one's key.
 *
 * @typeParam Row the child row
 * @typeParam I the item type
 */
export interface ChildListSpec<Row extends object, K, I> {
    /** The child table. */
    readonly table: MemoryTable<Row, K>
    /**
     * The list as stored: the owner's rows, **in position order** (SQL: `oldItems`, the rows found by the owner's key
     * and ordered by the position column).
     */
    readonly oldRows: readonly Readonly<Row>[]
    /** The list to store; `null`/`undefined` stores an empty list. */
    readonly newItems: Iterable<I> | null | undefined
    /**
     * The row the item stands for at `index` (0-based): its columns, with the owner's key and the position (the SQL
     * helper writes those two itself). On an insert `old` is `undefined`; on an update it is the row stored at that
     * position — keep its key (an owned list keyed by an id of its own), or derive it from the owner and the position.
     * On an update the row is a patch: a column it does not have keeps its value (a translation of another language).
     */
    readonly write: (item: I, index: number, old: Readonly<Row> | undefined) => Row
    /**
     * Whether the row at a position changed. Default: some column of the new row differs from the stored one (by
     * content; `null` and `undefined` alike) — columns the new row does not have are not compared.
     */
    readonly changed?: (newRow: Row, oldRow: Readonly<Row>) => boolean
}

function changedColumns<Row extends object>(newRow: Row, oldRow: Readonly<Row>): boolean {
    for (const [name, value] of Object.entries(newRow)) {
        if (!deepEquals((oldRow as Record<string, unknown>)[name] ?? null, value ?? null)) return true
    }
    return false
}

/**
 * Writes an **owned list** (the child rows of one owner, ordered by position) as a positional diff, instead of
 * deleting the owner's rows and inserting them again — the same rules as the SQL `diffChildren`:
 *
 * - the position that exists on both sides and changed is **updated** (a patch: the columns the new row does not have
 *   — a translation column of another language — are kept);
 * - a position whose row did not change is left alone;
 * - the positions beyond the stored ones are **inserted**; the stored ones beyond the items are **deleted** (first, so
 *   that their keys are free).
 *
 * Every write goes through the table, so inside a transaction it is journaled and undone on rollback.
 *
 * ```ts
 * diffChildren({
 *     table: events,
 *     oldRows: events.filter((r) => r.visitId === visit.id).sort((a, b) => a.pos - b.pos),
 *     newItems: visit.events,
 *     write: (event, i) => ({ id: `${visit.id}:${i + 1}`, visitId: visit.id, pos: i + 1, kind: event.kind })
 * })
 * ```
 */
export function diffChildren<Row extends object, K, I>(spec: ChildListSpec<Row, K, I>): ChildListDiff {
    const { table, oldRows } = spec
    const newItems = spec.newItems == null ? [] : [...spec.newItems]
    const changed = spec.changed ?? changedColumns
    let deleted = 0
    for (let i = newItems.length; i < oldRows.length; i++) {
        if (table.delete(table.keyOf(oldRows[i] as Row))) deleted++
    }
    let updated = 0
    let inserted = 0
    const fresh: Row[] = []
    newItems.forEach((item, i) => {
        const old = i < oldRows.length ? oldRows[i] : undefined
        const row = spec.write(item, i, old)
        if (old === undefined) {
            fresh.push(row)
        } else if (changed(row, old)) {
            if (table.patch(table.keyOf(old as Row), row)) updated++
        }
    })
    if (fresh.length > 0) inserted = table.insertAll(fresh)
    return { inserted, updated, deleted }
}
