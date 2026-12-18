/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// One index of the executor: an Orama database built from the definition of an Elasticsearch index — the fields it
// declares, each indexed by Orama as the operations of the library read it — and the documents as they were written.

import { components, create, insert, search, type AnyOrama } from '@orama/orama'
import { InvalidRequestException, UnsupportedOperationException, Words } from 'wdc-persistence-domain'

import { parseDate } from './dates.js'
import { FoldedIndex } from './FoldedIndex.js'
import { present, textOf, valueAt } from './values.js'

export { present, textOf, valueAt } from './values.js'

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

/** The property of the Orama document's own id (one per write), which leaves out the documents replaced or deleted. */
const OID = 'o'

/**
 * The fewest documents replaced or deleted that build the database again: past them, a search builds it when they are
 * more than an eighth of the documents, a write when they are more than the documents.
 */
const COMPACT_AFTER = 64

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

/** A document as it was written, with its `_id` and its version. */
export interface Stored {
    readonly id: string
    readonly source: { readonly [key: string]: unknown }
    readonly seqNo: number
    /** The id of its Orama document: of this write, left out once the document is written again or deleted. */
    readonly oid: string
}

/** What a search asks Orama: its conditions, the words, the order and the slice; all the documents by default. */
export interface OramaSearch {
    readonly where?: { readonly [key: string]: unknown }
    readonly term?: string
    readonly properties?: readonly string[]
    readonly tolerance?: number
    readonly sortBy?: unknown
    readonly limit?: number
    readonly offset?: number
}

/**
 * An index: its definition, the Orama database, and the documents by `_id`.
 *
 * A document is never removed from Orama: Orama 3.1's index of numbers loses documents when removals and insertions
 * alternate (with ten documents or more, a `term` over a number stops matching). So the database only grows: each
 * write inserts an Orama document of its own id (`OID`), and the one it replaces — or the one a delete removes — stays
 * in, left out of every search by its id ({@link search}). Past {@link COMPACT_AFTER} of them, and more than an eighth
 * of the documents, the next search builds the database again from the documents as they are (more than the
 * documents, the write that passes them).
 */
export class OramaIndex {
    readonly fields: ReadonlyMap<string, IndexedField>
    readonly docs = new Map<string, Stored>()
    readonly #schema: { [prop: string]: string }
    #db: AnyOrama
    /** The ids of the Orama documents replaced or deleted, still in the database. */
    #left: string[] = []
    /** The documents as they are, by the id of their Orama document: those replaced or deleted are not here. */
    readonly #byOid = new Map<string, Stored>()
    #nextOid = 1
    /** Counts the writes, so a point in time can tell the index changed under it. */
    writes = 0
    #seqNo = 0
    /** The folded values of the fields with the `wdc_sort` normalizer, by source: built at the first folded pattern. */
    readonly #folded = new Map<string, FoldedIndex>()

    constructor(
        readonly name: string,
        readonly mappings: Definition,
        readonly maxDocuments: number
    ) {
        const found: IndexedField[] = []
        fieldsOf((mappings['properties'] ?? {}) as Definition, '', found)
        const schema: { [prop: string]: string } = { [KEY]: 'enum', [OID]: 'enum' }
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

    /** The Orama documents replaced or deleted, still in the database (for the tests and the measures). */
    get left(): number {
        return this.#left.length
    }

    /** The database built again from the documents as they are: none replaced or deleted. */
    #compact(): void {
        const db = this.#create()
        for (const [id, stored] of this.docs) insertNow(db, this.#oramaDoc(id, stored.oid, stored.source))
        this.#db = db
        this.#left = []
    }

    /**
     * Orama's search over the documents as they are now — those replaced or deleted left out by their Orama ids — with
     * the `_id`s it found, in its order, and how many.
     */
    async search(asked: OramaSearch): Promise<{ readonly ids: string[]; readonly count: number }> {
        this.#compactIfDue()
        const live = this.#left.length === 0 ? undefined : { not: { [OID]: { in: this.#left } } }
        const where = live === undefined ? asked.where : asked.where === undefined ? live : { and: [asked.where, live] }
        const found = await search(this.#db, {
            ...asked,
            ...(where === undefined ? {} : { where }),
            limit: asked.limit ?? Math.max(this.docs.size + this.#left.length, 1),
            offset: asked.offset ?? 0
        } as never)
        return {
            ids: found.hits.map((h) => (h.document as unknown as { readonly [KEY]: string })[KEY]),
            count: found.count
        }
    }

    #compactIfDue(): void {
        if (this.#left.length > Math.max(COMPACT_AFTER, this.docs.size / 8)) this.#compact()
    }

    /**
     * The documents a condition matches, as they are now, without a search: Orama's filter alone (the index's
     * `searchByWhereClause`, the step of its search before the hits), each Orama document found taken to the document
     * it holds — one replaced or deleted is no longer one. No hit is built, nothing is ordered, no `_id` is read. In
     * the order of the index (the Orama documents' order, as a search with no `sortBy` gives them) when `ordered`;
     * in the filter's own order otherwise, cheaper.
     */
    matching(where: { readonly [key: string]: unknown }, ordered: boolean): Stored[] {
        this.#compactIfDue()
        const db = this.#db
        const found = db.index.searchByWhereClause(db.data.index, db.tokenizer, where as never, undefined)
        const internal = ordered ? [...found].sort((a, b) => Number(a) - Number(b)) : found
        const ids = db.internalDocumentIDStore
        const out: Stored[] = []
        for (const n of internal) {
            const stored = this.#byOid.get(components.internalDocumentIDStore.getDocumentIdFromInternalId(ids, n))
            if (stored !== undefined) out.push(stored)
        }
        return out
    }

    field(path: string): IndexedField | undefined {
        return this.fields.get(path)
    }

    /** The folded values of a field's source, for its folded patterns: built from the documents the first time. */
    folded(field: IndexedField): FoldedIndex {
        let folded = this.#folded.get(field.source)
        if (folded === undefined) {
            folded = new FoldedIndex(field.source)
            for (const [id, stored] of this.docs) folded.set(id, stored.source)
            this.#folded.set(field.source, folded)
        }
        return folded
    }

    /** The Orama document of a source: the indexed values of each field, and the source kept whole. */
    #oramaDoc(id: string, oid: string, source: { readonly [key: string]: unknown }): { [prop: string]: unknown } {
        const doc: { [prop: string]: unknown } = { id: oid, [KEY]: id, [OID]: oid, src: source }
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

    put(id: string, source: { readonly [key: string]: unknown }): Stored {
        const existing = this.docs.get(id)
        const oid = String(this.#nextOid)
        const doc = this.#oramaDoc(id, oid, source)
        if (existing === undefined && this.docs.size >= this.maxDocuments) {
            throw new InvalidRequestException(
                `the index ${this.name} holds up to ${this.maxDocuments} documents in the browser (maxDocuments)`
            )
        }
        // the document goes in as a new one; the one it replaces stays, left out of the searches
        insertNow(this.#db, doc)
        this.#nextOid++
        const stored = { id, source, seqNo: ++this.#seqNo, oid }
        // a document written again moves to the end of the Map too: the order of the index, kept by building it again
        this.docs.delete(id)
        this.docs.set(id, stored)
        this.#byOid.set(oid, stored)
        for (const folded of this.#folded.values()) folded.set(id, source)
        this.writes++
        if (existing !== undefined) this.#leave(existing)
        return stored
    }

    delete(id: string): void {
        const existing = this.docs.get(id)
        this.docs.delete(id)
        for (const folded of this.#folded.values()) folded.delete(id)
        this.writes++
        if (existing !== undefined) this.#leave(existing)
    }

    /** An Orama document replaced or deleted: left out of the searches; past as many as the documents, compacted. */
    #leave(stored: Stored): void {
        this.#byOid.delete(stored.oid)
        this.#left.push(stored.oid)
        if (this.#left.length > Math.max(COMPACT_AFTER, this.docs.size)) this.#compact()
    }
}

/**
 * A document inserted at once. The components of the index are synchronous, so Orama inserts synchronously: no other
 * request runs between the steps of a write or of building the database again.
 */
function insertNow(db: AnyOrama, doc: { [prop: string]: unknown }): void {
    if (insert(db, doc as never) instanceof Promise) throw new Error('Orama inserted a document asynchronously')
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
