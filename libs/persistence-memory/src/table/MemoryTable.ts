/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { ConstraintViolationException } from 'wdc-persistence-domain'

import { cloneRow, valueKey } from '../util/values.js'

/**
 * One write to a table, as the journal receives it: what was written, under which key, and what was there before.
 * The rows are copies, detached from the table.
 */
export interface MemoryChange<Row = unknown, K = unknown> {
    /** Name of the table ({@link MemoryTableOptions.name}). */
    readonly table: string
    readonly op: 'insert' | 'update' | 'delete'
    readonly key: K
    /** The row as written — `insert` and `update`. */
    readonly row?: Row
    /** The row as it was — `update` and `delete`. */
    readonly previous?: Row
}

/**
 * Who watches the writes of a table: the transaction service, which keeps the undo log and the changes for the
 * journal. A table without one writes straight away, with nothing to undo.
 */
export interface ChangeTracker {
    /**
     * Applies a write: checks it against the open transactions (a conflict throws before anything changes), runs
     * `apply`, and keeps `undo` and the change to roll back or to journal.
     */
    write(change: MemoryChange, apply: () => void, undo: () => void): void
}

/** How a {@link MemoryTable} is created. */
export interface MemoryTableOptions<Row, K> {
    /** The table's name, as the journal sees it. */
    readonly name: string
    /** The primary key of a row. A row without a key (`null`/`undefined`) is refused. */
    readonly key: (row: Row) => K
    /** The transaction service that tracks the writes; may be set later ({@link MemoryTable.trackedBy}). */
    readonly tracker?: ChangeTracker | null
}

/** Key a value is indexed by: its content, so that two equal dates or byte arrays meet. */
const indexKey = valueKey

/**
 * Index of a {@link MemoryTable} on a computed value, built on demand and rebuilt on the first lookup after the table
 * changed (the table's {@link MemoryTable.version}). `null`/`undefined` values are not indexed, as in SQL.
 */
export class MemoryIndex<Row extends object, K, V> {
    readonly #table: MemoryTable<Row, K>
    readonly #valueOf: (row: Row) => V | null | undefined
    #version = -1
    #entries = new Map<unknown, K[]>()

    /** @internal Created by {@link MemoryTable.index}. */
    constructor(table: MemoryTable<Row, K>, valueOf: (row: Row) => V | null | undefined) {
        this.#table = table
        this.#valueOf = valueOf
    }

    /** The keys of the rows whose value is `value`, in table order. `null`/`undefined` finds nothing. */
    keys(value: V | null | undefined): readonly K[] {
        if (value == null) {
            return []
        }
        this.#refresh()
        return this.#entries.get(indexKey(value)) ?? []
    }

    /** The stored rows whose value is `value` — read-only, see {@link MemoryTable.get}. */
    get(value: V | null | undefined): Readonly<Row>[] {
        const out: Readonly<Row>[] = []
        for (const key of this.keys(value)) {
            const row = this.#table.get(key)
            if (row !== undefined) out.push(row)
        }
        return out
    }

    #refresh(): void {
        if (this.#version === this.#table.version) {
            return
        }
        const entries = new Map<unknown, K[]>()
        for (const [key, row] of this.#table.entries()) {
            const value = this.#valueOf(row)
            if (value == null) continue
            const k = indexKey(value)
            const list = entries.get(k)
            if (list) list.push(key)
            else entries.set(k, [key])
        }
        this.#entries = entries
        this.#version = this.#table.version
    }
}

interface UniqueConstraint<Row extends object, K> {
    readonly name: string
    readonly index: MemoryIndex<Row, K, unknown>
    readonly valueOf: (row: Row) => unknown
}

/**
 * A table held in memory: rows by primary key, in insertion order.
 *
 * - **Copies in, references out.** A written row is copied, so the caller's object never becomes the stored one.
 *   {@link MemoryTable.get} and {@link MemoryTable.rows} hand out the stored rows themselves, read-only by contract,
 *   for the queries to read without copying; what reaches an application ({@link MemoryQuery} results) is a copy.
 * - **Writes go through the tracker** ({@link ChangeTracker}, the {@link MemoryTransactionService}): inside a
 *   transaction each write is kept in its undo log and journaled at commit.
 * - **Indexes on demand** ({@link MemoryTable.index}) and **unique constraints** ({@link MemoryTable.unique}).
 * - A **version** that grows on every write, for caches, and a **sequence** ({@link MemoryTable.nextId}) for numeric
 *   keys, which — as a database sequence — a rollback does not give back.
 *
 * @typeParam Row - the stored row: a plain object of values (numbers, text, booleans, dates, bytes)
 * @typeParam K - the primary key
 */
export class MemoryTable<Row extends object, K = number> {
    readonly name: string
    readonly #keyOf: (row: Row) => K
    readonly #rows = new Map<K, Row>()
    readonly #uniques: UniqueConstraint<Row, K>[] = []
    #tracker: ChangeTracker | null
    #version = 0
    #sequence = 0

    constructor(options: MemoryTableOptions<Row, K>) {
        this.name = options.name
        this.#keyOf = options.key
        this.#tracker = options.tracker ?? null
    }

    /** Sets (or removes, with `null`) the tracker of the writes. */
    trackedBy(tracker: ChangeTracker | null): this {
        this.#tracker = tracker
        return this
    }

    /** Grows on every write, rollbacks included. */
    get version(): number {
        return this.#version
    }

    /** Number of rows. */
    get size(): number {
        return this.#rows.size
    }

    /** The key of a row. */
    keyOf(row: Row): K {
        return this.#keyOf(row)
    }

    /** The stored row of that key — **read-only**: change it through {@link MemoryTable.update}. */
    get(key: K): Readonly<Row> | undefined {
        return this.#rows.get(key)
    }

    has(key: K): boolean {
        return this.#rows.has(key)
    }

    /** The stored rows, in table order — **read-only**. */
    rows(): IterableIterator<Readonly<Row>> {
        return this.#rows.values()
    }

    /** The keys and stored rows, in table order — **read-only**. */
    entries(): IterableIterator<[K, Readonly<Row>]> {
        return this.#rows.entries()
    }

    /** The stored rows that satisfy `predicate` — **read-only**. */
    filter(predicate: (row: Readonly<Row>) => boolean): Readonly<Row>[] {
        const out: Readonly<Row>[] = []
        for (const row of this.#rows.values()) {
            if (predicate(row)) out.push(row)
        }
        return out
    }

    /** The next value of the table's sequence. Not given back on rollback, as a database sequence. */
    nextId(): number {
        return ++this.#sequence
    }

    /** The last value the sequence gave (or the largest numeric key seen). */
    get sequence(): number {
        return this.#sequence
    }

    /** An index on `valueOf`, built on demand (see {@link MemoryIndex}). */
    index<V>(valueOf: (row: Row) => V | null | undefined): MemoryIndex<Row, K, V> {
        return new MemoryIndex(this, valueOf)
    }

    /**
     * Declares a unique constraint: two rows may not have the same non-null `valueOf`. A write that breaks it throws
     * `ConstraintViolationException`, naming the constraint, and changes nothing.
     */
    unique(name: string, valueOf: (row: Row) => unknown): this {
        this.#uniques.push({ name, valueOf, index: new MemoryIndex<Row, K, unknown>(this, valueOf) })
        return this
    }

    /**
     * Inserts a copy of `row`.
     *
     * @throws ConstraintViolationException if the key is missing, already exists, or a unique constraint is broken
     */
    insert(row: Row): void {
        const stored = cloneRow(row)
        const key = this.#keyOf(stored)
        if (key == null) {
            throw new ConstraintViolationException(`${this.name}: a row needs its key`)
        }
        if (this.#rows.has(key)) {
            throw new ConstraintViolationException(`${this.name}: duplicate key ${String(key)}`)
        }
        this.#checkUnique(stored, key)
        this.#insertStored(stored, key)
    }

    /**
     * Inserts copies of `rows` — the counterpart of a multi-row `INSERT`: every row is checked (keys present and new,
     * also among the rows given; unique constraints, also among them) before any is written, so a refused batch
     * writes nothing, in a transaction or not.
     *
     * @returns how many rows were inserted
     * @throws ConstraintViolationException as {@link MemoryTable.insert}, for the first row that breaks a rule
     */
    insertAll(rows: Iterable<Row>): number {
        const batch: { stored: Row; key: K }[] = []
        const keys = new Set<K>()
        for (const row of rows) {
            const stored = cloneRow(row)
            const key = this.#keyOf(stored)
            if (key == null) {
                throw new ConstraintViolationException(`${this.name}: a row needs its key`)
            }
            if (this.#rows.has(key) || keys.has(key)) {
                throw new ConstraintViolationException(`${this.name}: duplicate key ${String(key)}`)
            }
            keys.add(key)
            batch.push({ stored, key })
        }
        for (const unique of this.#uniques) {
            const seen = new Set<unknown>()
            for (const { stored, key } of batch) {
                const value = unique.valueOf(stored)
                if (value == null) continue
                const k = valueKey(value)
                if (seen.has(k) || unique.index.keys(value).some((other) => other !== key)) {
                    throw new ConstraintViolationException(`${this.name}: ${unique.name} already exists`)
                }
                seen.add(k)
            }
        }
        for (const { stored, key } of batch) this.#insertStored(stored, key)
        return batch.length
    }

    #insertStored(stored: Row, key: K): void {
        this.#write(
            { table: this.name, op: 'insert', key, row: cloneRow(stored) },
            () => this.#set(key, stored),
            () => this.#remove(key)
        )
        if (typeof key === 'number' && key > this.#sequence) {
            this.#sequence = key
        }
    }

    /**
     * Replaces the row of the same key with a copy of `row`.
     *
     * @returns `false` when there is no row with that key
     * @throws ConstraintViolationException if a unique constraint is broken
     */
    update(row: Row): boolean {
        const stored = cloneRow(row)
        const key = this.#keyOf(stored)
        const previous = this.#rows.get(key)
        if (previous === undefined) {
            return false
        }
        this.#checkUnique(stored, key)
        this.#write(
            { table: this.name, op: 'update', key, row: cloneRow(stored), previous: cloneRow(previous) },
            () => this.#set(key, stored),
            () => this.#set(key, previous)
        )
        return true
    }

    /**
     * Changes some columns of the row of that key: `changes` is merged into a copy of it. The key itself is not
     * changed.
     *
     * @returns `false` when there is no row with that key
     */
    patch(key: K, changes: Partial<Row>): boolean {
        const current = this.#rows.get(key)
        if (current === undefined) {
            return false
        }
        const next = { ...cloneRow(current), ...cloneRow(changes as Row) }
        if (this.#keyOf(next) !== key) {
            throw new ConstraintViolationException(`${this.name}: the key of a row is not changed by a patch`)
        }
        return this.update(next)
    }

    /** Deletes the row of that key; `false` when there is none. */
    delete(key: K): boolean {
        const previous = this.#rows.get(key)
        if (previous === undefined) {
            return false
        }
        this.#write(
            { table: this.name, op: 'delete', key, previous: cloneRow(previous) },
            () => this.#remove(key),
            () => this.#set(key, previous)
        )
        return true
    }

    /** Deletes the rows that satisfy `predicate`; returns how many. */
    deleteWhere(predicate: (row: Readonly<Row>) => boolean): number {
        const keys: K[] = []
        for (const [key, row] of this.#rows) {
            if (predicate(row)) keys.push(key)
        }
        for (const key of keys) this.delete(key)
        return keys.length
    }

    /**
     * Replaces the contents with copies of `rows`, outside any transaction and without telling the tracker — to start
     * the table from a snapshot or a journal. The sequence restarts at the largest numeric key, unless `sequence`
     * says otherwise.
     */
    load(rows: Iterable<Row>, sequence?: number): void {
        this.#rows.clear()
        let max = 0
        for (const row of rows) {
            const stored = cloneRow(row)
            const key = this.#keyOf(stored)
            this.#rows.set(key, stored)
            if (typeof key === 'number' && key > max) max = key
        }
        this.#sequence = Math.max(max, sequence ?? 0)
        this.#version++
    }

    /**
     * Replays a change read from the journal, without telling the tracker. A change of another table is ignored.
     */
    replay(change: MemoryChange): void {
        if (change.table !== this.name) {
            return
        }
        const key = change.key as K
        if (change.op === 'delete') {
            this.#remove(key)
        } else {
            const row = cloneRow(change.row as Row)
            this.#set(key, row)
            if (typeof key === 'number' && key > this.#sequence) this.#sequence = key
        }
    }

    /** Copies of every row, in table order — a snapshot to persist. */
    snapshot(): Row[] {
        return [...this.#rows.values()].map((row) => cloneRow(row))
    }

    #checkUnique(row: Row, key: K): void {
        for (const unique of this.#uniques) {
            const value = unique.valueOf(row)
            if (value == null) continue
            if (unique.index.keys(value).some((other) => other !== key)) {
                throw new ConstraintViolationException(`${this.name}: ${unique.name} already exists`)
            }
        }
    }

    #write(change: MemoryChange, apply: () => void, undo: () => void): void {
        if (this.#tracker) {
            this.#tracker.write(change, apply, undo)
        } else {
            apply()
        }
    }

    #set(key: K, row: Row): void {
        this.#rows.set(key, row)
        this.#version++
    }

    #remove(key: K): void {
        this.#rows.delete(key)
        this.#version++
    }
}
