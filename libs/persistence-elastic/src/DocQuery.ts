/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    Cursor,
    InvalidRequestException,
    RowCap,
    type Counted,
    type CursorValue,
    type QueryAmbient,
    type Slice
} from 'wdc-persistence-domain'

import { DocSort, mappingType, readValue, type Blank, type DocField, type DocKind } from './DocField.js'
import type { EsExecutor, EsHit, EsQuery, EsSearchRequest, EsSearchResponse } from './EsExecutor.js'

/** The options every search of a {@link DocQuery} takes. */
export interface DocQueryOptions {
    /** Runs the search on this executor instead of the mapping's `setExecutor` supplier. */
    readonly executor?: EsExecutor
    /** The ambient values of the request (language, reference day…), for the repository's own conditions. */
    readonly ambient?: QueryAmbient
}

/** The options of a fetch: the order and the slice. */
export interface DocFetchOptions extends DocQueryOptions {
    /** The order; the id is added after it, so the slices of an order never overlap. */
    readonly orderBy?: readonly DocSort[]
    readonly offset?: number | null
    /** None: up to `RowCap.MAX_ROWS`, and more than that is refused. */
    readonly limit?: number | null
}

/** The options of a step of a cursor ({@link DocQuery.fetchAfter}). */
export interface DocCursorOptions extends DocQueryOptions {
    readonly orderBy?: readonly DocSort[]
    /** 1 to `RowCap.MAX_ROWS`. */
    readonly limit: number
    /** The `next` of the previous step; none: from the first document. */
    readonly after?: string | null
}

/** The options of a text field. */
export interface StrOptions {
    /** The `keyword` field equality, lists, ranges and patterns compare: the path itself by default. */
    readonly exact?: string
    /** The subfield of the word search (`matchingWords`), indexed with the words analyzer of `toIndexMapping`. */
    readonly words?: string
    /** The field the order reads: the exact one by default; a subfield with the `wdc_sort` normalizer orders case and accents aside. */
    readonly sort?: string
    /** Whether `''` counts as blank; `'absent'` by default. */
    readonly blank?: Blank
}

/** The options of a field of another kind. */
export interface FieldOptions {
    readonly exact?: string
    readonly sort?: string
}

/** The definition of an index for the fields of a mapping: settings (the analyzers) and mappings. */
export interface IndexDefinition {
    readonly settings: { readonly [key: string]: unknown }
    readonly mappings: { readonly [key: string]: unknown }
}

/**
 * Built instance of a {@link DocMappingBuilder}: the searches of one kind of document, read as beans.
 *
 * The where clause is a Query DSL clause — typically the repository's translation of its criteria
 * (`EsCriterionTranslator`), with any clause of its own; `null` matches every document of the mapping.
 */
export interface DocQuery<B> {
    /** The field of a bean field, for the criteria and the order. */
    field(name: keyof B & string): DocField
    /** The projection of every field. */
    newProjectionBean(): B
    /** The search a fetch sends, for a test or a log. */
    searchRequest(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): EsSearchRequest
    fetch(prjBean: B | null | undefined, where: EsQuery | null | undefined, options?: DocFetchOptions): Promise<B[]>
    fetchOne(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<B | null>
    /** The slice and the total in one search (`track_total_hits`). */
    fetchAndCount(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<Counted<B>>
    /** How many documents match: `size: 0` with the exact total. */
    fetchCount(where: EsQuery | null | undefined, options?: DocQueryOptions): Promise<number>
    /** The document with this id, or `null`. */
    fetchById(id: unknown, prjBean?: B | null, options?: DocQueryOptions): Promise<B | null>
    /**
     * The documents after the cursor in the order (`search_after`), and the cursor of the next ones: the hit's sort
     * values and a signature of the order. A cursor of another order or mapping, or edited, is refused.
     */
    fetchAfter(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocCursorOptions
    ): Promise<Slice<B>>
    /** A step of the cursor and the total of the condition, in one search (`track_total_hits`). */
    fetchAfterAndCount(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocCursorOptions
    ): Promise<Slice<B> & { readonly totalItems: number }>
    /** The index the fields declare, for a test, a demonstration, or an index the application creates. */
    toIndexMapping(): IndexDefinition
}

interface FieldDecl {
    readonly name: string
    readonly kind: DocKind
    readonly path: string
    readonly exact?: string
    readonly words?: string
    readonly sort?: string
    readonly blank?: Blank
    readonly format?: string
    readonly scale?: number
}

const DEFAULT_WINDOW = 10000

function makeField(decl: FieldDecl): DocField {
    const exact = decl.exact ?? decl.path
    const field: DocField = {
        name: decl.name,
        kind: decl.kind,
        path: decl.path,
        exact,
        words: decl.words,
        sort: decl.sort ?? exact,
        blank: decl.blank ?? 'absent',
        format: decl.format,
        scale: decl.scale,
        asc: () => new DocSort(field, 'asc'),
        desc: () => new DocSort(field, 'desc')
    }
    return field
}

/** The value at a dotted path of `_source`: a key with the dots, or the inner objects. */
function valueAt(source: unknown, path: string): unknown {
    if (typeof source !== 'object' || source === null) return undefined
    const record = source as { [key: string]: unknown }
    if (path in record) return record[path]
    const dot = path.indexOf('.')
    return dot < 0 ? undefined : valueAt(record[path.slice(0, dot)], path.slice(dot + 1))
}

/**
 * Declares how one kind of document is searched and read: its index, the field that holds its id, a discriminator
 * (when an index holds several kinds), and its fields — the bean field, where it is in `_source`, and the fields each
 * operation reads (`exact`, `words`, `sort`). One field a line, as `JsonQueryBuilder`:
 *
 * ```ts
 * // prettier-ignore
 * static readonly DOCS = new DocMappingBuilder<News>()
 *     .setIndex('news')
 *     .setBeanFactory(() => ({}))
 *     .setId('id')
 *     .addStr ('id',    'id')
 *     .addStr ('title', 'title', { exact: 'title.keyword', words: 'title.words' })
 *     .addDate('date',  'date',  { format: 'yyyy-MM-dd HH:mm:ss' })
 *     .build()
 * ```
 */
export class DocMappingBuilder<B> {
    #index: string | undefined
    #discriminator: { readonly path: string; readonly value: string } | undefined
    #beanFactory: (() => B) | undefined
    #executor: (() => EsExecutor) | undefined
    #id: string | undefined
    #window = DEFAULT_WINDOW
    readonly #fields: FieldDecl[] = []

    /** The index, or the logical key the executor resolves. */
    setIndex(index: string): this {
        this.#index = index
        return this
    }

    /** The term every search of this kind starts with, when the index holds several kinds. */
    setDiscriminator(path: string, value: string): this {
        this.#discriminator = { path, value }
        return this
    }

    setBeanFactory(factory: () => B): this {
        this.#beanFactory = factory
        return this
    }

    /** The executor of the searches with no `executor` option. */
    setExecutor(supplier: () => EsExecutor): this {
        this.#executor = supplier
        return this
    }

    /**
     * The bean field (declared with its kind) that holds the document's id: it breaks the ties of every order —
     * Elasticsearch 9 does not sort by `_id` — and `fetchById` asks by it.
     */
    setId(name: keyof B & string): this {
        this.#id = name
        return this
    }

    /** The index's `max_result_window`: no slice reaches past it (10 000 by default). */
    setMaxResultWindow(window: number): this {
        this.#window = window
        return this
    }

    #add(decl: FieldDecl): this {
        if (this.#fields.some((f) => f.name === decl.name)) {
            throw new Error(`DocMappingBuilder: the field ${decl.name} is declared twice`)
        }
        this.#fields.push(decl)
        return this
    }

    addStr(name: keyof B & string, path: string = name, options: StrOptions = {}): this {
        return this.#add({ name, kind: 'str', path, ...options })
    }
    addI32(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.#add({ name, kind: 'i32', path, ...options })
    }
    addI64(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.#add({ name, kind: 'i64', path, ...options })
    }
    addF64(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.#add({ name, kind: 'f64', path, ...options })
    }
    /** A decimal, read as its exact text: `scaled_float` with `scale` places (2 by default), or `keyword`. */
    addDec(
        name: keyof B & string,
        path: string = name,
        options: FieldOptions & { readonly scale?: number } = {}
    ): this {
        return this.#add({ name, kind: 'dec', path, ...options })
    }
    addBit(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.#add({ name, kind: 'bit', path, ...options })
    }
    /** A date read as the text the document holds; `format` is the field's (`yyyy-MM-dd HH:mm:ss`), for its ranges. */
    addDate(
        name: keyof B & string,
        path: string = name,
        options: FieldOptions & { readonly format?: string } = {}
    ): this {
        return this.#add({ name, kind: 'date', path, ...options })
    }
    /** A date-time read as a `Date`. */
    addOdt(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.#add({ name, kind: 'odt', path, ...options })
    }
    /** A list of texts (a `keyword` with many values), read as an array. */
    addStrList(name: keyof B & string, path: string = name, options: StrOptions = {}): this {
        return this.#add({ name, kind: 'strList', path, ...options })
    }
    /** An object, read as it is. */
    addJson(name: keyof B & string, path: string = name): this {
        return this.#add({ name, kind: 'json', path })
    }

    build(): DocQuery<B> {
        const index = this.#index
        const beanFactory = this.#beanFactory
        if (index === undefined) throw new Error('DocMappingBuilder: setIndex is required')
        if (beanFactory === undefined) throw new Error('DocMappingBuilder: setBeanFactory is required')
        if (this.#id === undefined) throw new Error('DocMappingBuilder: setId is required')
        const fields = this.#fields.map(makeField)
        const id = fields.find((f) => f.name === this.#id)
        if (id === undefined) throw new Error(`DocMappingBuilder: the id ${this.#id} is not a declared field`)
        return new BuiltDocQuery<B>({
            index,
            discriminator: this.#discriminator,
            beanFactory,
            executor: this.#executor,
            id,
            window: this.#window,
            fields
        })
    }
}

interface Spec<B> {
    readonly index: string
    readonly discriminator: { readonly path: string; readonly value: string } | undefined
    readonly beanFactory: () => B
    readonly executor: (() => EsExecutor) | undefined
    readonly id: DocField
    readonly window: number
    readonly fields: readonly DocField[]
}

function totalOf(response: EsSearchResponse): number {
    const total = response.hits.total
    return typeof total === 'number' ? total : (total?.value ?? 0)
}

function checkStep(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > RowCap.MAX_ROWS) {
        throw new InvalidRequestException(`a step of a cursor takes 1 to ${RowCap.MAX_ROWS} rows, not ${String(limit)}`)
    }
}

class BuiltDocQuery<B> implements DocQuery<B> {
    readonly #spec: Spec<B>
    readonly #byName: ReadonlyMap<string, DocField>

    constructor(spec: Spec<B>) {
        this.#spec = spec
        this.#byName = new Map(spec.fields.map((f) => [f.name, f]))
    }

    field(name: keyof B & string): DocField {
        const field = this.#byName.get(name)
        if (field === undefined) throw new Error(`DocQuery: ${name} is not a field of ${this.#spec.index}`)
        return field
    }

    newProjectionBean(): B {
        const bean = this.#spec.beanFactory() as { [key: string]: unknown }
        for (const f of this.#spec.fields) bean[f.name] = true
        return bean as B
    }

    /** The fields a projection asks for: those set in it (and the id, always). */
    #projected(prjBean: B | null | undefined): DocField[] {
        if (prjBean == null) return [...this.#spec.fields]
        const asked = prjBean as { [key: string]: unknown }
        return this.#spec.fields.filter((f) => f === this.#spec.id || asked[f.name] != null)
    }

    #query(where: EsQuery | null | undefined): EsQuery {
        const d = this.#spec.discriminator
        const clauses = [
            ...(d === undefined ? [] : [{ term: { [d.path]: d.value } }]),
            ...(where == null ? [] : [where])
        ]
        return clauses.length === 0 ? { match_all: {} } : { bool: { filter: clauses } }
    }

    /** The order, and the id after it — unless the order already reads the id, which then breaks no tie. */
    #sort(orderBy: readonly DocSort[] | undefined) {
        const order = orderBy ?? []
        const id = this.#spec.id
        return (order.some((s) => s.field.sort === id.sort) ? order : [...order, id.asc()]).map((s) => s.clause())
    }

    #executor(options: DocQueryOptions | undefined): EsExecutor {
        const executor = options?.executor ?? this.#spec.executor?.()
        if (executor === undefined)
            throw new Error(`DocQuery ${this.#spec.index}: no executor (setExecutor or the executor option)`)
        return executor
    }

    #beans(fields: readonly DocField[], hits: readonly EsHit[]): B[] {
        return hits.map((hit) => {
            const bean = this.#spec.beanFactory() as { [key: string]: unknown }
            for (const f of fields) {
                const value = readValue(f.kind, valueAt(hit._source, f.path))
                if (value !== undefined) bean[f.name] = value
            }
            return bean as B
        })
    }

    searchRequest(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): EsSearchRequest {
        const offset = options?.offset ?? 0
        const size = options?.limit ?? RowCap.MAX_ROWS + 1
        if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(size) || size < 0) {
            throw new InvalidRequestException(
                `a slice takes a non-negative offset and limit, not ${offset} and ${size}`
            )
        }
        if (offset + size > this.#spec.window) {
            throw new InvalidRequestException(
                `a slice ends past the first ${this.#spec.window} documents of the order: page with fetchAfter`
            )
        }
        return {
            index: this.#spec.index,
            query: this.#query(where),
            ...(offset > 0 ? { from: offset } : {}),
            size,
            sort: this.#sort(options?.orderBy),
            _source: this.#projected(prjBean).map((f) => f.path)
        }
    }

    async fetch(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<B[]> {
        const request = this.searchRequest(prjBean, where, options)
        const response = await this.#executor(options).search(request)
        const beans = this.#beans(this.#projected(prjBean), response.hits.hits)
        return options?.limit == null ? RowCap.fetched(0, beans) : beans
    }

    async fetchOne(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<B | null> {
        const beans = await this.fetch(prjBean, where, { ...options, limit: 1 })
        return beans[0] ?? null
    }

    async fetchAndCount(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<Counted<B>> {
        const request = { ...this.searchRequest(prjBean, where, options), track_total_hits: true }
        const response = await this.#executor(options).search(request)
        const beans = this.#beans(this.#projected(prjBean), response.hits.hits)
        return { items: options?.limit == null ? RowCap.fetched(0, beans) : beans, totalItems: totalOf(response) }
    }

    async fetchCount(where: EsQuery | null | undefined, options?: DocQueryOptions): Promise<number> {
        const response = await this.#executor(options).search({
            index: this.#spec.index,
            query: this.#query(where),
            size: 0,
            track_total_hits: true
        })
        return totalOf(response)
    }

    fetchById(id: unknown, prjBean?: B | null, options?: DocQueryOptions): Promise<B | null> {
        return this.fetchOne(prjBean, { term: { [this.#spec.id.exact]: id } }, options)
    }

    fetchAfter(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocCursorOptions
    ): Promise<Slice<B>> {
        return this.#step(prjBean, where, options, false)
    }

    async fetchAfterAndCount(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocCursorOptions
    ): Promise<Slice<B> & { readonly totalItems: number }> {
        const { items, next, totalItems } = await this.#step(prjBean, where, options, true)
        return { items, next, totalItems: totalItems ?? 0 }
    }

    async #step(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocCursorOptions,
        total: boolean
    ): Promise<Slice<B> & { readonly totalItems?: number }> {
        const limit = options.limit
        checkStep(limit)
        const sort = this.#sort(options.orderBy)
        const d = this.#spec.discriminator
        const signature = Cursor.signature(JSON.stringify({ index: this.#spec.index, d, sort }))
        const after = options.after == null ? null : Cursor.decode(options.after, signature, sort.length)
        const fields = this.#projected(prjBean)
        const response = await this.#executor(options).search({
            index: this.#spec.index,
            query: this.#query(where),
            size: limit + 1,
            sort,
            ...(after === null ? {} : { search_after: after }),
            ...(total ? { track_total_hits: true } : {}),
            _source: fields.map((f) => f.path)
        })
        const hits = response.hits.hits
        const page = hits.slice(0, limit)
        const last = page[page.length - 1]
        const next =
            hits.length > limit && last?.sort !== undefined
                ? Cursor.encode(signature, last.sort as CursorValue[])
                : null
        const items = this.#beans(fields, page)
        return total ? { items, next, totalItems: totalOf(response) } : { items, next }
    }

    toIndexMapping(): IndexDefinition {
        const properties: { [key: string]: unknown } = {}
        /** The object of the properties at a dotted path, created as inner objects on the way. */
        const at = (path: string): { [key: string]: unknown } => {
            let props = properties
            const parts = path.split('.')
            for (const part of parts.slice(0, -1)) {
                const inner = (props[part] ??= { properties: {} }) as { properties: { [key: string]: unknown } }
                props = inner.properties
            }
            return props
        }
        const leaf = (path: string) => path.split('.').at(-1)!
        const sub = (field: DocField, path: string | undefined) =>
            path !== undefined && path !== field.path && path.startsWith(field.path + '.')
                ? path.slice(field.path.length + 1)
                : undefined
        const d = this.#spec.discriminator
        if (d !== undefined) at(d.path)[leaf(d.path)] = { type: 'keyword' }
        for (const field of this.#spec.fields) {
            const own: { [key: string]: unknown } = { ...mappingType(field) }
            const subfields: { [key: string]: unknown } = {}
            const exact = sub(field, field.exact)
            if (exact !== undefined) {
                // an analyzed text, compared by its keyword subfield
                own['type'] = 'text'
                subfields[exact] = mappingType(field)
            }
            const words = sub(field, field.words)
            if (words !== undefined) {
                subfields[words] = { type: 'text', analyzer: 'wdc_words_index', search_analyzer: 'wdc_words_search' }
            }
            const sort = sub(field, field.sort)
            if (sort !== undefined && sort !== exact) {
                subfields[sort] = { type: 'keyword', normalizer: 'wdc_sort' }
            }
            if (Object.keys(subfields).length > 0) own['fields'] = subfields
            at(field.path)[leaf(field.path)] = own
        }
        return { settings: { analysis: ANALYSIS }, mappings: { properties } }
    }
}

/**
 * The analysis of `toIndexMapping`: the words of `matchingWords` (a word is a longest run of letters and digits,
 * folded; indexed with its beginnings, searched whole) and the normalizer of the orders that leave case and accents
 * aside.
 */
const ANALYSIS = {
    tokenizer: { wdc_word: { type: 'pattern', pattern: '[^\\p{L}\\p{N}]+' } },
    filter: { wdc_prefix: { type: 'edge_ngram', min_gram: 1, max_gram: 20, preserve_original: true } },
    analyzer: {
        wdc_words_index: { type: 'custom', tokenizer: 'wdc_word', filter: ['lowercase', 'asciifolding', 'wdc_prefix'] },
        wdc_words_search: { type: 'custom', tokenizer: 'wdc_word', filter: ['lowercase', 'asciifolding'] }
    },
    normalizer: { wdc_sort: { type: 'custom', filter: ['lowercase', 'asciifolding'] } }
} as const
