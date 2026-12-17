/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The folded values of one field, indexed for the folded patterns: a prefix found by binary search among the values in
// order, a `*text*` among the values that hold every three letters of the text, each then checked.

import { Words } from 'wdc-persistence-domain'

import { present, textOf, valueAt } from './values.js'

/** A value's number, and its documents: one as its `_id`, more as a set (none only while it is added). */
interface Entry {
    readonly n: number
    docs: string | Set<string> | undefined
}

/** The three letters (UTF-16 units) of every position of a text, each once. */
function gramsOf(text: string): Set<string> {
    const grams = new Set<string>()
    for (let i = 0; i + 3 <= text.length; i++) grams.add(text.slice(i, i + 3))
    return grams
}

/** The first position of a sorted list whose value is not below `value` (by UTF-16 unit, as `<` compares). */
function lowerBound(sorted: readonly string[], value: string): number {
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (sorted[mid]! < value) lo = mid + 1
        else hi = mid
    }
    return lo
}

/**
 * The folded values (`Words.fold`, as the `wdc_sort` normalizer folds) of a field of the documents, and the documents
 * of each value. Kept up to date by every write of the index, it answers the folded patterns exactly — the documents
 * with a value that starts with the text, or holds it — without folding a document's value at the search:
 *
 * - each distinct value has a number (never given again); a value no document holds any more is dropped;
 * - a prefix: the values in order (built at the first prefix, then kept by insertion), from the first not below the
 *   text, while they start with it — the values that start with a text are together in that order;
 * - a `*text*` of three letters or more: the values that hold the rarest three letters of the text (one list of value
 *   numbers per three letters), each checked to hold the whole text; a shorter text checks every value. A list keeps
 *   the numbers of values dropped until there are more of them than values: then the lists are built again.
 */
export class FoldedIndex {
    /** The folded values of each document (by `_id`), each once: one value as itself, to spare a list a document. */
    readonly #byDoc = new Map<string, string | readonly string[]>()
    /** The number of each value and its documents: one document as its `_id`, to spare a set a value. */
    readonly #byValue = new Map<string, Entry>()
    /** The value of each number; `undefined` once dropped. */
    readonly #values: (string | undefined)[] = []
    /** The value numbers of each three letters; may still hold dropped numbers. */
    #grams = new Map<string, number[]>()
    #dropped = 0
    /** The values in order (by UTF-16 unit), for the prefixes; built at the first one. */
    #sorted: string[] | undefined

    constructor(readonly source: string) {}

    /** The folded values of a document's source. */
    #foldedOf(source: unknown): readonly string[] {
        const raw = valueAt(source, this.source)
        if (!Array.isArray(raw)) return present(raw) ? [Words.fold(textOf(raw))] : []
        const values = new Set<string>()
        for (const v of raw) if (present(v)) values.add(Words.fold(textOf(v)))
        return [...values]
    }

    /** A document written: its values now. */
    set(id: string, source: unknown): void {
        this.delete(id)
        const values = this.#foldedOf(source)
        if (values.length === 0) return
        this.#byDoc.set(id, values.length === 1 ? values[0]! : values)
        for (const value of values) {
            const entry = this.#add(value)
            if (entry.docs === undefined) entry.docs = id
            else if (typeof entry.docs === 'string') entry.docs = new Set([entry.docs, id])
            else entry.docs.add(id)
        }
    }

    /** A document deleted (or about to be written again). */
    delete(id: string): void {
        const values = this.#byDoc.get(id)
        if (values === undefined) return
        this.#byDoc.delete(id)
        for (const value of typeof values === 'string' ? [values] : values) {
            const entry = this.#byValue.get(value)!
            if (typeof entry.docs === 'string') {
                this.#drop(value, entry.n)
                continue
            }
            entry.docs!.delete(id)
            if (entry.docs!.size === 1) entry.docs = entry.docs!.values().next().value!
        }
    }

    #add(value: string): Entry {
        let entry = this.#byValue.get(value)
        if (entry !== undefined) return entry
        entry = { n: this.#values.length, docs: undefined }
        this.#byValue.set(value, entry)
        this.#values.push(value)
        for (const gram of gramsOf(value)) {
            const list = this.#grams.get(gram)
            if (list === undefined) this.#grams.set(gram, [entry.n])
            else list.push(entry.n)
        }
        if (this.#sorted !== undefined) this.#sorted.splice(lowerBound(this.#sorted, value), 0, value)
        return entry
    }

    #drop(value: string, n: number): void {
        this.#byValue.delete(value)
        this.#values[n] = undefined
        if (this.#sorted !== undefined) this.#sorted.splice(lowerBound(this.#sorted, value), 1)
        // the lists keep the number; past as many dropped as values, they are built again
        if (++this.#dropped > this.#byValue.size) this.#regram()
    }

    #regram(): void {
        const grams = new Map<string, number[]>()
        this.#values.forEach((value, n) => {
            if (value === undefined) return
            for (const gram of gramsOf(value)) {
                const list = grams.get(gram)
                if (list === undefined) grams.set(gram, [n])
                else list.push(n)
            }
        })
        this.#grams = grams
        this.#dropped = 0
    }

    /** The documents of the values given. */
    #docsOf(values: Iterable<string>): string[] {
        const ids = new Set<string>()
        for (const value of values) {
            const docs = this.#byValue.get(value)!.docs!
            if (typeof docs === 'string') ids.add(docs)
            else for (const id of docs) ids.add(id)
        }
        return [...ids]
    }

    /** The documents with a value that starts with the text. */
    startingWith(text: string): string[] {
        this.#sorted ??= [...this.#byValue.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const found: string[] = []
        for (let i = lowerBound(this.#sorted, text); i < this.#sorted.length; i++) {
            const value = this.#sorted[i]!
            if (!value.startsWith(text)) break
            found.push(value)
        }
        return this.#docsOf(found)
    }

    /** The documents with a value that holds the text. */
    containing(text: string): string[] {
        if (text.length < 3) return this.#docsOf([...this.#byValue.keys()].filter((v) => v.includes(text)))
        let rarest: number[] | undefined
        for (const gram of gramsOf(text)) {
            const list = this.#grams.get(gram)
            if (list === undefined) return []
            if (rarest === undefined || list.length < rarest.length) rarest = list
        }
        const found: string[] = []
        for (const n of rarest!) {
            const value = this.#values[n]
            if (value?.includes(text) === true) found.push(value)
        }
        return this.#docsOf(found)
    }
}
