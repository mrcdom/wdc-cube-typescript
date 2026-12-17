/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// One index of the executor: an Orama database built from the definition of an Elasticsearch index — the fields it
// declares, each indexed by Orama as the operations of the library read it — and the documents as they were written.

import { create, insert, type AnyOrama } from '@orama/orama'
import { InvalidRequestException, UnsupportedOperationException, Words } from 'wdc-persistence-domain'

import { parseDate } from './dates.js'

export const BACKEND = 'orama'

/** How a field of the definition is read: what Orama indexes for it, if anything. */
export type FieldKind = 'keyword' | 'number' | 'date' | 'boolean' | 'words' | 'sort' | 'text' | 'nested' | 'other'

/** A field as the queries name it (`title`, `title.keyword`, `title.words`), and where its value is in `_source`. */
export interface IndexedField {
    readonly path: string
    readonly source: string
    readonly kind: FieldKind
    /** The Orama property that indexes it; none for a field Orama does not index. */
    readonly prop?: string
    /** The Orama property that tells the value is there (`exists`). */
    readonly has?: string
    /** The format of a date field, which its texts are parsed with. */
    readonly format?: string
    /** The scaling factor of a `scaled_float`: its values are kept rounded to it, as Elasticsearch keeps them. */
    readonly factor?: number
    /**
     * The path of the nested list whose elements hold the field (`levels` for `levels.quantity`): Orama does not
     * index it, the executor reads it from the elements.
     */
    readonly list?: string
    /** The path of its value inside an element of {@link list} (`quantity`). */
    readonly inner?: string
}

/** The property of the `_id`, filtered by `in`. */
export const KEY = 'k'

const NUMERIC = new Set(['integer', 'long', 'short', 'byte', 'double', 'float', 'half_float', 'scaled_float'])

type Definition = { readonly [key: string]: unknown }

function kindOf(def: Definition): FieldKind {
    const type = def['type'] as string | undefined
    if (type === 'keyword') return def['normalizer'] === 'wdc_sort' ? 'sort' : 'keyword'
    if (type === 'text') return def['analyzer'] === 'wdc_words_index' ? 'words' : 'text'
    if (type === 'date') return 'date'
    if (type === 'boolean') return 'boolean'
    if (type !== undefined && NUMERIC.has(type)) return 'number'
    if (type === 'nested') return 'nested'
    return 'other'
}

/**
 * The fields of a definition's properties, its subfields among them; those of the elements of a nested list (`list`)
 * with the list and their path inside an element.
 */
function fieldsOf(properties: Definition, prefix: string, out: IndexedField[], list?: string): void {
    for (const [name, value] of Object.entries(properties)) {
        const def = value as Definition
        const path = prefix + name
        const type = def['type'] as string | undefined
        if (def['properties'] !== undefined && (type === undefined || type === 'object')) {
            fieldsOf(def['properties'] as Definition, `${path}.`, out, list)
            continue
        }
        const format = typeof def['format'] === 'string' ? def['format'] : undefined
        const factor = typeof def['scaling_factor'] === 'number' ? def['scaling_factor'] : undefined
        const element = list === undefined ? {} : { list, inner: path.slice(list.length + 1) }
        out.push({
            path,
            source: path,
            kind: kindOf(def),
            ...(format === undefined ? {} : { format }),
            ...(factor === undefined ? {} : { factor }),
            ...element
        })
        for (const [sub, subDef] of Object.entries((def['fields'] ?? {}) as Definition)) {
            out.push({ path: `${path}.${sub}`, source: path, kind: kindOf(subDef as Definition), ...element })
        }
        // the elements of a nested list: read by the executor, one element at a time
        if (type === 'nested' && def['properties'] !== undefined) {
            fieldsOf(def['properties'] as Definition, `${path}.`, out, path)
        }
    }
}

const ORAMA_TYPE: Partial<Record<FieldKind, string>> = {
    keyword: 'enum[]',
    number: 'number',
    date: 'number',
    boolean: 'boolean',
    words: 'string'
}

/** The words of the library's rule (`Words`), for the index and the search alike: no stemming, no stop words. */
const tokenizer = {
    language: 'english',
    normalizationCache: new Map<string, string>(),
    tokenize: (raw: string) => Words.split(raw)
}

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

/** A document as it was written, with its version. */
export interface Stored {
    readonly source: { readonly [key: string]: unknown }
    readonly seqNo: number
}

/**
 * An index: its definition, the Orama database, and the documents by `_id`.
 *
 * A document is never removed from Orama: Orama 3.1's index of numbers loses documents when removals and insertions
 * alternate (with ten documents or more, a `term` over a number stops matching). An overwrite or a delete marks the
 * database stale instead, and the next search builds it again from the documents ({@link database}).
 */
export class OramaIndex {
    readonly fields: ReadonlyMap<string, IndexedField>
    readonly docs = new Map<string, Stored>()
    readonly #schema: { [prop: string]: string }
    #db: AnyOrama
    #stale = false
    /** Counts the writes, so a point in time can tell the index changed under it. */
    writes = 0
    #seqNo = 0

    constructor(
        readonly name: string,
        readonly mappings: Definition,
        readonly maxDocuments: number
    ) {
        const found: IndexedField[] = []
        fieldsOf((mappings['properties'] ?? {}) as Definition, '', found)
        const schema: { [prop: string]: string } = { [KEY]: 'enum' }
        const hasOf = new Map<string, string>()
        const fields = new Map<string, IndexedField>()
        found.forEach((field, i) => {
            // Orama indexes the fields of the document; those of the elements of a nested list are read from them
            const type = field.list === undefined ? ORAMA_TYPE[field.kind] : undefined
            let has = hasOf.get(field.source)
            if (has === undefined && type !== undefined) {
                has = `h${hasOf.size}`
                hasOf.set(field.source, has)
                schema[has] = 'boolean'
            }
            const prop = type === undefined ? undefined : `p${i}`
            if (prop !== undefined) schema[prop] = type!
            fields.set(field.path, {
                ...field,
                ...(prop === undefined ? {} : { prop }),
                ...(has === undefined ? {} : { has })
            })
        })
        // a subfield's presence is its field's: give every field of a source the flag of the source
        for (const [path, field] of fields) {
            const has = hasOf.get(field.source)
            if (field.has === undefined && has !== undefined) fields.set(path, { ...field, has })
        }
        this.fields = fields
        this.#schema = schema
        this.#db = this.#create()
    }

    #create(): AnyOrama {
        return create({ schema: this.#schema as never, components: { tokenizer } })
    }

    /** The Orama database of the documents as they are now: built again when a write left it stale. */
    async database(): Promise<AnyOrama> {
        if (this.#stale) {
            const db = this.#create()
            for (const [id, stored] of this.docs) await insert(db, this.#oramaDoc(id, stored.source) as never)
            this.#db = db
            this.#stale = false
        }
        return this.#db
    }

    field(path: string): IndexedField | undefined {
        return this.fields.get(path)
    }

    /** The Orama document of a source: the indexed values of each field, and the source kept whole. */
    #oramaDoc(id: string, source: { readonly [key: string]: unknown }): { [prop: string]: unknown } {
        const doc: { [prop: string]: unknown } = { id, [KEY]: id, src: source }
        for (const field of this.fields.values()) {
            const value = valueAt(source, field.source)
            if (field.has !== undefined) doc[field.has] = present(value)
            if (field.prop === undefined) continue
            // Orama's facets of a list need the list, an empty one for none
            if (!present(value)) {
                if (field.kind === 'keyword') doc[field.prop] = []
                continue
            }
            doc[field.prop] = indexValue(field, value)
        }
        return doc
    }

    async put(id: string, source: { readonly [key: string]: unknown }): Promise<Stored> {
        const doc = this.#oramaDoc(id, source)
        if (!this.docs.has(id) && this.docs.size >= this.maxDocuments) {
            throw new InvalidRequestException(
                `the index ${this.name} holds up to ${this.maxDocuments} documents in the browser (maxDocuments)`
            )
        }
        // an overwrite rebuilds the database at the next search; a new document goes straight in (unless it is stale)
        if (this.docs.has(id)) this.#stale = true
        else if (!this.#stale) await insert(this.#db, doc as never)
        const stored = { source, seqNo: ++this.#seqNo }
        this.docs.set(id, stored)
        this.writes++
        return stored
    }

    async delete(id: string): Promise<void> {
        this.#stale ||= this.docs.has(id)
        this.docs.delete(id)
        this.writes++
    }
}

/** The value Orama indexes for a field: texts as a list, a date in epoch milliseconds, the words as one text. */
function indexValue(field: IndexedField, value: unknown): unknown {
    const many = Array.isArray(value) ? value : [value]
    switch (field.kind) {
        case 'keyword':
            return many.filter(present).map(textOf)
        case 'words':
            return many.filter(present).map(textOf).join(' ')
        case 'boolean':
            return value === true || value === 'true'
        case 'number': {
            if (many.length > 1) {
                throw new UnsupportedOperationException('a number field with many values', BACKEND)
            }
            const n = typeof many[0] === 'number' ? many[0] : Number(many[0])
            if (!Number.isFinite(n)) {
                throw new InvalidRequestException(
                    `the field ${field.path} takes a number, not ${JSON.stringify(value)}`
                )
            }
            return n
        }
        case 'date': {
            if (many.length > 1) {
                throw new UnsupportedOperationException('a date field with many values', BACKEND)
            }
            return parseDate(many[0], field.format, field.path)
        }
        default:
            return undefined
    }
}
