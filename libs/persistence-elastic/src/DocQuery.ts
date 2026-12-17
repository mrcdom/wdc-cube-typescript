/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    criteriaOf,
    Cursor,
    DistinctValuesRule,
    hasCriteria,
    hasSlice,
    InvalidRequestException,
    ReadOnlyRepository,
    ResultTooLargeException,
    RowCap,
    TextCriterion,
    type AggregateRow,
    type Counted,
    type DistinctValue,
    type DistinctValues,
    type DistinctValuesOptions,
    type StreamOptions,
    type CursorValue,
    type QueryAmbient,
    type Slice
} from 'wdc-persistence-domain'

import { runAggregate, type AggregateTarget, type DocAggregateOptions, type DocAggregateSpec } from './DocAggregate.js'
import { ID_PATH, mappingType, readValue, type DocField, type DocSort } from './DocField.js'
import { DocFieldsBuilder, makeField, readBean, valueAt } from './DocFieldsBuilder.js'
import {
    childScope,
    elementScope,
    nestedScope,
    parentScope,
    resolveTarget,
    type ChildScope,
    type DocElement,
    type DocScope,
    type ElementOf,
    type NestedScope,
    type ParentScope,
    type RelationTarget,
    type Target
} from './DocRelation.js'
import type {
    EsBulkItem,
    EsBulkOperation,
    EsExecutor,
    EsHit,
    EsQuery,
    EsSearchRequest,
    EsSearchResponse,
    EsVersion
} from './EsExecutor.js'
import { foldedLike } from './EsCriterionTranslator.js'
import {
    BulkWriteException,
    documentOf,
    idOf,
    mappingDifferences,
    partitionDifferences,
    partitionsOfMeta,
    mergeDeep,
    partialOf,
    recordVersion,
    versionOf,
    type DocBulkOperation,
    type DocBulkOptions,
    type DocDeleteOptions,
    type DocDeleteWhereOptions,
    type DocIndexOptions,
    type DocWriteOptions,
    type NestedList
} from './DocWrite.js'

export type { StrOptions, FieldOptions } from './DocFieldsBuilder.js'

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
    /** 1 to `RowCap.MAX_ROWS`; with `largeStep`, up to `RowCap.MAX_BATCH` and the index's window. */
    readonly limit: number
    /**
     * A step that does not reach a client a row at a time (an export that resumes from a cursor): its `limit` goes up
     * to `RowCap.MAX_BATCH` and the index's window, in one search. A step of the whole window cannot ask the document
     * past it, so a full step always answers a `next`, which may lead to an empty step.
     */
    readonly largeStep?: boolean
    /** The `next` of the previous step; none: from the first document. */
    readonly after?: string | null
}

/**
 * The options of {@link DocQuery.stream}: one of `max` and `first`, the `batch` of each step (1 to `RowCap.MAX_BATCH`
 * and to the index's window), the order, and how long the point in time lives between two steps.
 */
export type DocStreamOptions = DocQueryOptions &
    StreamOptions & {
        readonly orderBy?: readonly DocSort[]
        /**
         * `'index'`: no order, the documents as the index holds them (`_shard_doc` over the point in time), for a
         * reading that wants every document that matches, or the first N in any order. It needs no field of the
         * document, so it also reads a mapping whose id is only the `_id`; it takes no `orderBy`.
         */
        readonly order?: 'index'
        /** How long the point in time is kept between two steps; `1m` by default. */
        readonly keepAlive?: string
    }

/**
 * The values the semi-joins of one request already read: the same `values` asked twice in a request (the cards of a
 * dashboard, each with the same filter) is read once. A new map for each request.
 */
export type DocValuesMemo = Map<string, Promise<readonly unknown[]>>

/** The options of {@link DocQuery.values}. */
export interface DocValuesOptions extends DocQueryOptions {
    /** The most values the semi-join takes; more is refused (`ResultTooLargeException`), never cut. Up to 65 535. */
    readonly max: number
    readonly memo?: DocValuesMemo
}

/**
 * A field of {@link DocQuery.distinctValues}: one of the document, or one of the elements of a nested list, as
 * `list.field`.
 */
export type DocDistinctName<B> = (keyof B & string) | `${keyof B & string}.${string}`

/** The options of {@link DocQuery.distinctValues}: the domain's, with a label of several fields. */
export type DocDistinctValuesOptions = Omit<DistinctValuesOptions, 'label'> &
    DocQueryOptions & {
        /**
         * The field that labels each value, or several, whose texts are joined by {@link labelSeparator}: a code and
         * its city and state, `'São Paulo/SP'`. A text is looked for in the first; a document with none of them has
         * no label.
         */
        readonly label?: string | readonly string[]
        /** Between the parts of a label of several fields; `' - '` by default. */
        readonly labelSeparator?: string
        /**
         * Where a value's label is read. `'field'` (the default): the values of the label's fields, by `terms`
         * — a value with two labels comes once for each. `'document'`: the `_source` of one document that holds the
         * value (a `top_hits` of one), so each value comes once, with that document's label — for a label that
         * varies by document when only one matters, and for a list of objects that is not nested (`items.code`
         * labelled by `items.name`), whose label is then the one of the element that holds the value, never
         * another's.
         */
        readonly labelFrom?: DocLabelFrom
    }

/** Where {@link DocDistinctValuesOptions.labelFrom} reads a label. */
export type DocLabelFrom = 'field' | 'document'

/**
 * A value of {@link DocQuery.distinctValues}: with a label of several fields, also its parts, in the order of the
 * label's fields, `null` where the document lacks one — to build the name another way, or read a part apart. A value
 * without a label, and the blank, have every part `null`.
 */
export interface DocDistinctValue extends DistinctValue {
    readonly labelParts?: readonly (string | null)[]
}

/** The values of {@link DocQuery.distinctValues}. */
export interface DocDistinctValues extends DistinctValues {
    readonly values: readonly DocDistinctValue[]
}

/** A field of {@link DocQuery.distinctValuesOf}, with its own limit, blank and label over the shared ones. */
export interface DocDistinctField<B> {
    readonly field: DocDistinctName<B>
    readonly limit?: number
    readonly blank?: boolean
    readonly label?: string | readonly string[]
    readonly labelSeparator?: string
    readonly labelFrom?: DocLabelFrom
}

/** The options of {@link DocQuery.distinctValuesOf}, shared by its fields: no text (an autocomplete is one field). */
export type DocDistinctValuesOfOptions = Pick<DistinctValuesOptions, 'limit' | 'blank'> & DocQueryOptions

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
 *
 * A projection reads the relations it asks for: a nested list, the children and the parent of a join in the same
 * search (`inner_hits`); a reference by one more search for the whole slice.
 */
export interface DocQuery<B> {
    /** The index, or the logical key the executor resolves. */
    readonly index: string
    /** The kind of this mapping in a parent-child join (`setJoin`), or `undefined`. */
    readonly joinKind: string | undefined
    /** The field of a bean field, for the criteria and the order. */
    field(name: keyof B & string): DocField
    /** The criteria over a nested list: its fields under the list's path, and the `nested` query. */
    nested<K extends keyof B & string>(name: K): NestedScope<ElementOf<B[K]>>
    /** The criteria over the children of a join: their fields, and `has_child`. */
    children<K extends keyof B & string>(name: K): ChildScope<ElementOf<B[K]>>
    /** The criteria over the parent of a join: its fields, and `has_parent`. */
    parent<K extends keyof B & string>(name: K): ParentScope<ElementOf<B[K]>>
    /** The projection of every field (no relation). */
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
    /**
     * The distinct values of a field over the documents that match — the first half of a semi-join, whose second is
     * `EsCriterionTranslator.inValues(field, values)` (no value: no document). More than `max` is refused, never cut.
     */
    values(name: keyof B & string, where: EsQuery | null | undefined, options: DocValuesOptions): Promise<unknown[]>
    /**
     * The domain of a field over the documents that match: its values with their counts, the blank first, for a filter
     * panel; or, with a `text`, the values that have it, accents and case aside, for an autocomplete — the exact one,
     * then those that start with it, then the rest. The order is the domain's (`DistinctValuesRule`), not the bytes of a
     * `terms`. A text is looked for on the field's folded subfield (a `sort` one, or `fold`) when it has one; without
     * one, by a `regexp` of every form of each letter, as `FLIKE`.
     *
     * A field of a nested list (`list.field`) counts documents, not elements, and its blank is the documents with no
     * element that holds a value; `where` is still over the document.
     */
    distinctValues(
        name: DocDistinctName<B>,
        where: EsQuery | null | undefined,
        options: DocDistinctValuesOptions
    ): Promise<DocDistinctValues>
    /**
     * The domains of several fields in one search, for a filter panel: the same answer, field by field, as
     * {@link distinctValues}, by the field's name. The fields of one nested list share one `nested` aggregation.
     */
    distinctValuesOf(
        fields: readonly (DocDistinctName<B> | DocDistinctField<B>)[],
        where: EsQuery | null | undefined,
        options: DocDistinctValuesOfOptions
    ): Promise<Record<string, DocDistinctValues>>
    /**
     * The documents in the order, a step of `search_after` at a time over a point in time — for an export: every step
     * reads the index as it was when the reading began, so no document repeats or is lost when the index changes
     * meanwhile. With `max`, the total comes with the first step, from the same point, and more than `max` is refused
     * before any document; with `first`, only the first documents. The point in time is closed when the reading ends,
     * also when the caller leaves the loop early or a step fails.
     */
    stream(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocStreamOptions
    ): AsyncGenerator<B, void, undefined>
    /**
     * Aggregates the documents `where` selects, with the meaning `wdc-persistence-sql` gives it: grouped by fields or
     * periods of a date field, with one value per measure, ordered and cut as SQL does (see {@link DocAggregateSpec}).
     * The groups are read whole, by a composite aggregation; a distinct count is exact.
     */
    aggregate<G extends string = never, M extends string = never>(
        spec: DocAggregateSpec<G, M>,
        options?: DocQueryOptions & DocAggregateOptions
    ): Promise<AggregateRow<G | M>[]>
    /** The index the fields declare, for a test, a demonstration, or an index the application creates. */
    toIndexMapping(): IndexDefinition

    // :: Writes — one document at a time, or a bulk; Elasticsearch has no transaction, so neither have they

    /**
     * Writes the bean as a new document, its fields and nested lists (the relations to other documents are written by
     * their own mappings). A document with the same id is refused (`ConstraintViolationException`).
     */
    insert(bean: B, options?: DocWriteOptions): Promise<boolean>
    /** Writes the bean as the whole document with its id: created, or replacing the one there. */
    save(bean: B, options?: DocWriteOptions): Promise<boolean>
    /**
     * Writes some fields of the document with the bean's id, chosen as `Repository.update` chooses them — those the
     * projection marks, or that differ from `oldBean`; a `null` clears the field. `false` when there is nothing to write
     * or no document with the id. With `setVersioned`, an `oldBean` this mapping read carries its version: a change
     * since then refuses the write (`ConcurrentUpdateException`).
     */
    update(newBean: B, oldBean?: B | null, projection?: B | null, options?: DocWriteOptions): Promise<boolean>
    /** Deletes the document with this id; `false` when there is none. */
    deleteById(id: unknown, options?: DocDeleteOptions): Promise<boolean>
    /** Deletes the documents `where` selects (of this kind, when the index holds several); how many. */
    deleteWhere(where: EsQuery | null | undefined, options?: DocDeleteWhereOptions): Promise<number>
    /**
     * Sends the operations in one request (up to `RowCap.MAX_BATCH`), each as its method alone would; the result of
     * each, in their order. When some fail, `BulkWriteException` with every result: the others were written.
     */
    bulk(operations: readonly DocBulkOperation<B>[], options?: DocBulkOptions): Promise<EsBulkItem[]>
    /**
     * Creates the index `toIndexMapping` declares, with the application's settings and mappings merged over it;
     * `false` when it exists already, which is left as it is.
     */
    createIndex(options?: DocIndexOptions): Promise<boolean>
    /**
     * How the live index differs from the declared one, a line a difference (a field missing, of another type or
     * analyzer); none: it holds what the mapping reads. A missing index is one line.
     */
    verifyIndexMapping(options?: DocQueryOptions): Promise<string[]>
    /** The version a bean was read or written with (`setVersioned`), or `undefined`. */
    versionOf(bean: B): EsVersion | undefined
}

type NestedRelation = {
    readonly type: 'nested'
    readonly name: string
    readonly path: string
    readonly target: Target<unknown, DocElement<unknown>>
}
type ChildrenRelation = {
    readonly type: 'children'
    readonly name: string
    readonly target: Target<unknown, DocQuery<unknown>>
}
type ParentRelation = {
    readonly type: 'parent'
    readonly name: string
    readonly target: Target<unknown, DocQuery<unknown>>
}
type ReferenceRelation = {
    readonly type: 'reference'
    readonly name: string
    readonly local: string
    readonly target: Target<unknown, DocQuery<unknown>>
}
type Relation = NestedRelation | ChildrenRelation | ParentRelation | ReferenceRelation

const DEFAULT_WINDOW = 10000
const DEFAULT_INNER_WINDOW = 100
/** `search.max_buckets` (65 536), less the bucket that tells the values would be cut. */
const MAX_VALUES = 65535
/** How many values a label may have in `distinctValues`: more than one is rare (a name shared by two codes). */
const LABEL_VALUES = 10

/**
 * Declares how one kind of document is searched and read: its index, the field that holds its id, a discriminator
 * (when an index holds several kinds) or the kind of a parent-child join, its fields — the bean field, where it is in
 * `_source`, and the fields each operation reads (`exact`, `words`, `sort`) — and its relations. One field a line, as
 * `JsonQueryBuilder`:
 *
 * ```ts
 * // prettier-ignore
 * static readonly DOCS = new DocMappingBuilder<School>()
 *     .setIndex('schools')
 *     .setJoin('kind', 'school')
 *     .setBeanFactory(() => ({}))
 *     .setId('id')
 *     .addStr       ('id',       'id')
 *     .addStr       ('name',     'name', { exact: 'name.keyword', words: 'name.words' })
 *     .addNestedList('rooms',    ROOM)
 *     .addChildList ('teachers', () => TEACHERS)
 *     .addReference ('city',     () => CITIES, 'city_code')
 *     .build()
 * ```
 */
export class DocMappingBuilder<B> extends DocFieldsBuilder<B> {
    #index: string | undefined
    #discriminator: { readonly path: string; readonly value: string } | undefined
    #join: { readonly field: string; readonly kind: string } | undefined
    #executor: (() => EsExecutor) | undefined
    #id: string | undefined
    #versioned = false
    #window = DEFAULT_WINDOW
    #innerWindow = DEFAULT_INNER_WINDOW
    readonly #relations: Relation[] = []
    #rest: { readonly name: string; readonly properties?: { readonly [key: string]: unknown } } | undefined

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

    /**
     * The `join` field of a parent-child index and the kind of this mapping in it: every search starts with the
     * kind's term, and the relations of the join name it in `has_child` and `has_parent`.
     */
    setJoin(field: string, kind: string): this {
        this.#join = { field, kind }
        return this
    }

    /** The executor of the searches with no `executor` option. */
    setExecutor(supplier: () => EsExecutor): this {
        this.#executor = supplier
        return this
    }

    /**
     * The bean field (declared with its kind) that holds the document's id: it breaks the ties of every order —
     * Elasticsearch 9 does not sort by `_id` — `fetchById` asks by it, and a write makes it the `_id`. A field declared
     * at the path `_id` is the `_id` alone, not in `_source`: then no order breaks its ties, and a cursor or a stream is
     * refused.
     */
    setId(name: keyof B & string): this {
        this.#id = name
        return this
    }

    /**
     * Optimistic concurrency: every search brings the version of each document (`_seq_no`, `_primary_term`), kept with
     * its bean; an `update` or a `deleteById` given that bean sends it back, and a change since the reading refuses the
     * write (`ConcurrentUpdateException`).
     */
    setVersioned(): this {
        this.#versioned = true
        return this
    }

    /** The index's `max_result_window`: no slice reaches past it (10 000 by default). */
    setMaxResultWindow(window: number): this {
        this.#window = window
        return this
    }

    /** The index's `max_inner_result_window`: no collection read by `inner_hits` reaches past it (100 by default). */
    setMaxInnerResultWindow(window: number): this {
        this.#innerWindow = window
        return this
    }

    protected override declared(name: string): boolean {
        return super.declared(name) || this.#relations.some((r) => r.name === name)
    }

    #relation(relation: Relation): this {
        if (this.declared(relation.name)) {
            throw new Error(`DocMappingBuilder: the field ${relation.name} is declared twice`)
        }
        this.#relations.push(relation)
        return this
    }

    /**
     * A collection of objects held by the document, in a `nested` field (`path`, the bean field's name by default):
     * read from `_source` when the projection asks for it whole, by `inner_hits` when it carries criteria, an order or
     * a slice (`ProjectionList`).
     */
    addNestedList<K extends keyof B & string>(
        name: K,
        target: Target<ElementOf<B[K]>, DocElement<ElementOf<B[K]>>>,
        path: string = name
    ): this {
        return this.#relation({ type: 'nested', name, path, target: target as Target<unknown, DocElement<unknown>> })
    }

    /** The children of the document in a parent-child join, read by `inner_hits` of a `has_child`. */
    addChildList<K extends keyof B & string>(
        name: K,
        target: Target<ElementOf<B[K]>, DocQuery<ElementOf<B[K]>>>
    ): this {
        return this.#relation({ type: 'children', name, target: target as Target<unknown, DocQuery<unknown>> })
    }

    /**
     * The parent of the document in a parent-child join, read by `inner_hits` of a `has_parent`, in the same search. A
     * projection marked by `PV.filtered(bean, criteria)` also keeps only the documents whose parent matches.
     */
    addParent<K extends keyof B & string>(name: K, target: Target<ElementOf<B[K]>, DocQuery<ElementOf<B[K]>>>): this {
        return this.#relation({ type: 'parent', name, target: target as Target<unknown, DocQuery<unknown>> })
    }

    /**
     * A document of another kind or index whose id this document holds at `local`: one more search for the whole
     * slice (the ids of every document in it), none when the projection asks for the id only.
     */
    addReference<K extends keyof B & string>(
        name: K,
        target: Target<ElementOf<B[K]>, DocQuery<ElementOf<B[K]>>>,
        local: string
    ): this {
        return this.#relation({
            type: 'reference',
            name,
            local,
            target: target as Target<unknown, DocQuery<unknown>>
        })
    }

    /**
     * The rest of the document: a bean field that holds every key at the top of `_source` that no declared field,
     * list, relation or kind holds — read as it came, and written back at the top of the document, beside the
     * declared fields. A projection that asks for it reads the whole `_source`. `insert` and `save` replace the whole
     * document, so a bean without the rest writes a document without those keys. `properties` declares, for
     * `toIndexMapping`, the mapping of the keys of the rest it knows.
     */
    addRest(
        name: keyof B & string,
        options: { readonly mapping?: { readonly properties: { readonly [key: string]: unknown } } } = {}
    ): this {
        if (this.declared(name) || this.#relations.some((r) => r.name === name)) {
            throw new Error(`DocMappingBuilder: the field ${name} is declared twice`)
        }
        if (this.#rest !== undefined) throw new Error('DocMappingBuilder: a mapping has one rest (addRest)')
        this.#rest = { name, properties: options.mapping?.properties }
        return this
    }

    build(): DocQuery<B> {
        const index = this.#index
        const beanFactory = this.beanFactory
        if (index === undefined) throw new Error('DocMappingBuilder: setIndex is required')
        if (beanFactory === undefined) throw new Error('DocMappingBuilder: setBeanFactory is required')
        if (this.#id === undefined) throw new Error('DocMappingBuilder: setId is required')
        const join = this.#join
        if (join !== undefined && this.#discriminator !== undefined) {
            throw new Error('DocMappingBuilder: the kind of a join is its discriminator (setJoin or setDiscriminator)')
        }
        const fields = this.decls.map((d) => makeField(d))
        const id = fields.find((f) => f.name === this.#id)
        if (id === undefined) throw new Error(`DocMappingBuilder: the id ${this.#id} is not a declared field`)
        if (this.#rest !== undefined && fields.some((f) => f.name === this.#rest!.name)) {
            throw new Error(`DocMappingBuilder: the field ${this.#rest.name} is declared twice`)
        }
        const kind = join?.field ?? this.#discriminator?.path
        const taken = new Set(
            [
                ...fields.filter((f) => f.path !== ID_PATH).flatMap((f) => [f.path, f.partitions?.path]),
                ...this.#relations.map((r) =>
                    r.type === 'nested' ? r.path : r.type === 'reference' ? r.local : undefined
                ),
                kind
            ]
                .filter((p): p is string => p !== undefined)
                .map((p) => p.split('.')[0]!)
        )
        const rest = this.#rest === undefined ? undefined : { ...this.#rest, taken }
        return new BuiltDocQuery<B>({
            rest,
            index,
            discriminator: join === undefined ? this.#discriminator : { path: join.field, value: join.kind },
            join,
            beanFactory,
            executor: this.#executor,
            id,
            versioned: this.#versioned,
            window: this.#window,
            innerWindow: this.#innerWindow,
            fields,
            relations: [...this.#relations]
        })
    }
}

interface Spec<B> {
    readonly index: string
    readonly discriminator: { readonly path: string; readonly value: string } | undefined
    readonly join: { readonly field: string; readonly kind: string } | undefined
    readonly beanFactory: () => B
    readonly executor: (() => EsExecutor) | undefined
    readonly id: DocField
    readonly versioned: boolean
    readonly window: number
    readonly innerWindow: number
    /** The rest of the document (`addRest`), and the keys at the top of `_source` the mapping declares. */
    readonly rest:
        | {
              readonly name: string
              readonly properties?: { readonly [key: string]: unknown }
              readonly taken: ReadonlySet<string>
          }
        | undefined
    readonly fields: readonly DocField[]
    readonly relations: readonly Relation[]
}

function totalOf(total: number | { readonly value: number } | undefined): number {
    return typeof total === 'number' ? total : (total?.value ?? 0)
}

function checkStep(limit: number, largest: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > largest) {
        throw new InvalidRequestException(`a step of a cursor takes 1 to ${largest} rows, not ${String(limit)}`)
    }
}

type Bean = { [key: string]: unknown }
type Reader = (bean: Bean, hit: EsHit) => void
type SliceReader = (beans: readonly Bean[], hits: readonly EsHit[], options?: DocQueryOptions) => Promise<void>

/** What a projection asks of a search: the paths of `_source`, the `inner_hits`, and how to read a hit. */
interface Plan {
    readonly fields: readonly DocField[]
    readonly source: string[]
    /** The rest is asked: the whole `_source`. */
    readonly whole: boolean
    /** Optional clauses that bring the relations (`inner_hits`): a document without them still matches. */
    readonly should: EsQuery[]
    /** The clauses of a filtered relation, added to the condition. */
    readonly filter: EsQuery[]
    /** Reads the relations of one hit into its bean. */
    readonly readers: Reader[]
    /** Reads the relations of the whole slice, by one more search. */
    readonly after: SliceReader[]
}

/** The `_source` of a plan: the whole of it when the rest is asked, the paths of its fields otherwise. */
function sourceOf(plan: Plan): true | string[] {
    return plan.whole ? true : plan.source
}

/** The projection of a relation: the projected bean of the other side, and the criteria and slice it carries. */
interface RelationProjection {
    readonly bean: unknown
    readonly criteria: unknown
    readonly limit: number | undefined
    readonly offset: number | undefined
}

function relationProjection(value: unknown): RelationProjection {
    const list = Array.isArray(value) || value instanceof Set
    const first: unknown = list ? [...(value as Iterable<unknown>)][0] : value
    const criteria = list ? (hasCriteria(value) ? value.criteria : null) : criteriaOf(value)
    const slice = list && hasSlice(value) ? value : undefined
    return {
        bean: first === true ? undefined : first,
        criteria: criteria ?? null,
        limit: slice?.limit,
        offset: slice?.offset
    }
}

const MATCH_ALL: EsQuery = { match_all: {} }

class BuiltDocQuery<B> implements DocQuery<B> {
    readonly #spec: Spec<B>
    readonly #byName: ReadonlyMap<string, DocField>

    constructor(spec: Spec<B>) {
        this.#spec = spec
        this.#byName = new Map(spec.fields.map((f) => [f.name, f]))
    }

    get index(): string {
        return this.#spec.index
    }

    get joinKind(): string | undefined {
        return this.#spec.join?.kind
    }

    field(name: keyof B & string): DocField {
        const field = this.#byName.get(name)
        if (field === undefined) throw new Error(`DocQuery: ${name} is not a field of ${this.#spec.index}`)
        return field
    }

    #relationNamed<T extends Relation['type']>(name: string, type: T): Extract<Relation, { type: T }> {
        const relation = this.#spec.relations.find((r) => r.name === name)
        if (relation?.type !== type) {
            throw new Error(`DocQuery: ${name} is not a ${type} relation of ${this.#spec.index}`)
        }
        return relation as Extract<Relation, { type: T }>
    }

    nested<K extends keyof B & string>(name: K): NestedScope<ElementOf<B[K]>> {
        const relation = this.#relationNamed(name, 'nested')
        const element = resolveTarget(relation.target).QUERY
        return nestedScope(elementScope(element, relation.path), relation.path) as NestedScope<ElementOf<B[K]>>
    }

    children<K extends keyof B & string>(name: K): ChildScope<ElementOf<B[K]>> {
        const child = resolveTarget(this.#relationNamed(name, 'children').target).QUERY
        const kind = joinKindOf(child, name)
        return childScope(scopeOf(child), kind, (child as BuiltDocQuery<unknown>).#query(null)) as ChildScope<
            ElementOf<B[K]>
        >
    }

    parent<K extends keyof B & string>(name: K): ParentScope<ElementOf<B[K]>> {
        const parent = resolveTarget(this.#relationNamed(name, 'parent').target).QUERY
        const kind = joinKindOf(parent, name)
        return parentScope(scopeOf(parent), kind, (parent as BuiltDocQuery<unknown>).#query(null)) as ParentScope<
            ElementOf<B[K]>
        >
    }

    newProjectionBean(): B {
        const bean = this.#spec.beanFactory() as Bean
        for (const f of this.#spec.fields) bean[f.name] = true
        if (this.#spec.rest !== undefined) bean[this.#spec.rest.name] = true
        return bean as B
    }

    // :: Projection

    /** The fields a projection asks for: those set in it (and the id, always). */
    #projected(prjBean: unknown): DocField[] {
        if (prjBean == null) return [...this.#spec.fields]
        const asked = prjBean as Bean
        return this.#spec.fields.filter((f) => f === this.#spec.id || asked[f.name] != null)
    }

    #restAsked(prjBean: unknown): boolean {
        const rest = this.#spec.rest
        if (rest === undefined) return false
        if (prjBean == null) return true
        const asked = (prjBean as Bean)[rest.name]
        return asked != null && asked !== false
    }

    #plan(prjBean: unknown): Plan {
        const fields = this.#projected(prjBean)
        const plan: Plan = {
            fields,
            source: fields.filter((f) => f.path !== ID_PATH).map((f) => f.path),
            whole: this.#restAsked(prjBean),
            should: [],
            filter: [],
            readers: [],
            after: []
        }
        const asked = (prjBean ?? {}) as Bean
        for (const relation of this.#spec.relations) {
            const value = asked[relation.name]
            if (value == null || value === false) continue
            const projection = relationProjection(value)
            switch (relation.type) {
                case 'nested':
                    this.#planNested(plan, relation, projection)
                    break
                case 'children':
                    this.#planChildren(plan, relation, projection)
                    break
                case 'parent':
                    this.#planParent(plan, relation, projection)
                    break
                case 'reference':
                    this.#planReference(plan, relation, projection)
                    break
            }
        }
        return plan
    }

    #innerSlice(name: string, projection: RelationProjection): { from?: number; size: number } {
        const from = projection.offset ?? 0
        const size = projection.limit ?? this.#spec.innerWindow
        if (from + size > this.#spec.innerWindow) {
            throw new InvalidRequestException(
                `the collection ${name} ends past the first ${this.#spec.innerWindow} items (max_inner_result_window)`
            )
        }
        return { ...(from > 0 ? { from } : {}), size }
    }

    /** The items of an `inner_hits`; more than the window with no limit asked is refused, never cut. */
    #innerItems(hit: EsHit, name: string, projection: RelationProjection): readonly EsHit[] {
        const inner = hit.inner_hits?.[name]?.hits
        const items = inner?.hits ?? []
        if (projection.limit === undefined && totalOf(inner?.total) > (projection.offset ?? 0) + items.length) {
            throw new ResultTooLargeException(
                `the collection ${name} has more than ${this.#spec.innerWindow} items (max_inner_result_window): slice it`
            )
        }
        return items
    }

    #planNested(plan: Plan, relation: NestedRelation, projection: RelationProjection): void {
        const target = resolveTarget(relation.target)
        const element = target.QUERY
        const scope = elementScope(element, relation.path)
        const asked = (projection.bean ?? element.newProjectionBean()) as Bean
        const fields = scope.fields.filter((f) => asked[f.name] != null)
        const relative = fields.map((f) => ({ field: f, relative: f.path.slice(relation.path.length + 1) }))
        const order = projection.criteria == null ? [] : (target.order?.(projection.criteria, scope) ?? [])
        const conditions = conditionsOf(target, projection.criteria, scope, relation.name)
        const whole =
            conditions === null &&
            order.length === 0 &&
            projection.limit === undefined &&
            projection.offset === undefined
        if (whole) {
            // the list as the document holds it, in its order: no inner_hits, no window
            plan.source.push(...fields.map((f) => f.path))
            plan.readers.push((bean, hit) => {
                const list = valueAt(hit._source, relation.path)
                const items: unknown[] = list == null ? [] : Array.isArray(list) ? list : [list]
                bean[relation.name] = items.map((item) => readBean(element.beanFactory, relative, item))
            })
            return
        }
        plan.should.push({
            nested: {
                path: relation.path,
                query: conditions ?? MATCH_ALL,
                inner_hits: {
                    name: relation.name,
                    ...this.#innerSlice(relation.name, projection),
                    ...(order.length === 0 ? {} : { sort: order.map((s) => s.clause()) }),
                    _source: fields.map((f) => f.path)
                }
            }
        })
        plan.readers.push((bean, hit) => {
            const items = this.#innerItems(hit, relation.name, projection)
            bean[relation.name] = items.map((item) => readBean(element.beanFactory, relative, item._source))
        })
    }

    #planChildren(plan: Plan, relation: ChildrenRelation, projection: RelationProjection): void {
        const target = resolveTarget(relation.target)
        const child = target.QUERY as BuiltDocQuery<unknown>
        const scope = scopeOf(child)
        const order = projection.criteria == null ? [] : (target.order?.(projection.criteria, scope) ?? [])
        const conditions = conditionsOf(target, projection.criteria, scope, relation.name)
        const inner = child.#innerPlan(projection.bean, relation.name)
        plan.should.push({
            has_child: {
                type: joinKindOf(child, relation.name),
                // the child's kind with the conditions: never a match_all, which would reach nested objects
                query: child.#query(conditions),
                inner_hits: {
                    name: relation.name,
                    ...this.#innerSlice(relation.name, projection),
                    // the children's order, and their id after it: an inner slice is as stable as a slice
                    sort: child.#sort(order),
                    _source: inner.source
                }
            }
        })
        plan.readers.push((bean, hit) => {
            bean[relation.name] = this.#innerItems(hit, relation.name, projection).map((item) => inner.read(item))
        })
    }

    #planParent(plan: Plan, relation: ParentRelation, projection: RelationProjection): void {
        const target = resolveTarget(relation.target)
        const parent = target.QUERY as BuiltDocQuery<unknown>
        const conditions = conditionsOf(target, projection.criteria, scopeOf(parent), relation.name)
        const inner = parent.#innerPlan(projection.bean, relation.name)
        const clause = {
            has_parent: {
                parent_type: joinKindOf(parent, relation.name),
                // the parent's kind with the conditions: a match_all brings the parent's nested objects as inner hits
                query: parent.#query(conditions),
                inner_hits: { name: relation.name, size: 1, _source: inner.source }
            }
        }
        // filtered: only the documents whose parent matches; otherwise every document, with its parent
        if (conditions === null) plan.should.push(clause)
        else plan.filter.push(clause)
        plan.readers.push((bean, hit) => {
            const item = hit.inner_hits?.[relation.name]?.hits.hits[0]
            if (item !== undefined) bean[relation.name] = inner.read(item)
        })
    }

    #planReference(plan: Plan, relation: ReferenceRelation, projection: RelationProjection): void {
        if (projection.criteria != null) {
            throw new InvalidRequestException(
                `the reference ${relation.name} takes no criteria: filter by a semi-join (values) instead`
            )
        }
        plan.source.push(relation.local)
        plan.after.push(async (beans, hits, options) => {
            const target = resolveTarget(relation.target).QUERY as BuiltDocQuery<unknown>
            const id = target.#spec.id
            const keys = hits.map((hit) => readValue(id.kind, valueAt(hit._source, relation.local)))
            const asked = projection.bean ?? target.newProjectionBean()
            if (projection.bean !== undefined && target.#projected(asked).every((f) => f === id)) {
                // the projection asks for the id only: built from this document, with no search
                keys.forEach((key, i) => {
                    if (key !== undefined) {
                        beans[i]![relation.name] = { ...(target.#spec.beanFactory() as Bean), [id.name]: key }
                    }
                })
                return
            }
            const distinct = [...new Map(keys.filter((k) => k !== undefined).map((k) => [keyOf(k), k])).values()]
            if (distinct.length === 0) return
            const related = (await target.fetch(asked, inValuesOf(id, distinct), {
                ...options,
                limit: distinct.length
            })) as Bean[]
            const byKey = new Map(related.map((r) => [keyOf(r[id.name]), r]))
            keys.forEach((key, i) => {
                const found = key === undefined ? undefined : byKey.get(keyOf(key))
                if (found !== undefined) beans[i]![relation.name] = found
            })
        })
    }

    /** The `_source` and the reading of this mapping as the other side of a relation, with no relation of its own. */
    #innerPlan(prjBean: unknown, relation: string): { source: true | string[]; read: (hit: EsHit) => unknown } {
        const plan = this.#plan(prjBean)
        if (plan.should.length > 0 || plan.filter.length > 0 || plan.after.length > 0) {
            throw new InvalidRequestException(`the relation ${relation} reads no relation of its own`)
        }
        return { source: sourceOf(plan), read: (hit) => this.#beanOf(plan, hit) }
    }

    #beanOf(plan: Plan, hit: EsHit): Bean {
        const source =
            this.#spec.id.path === ID_PATH
                ? { ...(hit._source as object | undefined), [ID_PATH]: hit._id }
                : hit._source
        const bean = readBean(
            this.#spec.beanFactory as () => Bean,
            plan.fields.map((f) => ({ field: f, relative: f.path })),
            source
        )
        const rest = this.#spec.rest
        if (plan.whole && rest !== undefined) {
            const all = (hit._source ?? {}) as Bean
            bean[rest.name] = Object.fromEntries(Object.entries(all).filter(([key]) => !rest.taken.has(key)))
        }
        for (const read of plan.readers) read(bean, hit)
        if (hit._seq_no !== undefined && hit._primary_term !== undefined) {
            recordVersion(bean, { seqNo: hit._seq_no, primaryTerm: hit._primary_term })
        }
        return bean
    }

    /** What a search of this mapping adds: the versions, when it is versioned. */
    get #versioning(): { seq_no_primary_term?: true } {
        return this.#spec.versioned ? { seq_no_primary_term: true } : {}
    }

    async #beans(plan: Plan, hits: readonly EsHit[], options: DocQueryOptions | undefined): Promise<B[]> {
        const beans = hits.map((hit) => this.#beanOf(plan, hit))
        for (const read of plan.after) await read(beans, hits, options)
        return beans as B[]
    }

    // :: Searches

    #query(where: EsQuery | null | undefined, plan?: Plan): EsQuery {
        const d = this.#spec.discriminator
        const filter = [
            ...(d === undefined ? [] : [{ term: { [d.path]: d.value } }]),
            ...(where == null ? [] : [where]),
            ...(plan?.filter ?? [])
        ]
        const should = plan?.should ?? []
        if (should.length > 0) {
            return { bool: { filter, should, minimum_should_match: 0 } }
        }
        return filter.length === 0 ? MATCH_ALL : { bool: { filter } }
    }

    /** The order, and the id after it — unless the order already reads the id, which then breaks no tie. */
    #sort(orderBy: readonly DocSort[] | undefined) {
        const order = orderBy ?? []
        if (order.some((s) => s.field.sort === ID_PATH)) {
            throw new InvalidRequestException('Elasticsearch 9 does not order by _id: order by a field of the document')
        }
        const id = this.#spec.id
        if (id.path === ID_PATH) return order.map((s) => s.clause())
        return (
            order.some((s) => s.nested === undefined && s.field.sort === id.sort) ? order : [...order, id.asc()]
        ).map((s) => s.clause())
    }

    /** A cursor reads the position of the last document: the order must end by a field of the document unique to it. */
    #checkPaging(): void {
        if (this.#spec.id.path === ID_PATH) {
            throw new InvalidRequestException(
                `the id of ${this.#spec.index} is only the _id, which no order reads: a cursor or a stream needs it in a field`
            )
        }
    }

    #executor(options: DocQueryOptions | undefined): EsExecutor {
        const executor = options?.executor ?? this.#spec.executor?.()
        if (executor === undefined)
            throw new Error(`DocQuery ${this.#spec.index}: no executor (setExecutor or the executor option)`)
        return executor
    }

    #request(plan: Plan, where: EsQuery | null | undefined, options: DocFetchOptions | undefined): EsSearchRequest {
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
            query: this.#query(where, plan),
            ...(offset > 0 ? { from: offset } : {}),
            size,
            sort: this.#sort(options?.orderBy),
            _source: sourceOf(plan),
            ...this.#versioning
        }
    }

    searchRequest(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): EsSearchRequest {
        return this.#request(this.#plan(prjBean), where, options)
    }

    async fetch(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options?: DocFetchOptions
    ): Promise<B[]> {
        const plan = this.#plan(prjBean)
        const response = await this.#executor(options).search(this.#request(plan, where, options))
        const hits = options?.limit == null ? RowCap.fetched(0, [...response.hits.hits]) : response.hits.hits
        return this.#beans(plan, hits, options)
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
        const plan = this.#plan(prjBean)
        const request = { ...this.#request(plan, where, options), track_total_hits: true }
        const response = await this.#executor(options).search(request)
        const hits = options?.limit == null ? RowCap.fetched(0, [...response.hits.hits]) : response.hits.hits
        return { items: await this.#beans(plan, hits, options), totalItems: totalOf(response.hits.total) }
    }

    async fetchCount(where: EsQuery | null | undefined, options?: DocQueryOptions): Promise<number> {
        const response = await this.#executor(options).search({
            index: this.#spec.index,
            query: this.#query(where),
            size: 0,
            track_total_hits: true
        })
        return totalOf(response.hits.total)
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
        checkStep(limit, options.largeStep === true ? Math.min(RowCap.MAX_BATCH, this.#spec.window) : RowCap.MAX_ROWS)
        this.#checkPaging()
        // one past the step tells whether more follow; a step of the whole window has no room for it
        const size = Math.min(limit + 1, this.#spec.window)
        const sort = this.#sort(options.orderBy)
        const d = this.#spec.discriminator
        const signature = Cursor.signature(JSON.stringify({ index: this.#spec.index, d, sort }))
        const after = options.after == null ? null : Cursor.decode(options.after, signature, sort.length)
        const plan = this.#plan(prjBean)
        const response = await this.#executor(options).search({
            index: this.#spec.index,
            query: this.#query(where, plan),
            size,
            sort,
            ...(after === null ? {} : { search_after: after }),
            ...(total ? { track_total_hits: true } : {}),
            _source: sourceOf(plan),
            ...this.#versioning
        })
        const hits = response.hits.hits
        const page = hits.slice(0, limit)
        const last = page[page.length - 1]
        const more = size > limit ? hits.length > limit : hits.length === limit
        const next = more && last?.sort !== undefined ? Cursor.encode(signature, last.sort as CursorValue[]) : null
        const items = await this.#beans(plan, page, options)
        return total ? { items, next, totalItems: totalOf(response.hits.total) } : { items, next }
    }

    aggregate<G extends string = never, M extends string = never>(
        spec: DocAggregateSpec<G, M>,
        options?: DocQueryOptions & DocAggregateOptions
    ): Promise<AggregateRow<G | M>[]> {
        const target: AggregateTarget = {
            index: this.#spec.index,
            field: (name) => this.field(name as keyof B & string),
            nested: (list, name) => {
                const relation = this.#spec.relations.find((r) => r.type === 'nested' && r.name === list)
                if (relation?.type !== 'nested') return undefined
                const element = resolveTarget(relation.target).QUERY
                try {
                    return { path: relation.path, field: elementScope(element, relation.path).field(name as never) }
                } catch {
                    return undefined
                }
            },
            query: (where) => this.#query(where),
            executor: this.#executor(options)
        }
        return runAggregate(target, spec, options)
    }

    async *stream(
        prjBean: B | null | undefined,
        where: EsQuery | null | undefined,
        options: DocStreamOptions
    ): AsyncGenerator<B, void, undefined> {
        const { batch, rows, refuse } = ReadOnlyRepository.checkStream(options)
        if (batch > this.#spec.window) {
            throw new InvalidRequestException(
                `a step of a stream takes up to the window of the index, ${this.#spec.window} documents, not ${batch}`
            )
        }
        const indexOrder = options.order === 'index'
        if (indexOrder && options.orderBy !== undefined) {
            throw new InvalidRequestException(`a stream in the order of the index takes no orderBy`)
        }
        if (!indexOrder) this.#checkPaging()
        const executor = this.#executor(options)
        const { openPointInTime, closePointInTime } = executor
        if (openPointInTime === undefined || closePointInTime === undefined) {
            throw new Error(`DocQuery ${this.#spec.index}: the executor opens no point in time, which a stream needs`)
        }
        const plan = this.#plan(prjBean)
        // the tie-break of a point in time, which reads no field of the document
        const sort = indexOrder ? [{ _shard_doc: { order: 'asc' as const } }] : this.#sort(options.orderBy)
        const query = this.#query(where, plan)
        // a projection of the _id alone reads no _source
        const source = plan.whole ? true : plan.source.length === 0 ? false : plan.source
        const keepAlive = options.keepAlive ?? '1m'
        let pit = await openPointInTime.call(executor, this.#spec.index, keepAlive)
        try {
            // `max` reads one past it, so that a document the point missed is still not cut in silence
            const until = refuse ? rows + 1 : rows
            let read = 0
            let after: readonly unknown[] | undefined
            while (read < until) {
                const size = Math.min(batch, until - read)
                const counts = refuse && after === undefined
                const response = await executor.search({
                    index: this.#spec.index,
                    pit: { id: pit, keep_alive: keepAlive },
                    query,
                    size,
                    sort,
                    ...(after === undefined ? {} : { search_after: after }),
                    ...(counts ? { track_total_hits: true } : {}),
                    _source: source,
                    ...this.#versioning
                })
                pit = response.pit_id ?? pit
                if (counts) {
                    const total = totalOf(response.hits.total)
                    if (total > rows) {
                        throw new ResultTooLargeException(
                            `${total} documents match, more than the ${rows} the reading may bring`
                        )
                    }
                }
                const hits = response.hits.hits
                for (const bean of await this.#beans(plan, hits, options)) {
                    if (++read > rows) {
                        throw new ResultTooLargeException(`more than the ${rows} documents the reading may bring`)
                    }
                    yield bean
                }
                const last = hits[hits.length - 1]
                if (hits.length < size || last?.sort === undefined) break
                after = last.sort
            }
        } finally {
            // the reading's outcome is what the caller sees: a point that fails to close expires by its keep-alive
            await closePointInTime.call(executor, pit).catch(() => undefined)
        }
    }

    values(name: keyof B & string, where: EsQuery | null | undefined, options: DocValuesOptions): Promise<unknown[]> {
        const field = this.field(name)
        const max = options.max
        if (!Number.isInteger(max) || max < 1 || max > MAX_VALUES) {
            throw new InvalidRequestException(`a semi-join takes 1 to ${MAX_VALUES} values, not ${String(max)}`)
        }
        const request: EsSearchRequest = {
            index: this.#spec.index,
            query: this.#query(where),
            size: 0,
            aggs: { values: { terms: { field: field.exact, size: max + 1 } } }
        }
        const key = JSON.stringify(request)
        const memoized = options.memo?.get(key)
        if (memoized !== undefined) return memoized.then((values) => [...values])
        const read = this.#executor(options)
            .search(request)
            .then((response) => {
                const values = response.aggregations?.['values'] as { buckets?: readonly Bucket[] } | undefined
                const buckets = values?.buckets ?? []
                if (buckets.length > max) {
                    throw new ResultTooLargeException(
                        `the semi-join on ${this.#spec.index}.${name} matches more than ${max} values`
                    )
                }
                return buckets.map((b) => bucketValue(field, b))
            })
        options.memo?.set(key, read)
        return read
    }

    async distinctValues(
        name: DocDistinctName<B>,
        where: EsQuery | null | undefined,
        options: DocDistinctValuesOptions
    ): Promise<DocDistinctValues> {
        const plan = this.#distinctPlan(name, options)
        const checked = plan.checked
        if (checked.text === '') return { values: [], more: false }
        const executor = this.#executor(options)
        const labelled = plan.labels.length > 0
        const answer = (values: readonly DocDistinctValue[], more: boolean): DocDistinctValues =>
            DistinctValuesRule.answer(values, checked, more, labelled, plan.searched) as DocDistinctValues
        const read = async (clause?: EsQuery, out?: EsQuery, blank = false) => {
            const aggs = distinctAggs([{ plan, prefix: '', blank }])
            const response = await this.#distinctSearch(executor, where, aggs, clause, out)
            return readDistinct(plan, '', blank, response.aggregations)
        }
        if (checked.text === undefined) {
            const all = await read(undefined, undefined, checked.blank)
            return answer(all.values, all.more)
        }
        // the values that start with the text are read first; those that have it elsewhere, if the first do not fill
        // the list, apart, or the first could fall beyond the candidates of a terms by bytes. A folded subfield is
        // the cheap way; without one, a regexp of every form of each letter (FLIKE)
        const searched = plan.labels[0] ?? plan.field
        const scoped = (clause: EsQuery): EsQuery =>
            plan.path === undefined ? clause : { nested: { path: plan.path, query: clause } }
        const text = TextCriterion.escape(checked.text)
        const starts = scoped(foldedLike(searched, 'FLIKE', `${text}%`))
        const first = await read(starts)
        if (first.values.length > checked.limit) return answer(first.values, true)
        const rest = await read(scoped(foldedLike(searched, 'FLIKE', `%${text}%`)), starts)
        // the documents of the two are apart, so a value in both (a list with two that have the text) sums
        return answer(mergeDistinct(first.values, rest.values), first.more || rest.more)
    }

    async distinctValuesOf(
        fields: readonly (DocDistinctName<B> | DocDistinctField<B>)[],
        where: EsQuery | null | undefined,
        options: DocDistinctValuesOfOptions
    ): Promise<Record<string, DocDistinctValues>> {
        if ((options as { text?: unknown }).text !== undefined) {
            throw new InvalidRequestException(
                'distinct values of several fields take no text: an autocomplete reads one field (distinctValues)'
            )
        }
        const reads = fields.map((f, i) => {
            const spec: DocDistinctField<B> = typeof f === 'string' ? { field: f } : f
            const plan = this.#distinctPlan(spec.field, {
                limit: spec.limit ?? options.limit,
                ...((spec.blank ?? options.blank) !== undefined ? { blank: spec.blank ?? options.blank } : {}),
                ...(spec.label === undefined ? {} : { label: spec.label }),
                ...(spec.labelSeparator === undefined ? {} : { labelSeparator: spec.labelSeparator }),
                ...(spec.labelFrom === undefined ? {} : { labelFrom: spec.labelFrom })
            })
            return { plan, prefix: `d${i}_`, blank: plan.checked.blank }
        })
        const names = new Set<string>()
        for (const { plan } of reads) {
            if (names.has(plan.name)) {
                throw new InvalidRequestException(`distinct values of several fields name ${plan.what} twice`)
            }
            names.add(plan.name)
        }
        if (reads.length === 0) return {}
        // one search holds at most search.max_buckets: a labelled value has a bucket under it
        const buckets = reads.reduce(
            (sum, { plan }) =>
                sum + DistinctValuesRule.candidates(plan.checked.limit) * (plan.labels.length > 0 ? 2 : 1),
            0
        )
        if (buckets > MAX_VALUES) {
            throw new InvalidRequestException(
                `distinct values of ${reads.map((r) => r.plan.what).join(', ')} read up to ${buckets} buckets, ` +
                    `more than the ${MAX_VALUES} of one search: ask for fewer fields at a time, or smaller limits`
            )
        }
        const response = await this.#distinctSearch(this.#executor(options), where, distinctAggs(reads))
        const out: Record<string, DocDistinctValues> = {}
        for (const r of reads) {
            const read = readDistinct(r.plan, r.prefix, r.blank, response.aggregations)
            out[r.plan.name] = DistinctValuesRule.answer(
                read.values,
                r.plan.checked,
                read.more,
                r.plan.labels.length > 0,
                r.plan.searched
            ) as DocDistinctValues
        }
        return out
    }

    /** The field of `distinctValues`: one of the document, or of the elements of a nested list (`list.field`). */
    #distinctField(name: string): { field: DocField; path: string | undefined } {
        const top = this.#byName.get(name)
        if (top !== undefined) return { field: top, path: undefined }
        const dot = name.indexOf('.')
        const relation = dot > 0 ? this.#spec.relations.find((r) => r.name === name.slice(0, dot)) : undefined
        if (relation?.type === 'nested') {
            const scope = elementScope(resolveTarget(relation.target).QUERY, relation.path)
            const field = scope.fields.find((f) => f.name === name.slice(dot + 1))
            if (field !== undefined) return { field, path: relation.path }
        }
        throw new Error(`DocQuery: ${name} is not a field of ${this.#spec.index}`)
    }

    /** What `distinctValues` reads for a field, its options checked. */
    #distinctPlan(name: string, options: DocDistinctValuesOptions): DistinctPlan {
        const { field, path } = this.#distinctField(name)
        const what = `${this.#spec.index}.${name}`
        const labelNames =
            options.label === undefined ? [] : typeof options.label === 'string' ? [options.label] : [...options.label]
        if (Array.isArray(options.label) && labelNames.length === 0) {
            throw new InvalidRequestException(`distinct values of ${what} take a label of one field or more, not none`)
        }
        const checked = DistinctValuesRule.check({
            limit: options.limit,
            ...(options.text === undefined ? {} : { text: options.text }),
            ...(options.blank === undefined ? {} : { blank: options.blank }),
            ...(labelNames.find((n) => n.length === 0) === undefined
                ? labelNames.length === 0
                    ? {}
                    : { label: labelNames[0]! }
                : { label: '' })
        })
        if (field.kind === 'odt' || field.kind === 'json' || field.kind === 'geo') {
            throw new InvalidRequestException(`distinct values of ${what}, a field of kind ${field.kind}`)
        }
        const labelFrom = options.labelFrom ?? 'field'
        if (labelFrom !== 'field' && labelFrom !== 'document') {
            throw new InvalidRequestException(
                `distinct values of ${what} read a label from 'field' or 'document', not ${String(labelFrom)}`
            )
        }
        const labels = labelNames.map((n) => this.field(n as keyof B & string))
        // a list of texts labels from a document only: the element that holds the value has the label
        const labelKind = (l: DocField) => l.kind === 'str' || (labelFrom === 'document' && l.kind === 'strList')
        if (
            labels.some((l, i) => !labelKind(l) || labelNames[i] === name || labelNames.indexOf(labelNames[i]!) !== i)
        ) {
            throw new InvalidRequestException(
                `distinct values of ${what} labelled by ${labelNames.join(', ')}, ` +
                    'which are not other text fields of the mapping, each once'
            )
        }
        if (labelFrom === 'document' && labels.length === 0) {
            throw new InvalidRequestException(`distinct values of ${what} read a label from a document, but have none`)
        }
        if (path !== undefined && labels.length > 0) {
            throw new InvalidRequestException(`distinct values of ${what}, a field of a nested list, take no label`)
        }
        const text = field.kind === 'str' || field.kind === 'strList'
        if (checked.text !== undefined && labels.length === 0 && !text) {
            throw new InvalidRequestException(`distinct values of ${what} by a text need a text field, or a label`)
        }
        const separator = options.labelSeparator ?? ' - '
        return {
            name,
            what,
            field,
            path,
            labels,
            separator,
            labelFrom,
            checked,
            blankEmpty: text && field.blank === 'absentOrEmpty',
            // a label of several fields: a text is looked for in its first part
            ...(labels.length > 1 ? { searched: (v: DocDistinctValue) => v.labelParts?.[0] ?? '' } : {})
        }
    }

    /** One search of `distinctValues`: the documents `where` selects, and a clause on the text, with these aggs. */
    #distinctSearch(
        executor: EsExecutor,
        where: EsQuery | null | undefined,
        aggs: { readonly [name: string]: object },
        clause?: EsQuery,
        out?: EsQuery
    ): Promise<EsSearchResponse> {
        const query = this.#query(where)
        // the base's filters join the clause's, rather than a bool inside a bool
        const base = query === MATCH_ALL ? [] : filtersOf(query)
        const filter = [...base, ...(clause === undefined ? [] : [clause])]
        return executor.search({
            index: this.#spec.index,
            query:
                filter.length === 0 && out === undefined
                    ? MATCH_ALL
                    : { bool: { filter, ...(out === undefined ? {} : { must_not: [out] }) } },
            size: 0,
            aggs
        })
    }

    // :: Writes

    #writer(executor: EsExecutor | undefined, method: keyof EsExecutor) {
        const e = executor ?? this.#executor(undefined)
        if (e[method] === undefined) {
            throw new Error(`DocQuery ${this.#spec.index}: the executor has no ${method}, which this write needs`)
        }
        return e
    }

    get #lists(): NestedList[] {
        return this.#spec.relations
            .filter((r): r is NestedRelation => r.type === 'nested')
            .map((r) => ({ name: r.name, path: r.path, decls: resolveTarget(r.target).QUERY.decls }))
    }

    /** A child kind of a join: one with a parent, whose documents live in the parent's shard. */
    get #child(): boolean {
        return this.#spec.join !== undefined && this.#spec.relations.some((r) => r.type === 'parent')
    }

    /** The routing of a write: the parent's id for a child kind, which needs it. */
    #routing(parent: unknown, what: string): { routing?: string } {
        if (!this.#child) return {}
        return { routing: this.#parentId(parent, what) }
    }

    /** The parent's id of a child of a join, as text: the `parent` option, a text or a number. */
    #parentId(parent: unknown, what: string): string {
        if (typeof parent === 'string' || typeof parent === 'number' || typeof parent === 'bigint')
            return String(parent)
        throw new InvalidRequestException(
            `${what} of a ${this.#spec.join!.kind} takes its parent's id, a text or a number (the parent option)`
        )
    }

    /** The whole document of a bean, with what a write adds: the kind, or the join field and its parent. */
    #document(bean: B, parent: unknown): object {
        const doc = documentOf(this.#spec.fields, this.#lists, bean) as { [key: string]: unknown }
        Object.assign(doc, this.#restOf(bean, 'a write'))
        const join = this.#spec.join
        const d = this.#spec.discriminator
        if (join !== undefined) {
            doc[join.field] = this.#child ? { name: join.kind, parent: this.#parentId(parent, 'a write') } : join.kind
        } else if (d !== undefined) {
            setPath(doc, d.path, d.value)
        }
        return doc
    }

    /** The keys of the rest of a bean, checked: an object, none of them a key the mapping declares. */
    #restOf(bean: unknown, what: string): Bean {
        const rest = this.#spec.rest
        if (rest === undefined) return {}
        const value = (bean as Bean)[rest.name]
        if (value == null) return {}
        if (typeof value !== 'object' || Array.isArray(value)) {
            throw new InvalidRequestException(`${what}: the rest ${rest.name} is an object, not ${typeof value}`)
        }
        for (const key of Object.keys(value)) {
            if (rest.taken.has(key)) {
                throw new InvalidRequestException(
                    `${what}: the key ${key} of the rest ${rest.name} is declared by the mapping`
                )
            }
        }
        return value as Bean
    }

    /**
     * What an update writes of the rest: when the projection marks it (with no projection, when `oldBean` is given or
     * the bean has it), the keys whose value changed; with `oldBean`, a key taken out is written as `null`, since a
     * partial update cannot remove a key — `save` replaces the document.
     */
    #restUpdate(newBean: B, oldBean: B | null | undefined, projection: B | null | undefined): Bean {
        const rest = this.#spec.rest
        if (rest === undefined) return {}
        const marked =
            projection != null
                ? (projection as Bean)[rest.name] != null && (projection as Bean)[rest.name] !== false
                : oldBean != null || (newBean as Bean)[rest.name] != null
        if (!marked) return {}
        const now = this.#restOf(newBean, 'an update')
        const before = oldBean == null ? {} : this.#restOf(oldBean, 'an update')
        const doc: Bean = {}
        for (const [key, value] of Object.entries(now)) {
            if (JSON.stringify(value) !== JSON.stringify(before[key])) doc[key] = value
        }
        for (const key of Object.keys(before)) if (!(key in now)) doc[key] = null
        return doc
    }

    #whole(bean: B, opType: 'create' | 'index', options: DocWriteOptions | undefined) {
        const what = opType === 'create' ? 'an insert' : 'a save'
        return {
            index: this.#spec.index,
            id: idOf(this.#spec.id, bean, what),
            document: this.#document(bean, options?.parent),
            opType,
            ...this.#routing(options?.parent, what)
        }
    }

    async insert(bean: B, options?: DocWriteOptions): Promise<boolean> {
        const request = this.#whole(bean, 'create', options)
        const result = await this.#writer(options?.executor, 'index').index!({ ...request, refresh: options?.refresh })
        recordVersion(bean, result.version)
        return true
    }

    async save(bean: B, options?: DocWriteOptions): Promise<boolean> {
        const request = this.#whole(bean, 'index', options)
        const result = await this.#writer(options?.executor, 'index').index!({ ...request, refresh: options?.refresh })
        recordVersion(bean, result.version)
        return true
    }

    #partial(newBean: B, oldBean: B | null | undefined, projection: B | null | undefined, parent: unknown) {
        const fields = partialOf(this.#spec.fields, this.#lists, this.#spec.id, newBean, oldBean, projection)
        const rest = this.#restUpdate(newBean, oldBean, projection)
        if (fields === null && Object.keys(rest).length === 0) return null
        const doc = { ...rest, ...fields }
        const ifVersion = versionOf(oldBean)
        return {
            index: this.#spec.index,
            id: idOf(this.#spec.id, newBean, 'an update'),
            doc,
            ...this.#routing(parent, 'an update'),
            ...(ifVersion === undefined ? {} : { ifVersion })
        }
    }

    async update(newBean: B, oldBean?: B | null, projection?: B | null, options?: DocWriteOptions): Promise<boolean> {
        const request = this.#partial(newBean, oldBean, projection, options?.parent)
        if (request === null) return false
        const result = await this.#writer(options?.executor, 'update').update!({
            ...request,
            refresh: options?.refresh
        })
        if (result.result === 'not_found') return false
        recordVersion(newBean, result.version)
        return true
    }

    async deleteById(id: unknown, options?: DocDeleteOptions): Promise<boolean> {
        const ifVersion = versionOf(options?.expected)
        const result = await this.#writer(options?.executor, 'delete').delete!({
            index: this.#spec.index,
            id: idOf(this.#spec.id, { [this.#spec.id.name]: id }, 'a delete'),
            ...this.#routing(options?.parent, 'a delete'),
            ...(ifVersion === undefined ? {} : { ifVersion }),
            refresh: options?.refresh
        })
        return result.result === 'deleted'
    }

    deleteWhere(where: EsQuery | null | undefined, options?: DocDeleteWhereOptions): Promise<number> {
        return this.#writer(options?.executor, 'deleteByQuery').deleteByQuery!({
            index: this.#spec.index,
            query: this.#query(where),
            refresh: options?.refresh
        })
    }

    async bulk(operations: readonly DocBulkOperation<B>[], options?: DocBulkOptions): Promise<EsBulkItem[]> {
        if (operations.length > RowCap.MAX_BATCH) {
            throw new InvalidRequestException(
                `a bulk takes up to ${RowCap.MAX_BATCH} operations, not ${operations.length}: send it in parts`
            )
        }
        // each operation as its method builds it; an update with nothing to write is answered without a request
        const sent: { readonly position: number; readonly op: EsBulkOperation; readonly bean?: B }[] = []
        const items: (EsBulkItem | undefined)[] = []
        operations.forEach((operation, position) => {
            if ('insert' in operation || 'save' in operation) {
                const bean = 'insert' in operation ? operation.insert : operation.save
                const r = this.#whole(bean, 'insert' in operation ? 'create' : 'index', operation)
                sent.push({
                    position,
                    bean,
                    op: { action: r.opType, index: r.index, id: r.id, document: r.document, routing: r.routing }
                })
            } else if ('update' in operation) {
                const r = this.#partial(operation.update, operation.old, operation.projection, operation.parent)
                if (r === null) {
                    items[position] = { id: idOf(this.#spec.id, operation.update, 'an update'), result: 'noop' }
                    return
                }
                sent.push({
                    position,
                    bean: operation.update,
                    op: {
                        action: 'update',
                        index: r.index,
                        id: r.id,
                        document: r.doc,
                        routing: r.routing,
                        ifVersion: r.ifVersion
                    }
                })
            } else {
                const ifVersion = versionOf(operation.expected)
                sent.push({
                    position,
                    op: {
                        action: 'delete',
                        index: this.#spec.index,
                        id: idOf(this.#spec.id, { [this.#spec.id.name]: operation.delete }, 'a delete'),
                        ...this.#routing(operation.parent, 'a delete'),
                        ...(ifVersion === undefined ? {} : { ifVersion })
                    }
                })
            }
        })
        if (sent.length > 0) {
            const executor = this.#writer(options?.executor, 'bulk')
            const answered = await executor.bulk!(
                sent.map((s) => s.op),
                options?.refresh
            )
            sent.forEach((s, i) => {
                const item = answered[i]!
                if (item.error === undefined) recordVersion(s.bean, item.version)
                items[s.position] = item
            })
        }
        const result = items as EsBulkItem[]
        if (result.some((item) => item.error !== undefined)) throw new BulkWriteException(result)
        return result
    }

    async createIndex(options?: DocIndexOptions): Promise<boolean> {
        const definition = this.toIndexMapping()
        return this.#writer(options?.executor, 'createIndex').createIndex!({
            index: this.#spec.index,
            settings: mergeDeep(definition.settings, options?.settings),
            mappings: mergeDeep(definition.mappings, options?.mappings)
        })
    }

    async verifyIndexMapping(options?: DocQueryOptions): Promise<string[]> {
        const live = await this.#writer(options?.executor, 'getMapping').getMapping!(this.#spec.index)
        if (live === null) return [`the index ${this.#spec.index} does not exist`]
        const mappings = this.toIndexMapping().mappings
        const declared = mappings['properties'] as { [key: string]: unknown }
        const out = mappingDifferences(declared, live['properties'] as { [key: string]: unknown } | undefined)
        return partitionDifferences(partitionsOfMeta(mappings['_meta']), partitionsOfMeta(live['_meta']), out)
    }

    versionOf(bean: B): EsVersion | undefined {
        return versionOf(bean)
    }

    // :: Index mapping

    toIndexMapping(): IndexDefinition {
        const parent = this.#spec.relations.find((r): r is ParentRelation => r.type === 'parent')
        if (this.#spec.join !== undefined && parent !== undefined) {
            // the index of a join is the parent's: it declares the children's fields and the relations of the join
            return resolveTarget(parent.target).QUERY.toIndexMapping()
        }
        const properties: Properties = {}
        const d = this.#spec.discriminator
        if (d !== undefined && this.#spec.join === undefined) {
            at(properties, d.path)[leaf(d.path)] = { type: 'keyword' }
        }
        const partitions: PartitionCounts = {}
        addFields(properties, this.#spec.fields, partitions)
        for (const [key, mapping] of Object.entries(this.#spec.rest?.properties ?? {})) {
            if (key in properties || this.#spec.rest!.taken.has(key)) {
                throw new Error(`DocQuery ${this.#spec.index}: the key ${key} of the rest is declared by the mapping`)
            }
            properties[key] = mapping
        }
        const children: string[] = []
        for (const relation of this.#spec.relations) {
            if (relation.type === 'nested') {
                const inner: Properties = {}
                addFields(
                    inner,
                    resolveTarget(relation.target).QUERY.decls.map((decl) => makeField(decl)),
                    partitions,
                    `${relation.path}.`
                )
                at(properties, relation.path)[leaf(relation.path)] = { type: 'nested', properties: inner }
            } else if (relation.type === 'children') {
                const child = resolveTarget(relation.target).QUERY as BuiltDocQuery<unknown>
                children.push(joinKindOf(child, relation.name))
                const own: Properties = {}
                addFields(own, child.#spec.fields, partitions)
                merge(properties, own, this.#spec.index)
            }
        }
        const join = this.#spec.join
        if (join !== undefined) {
            if (children.length === 0) {
                throw new Error(
                    `DocQuery ${this.#spec.index}: the kind ${join.kind} of the join has no children (addChildList) and no parent (addParent)`
                )
            }
            at(properties, join.field)[leaf(join.field)] = { type: 'join', relations: { [join.kind]: children } }
        }
        const meta = Object.keys(partitions).length === 0 ? {} : { _meta: { wdc: { partitions } } }
        return { settings: { analysis: ANALYSIS }, mappings: { ...meta, properties } }
    }
}

interface Bucket {
    readonly key: unknown
    readonly key_as_string?: string
}

/** The value of a bucket of a terms aggregation, as a criterion takes it back. */
function bucketValue(field: DocField, bucket: Bucket): unknown {
    switch (field.kind) {
        case 'bit':
            return bucket.key_as_string === undefined ? bucket.key === 1 : bucket.key_as_string === 'true'
        case 'date':
        case 'odt':
            return bucket.key_as_string ?? bucket.key
        default:
            return bucket.key
    }
}

/** The clauses of a query that is only filters, a bool of filters inside one opened; any other query as it is. */
function filtersOf(query: EsQuery): EsQuery[] {
    const bool = (query as { bool?: { filter?: EsQuery | readonly EsQuery[] } }).bool
    if (bool === undefined || bool.filter === undefined || Object.keys(bool).length !== 1) return [query]
    const filter = Array.isArray(bool.filter) ? (bool.filter as readonly EsQuery[]) : [bool.filter as EsQuery]
    return filter.flatMap(filtersOf)
}

/** What `distinctValues` reads for one field. */
type DistinctPlan = {
    readonly name: string
    readonly what: string
    readonly field: DocField
    /** The path of the nested list the field is in. */
    readonly path: string | undefined
    readonly labels: readonly DocField[]
    readonly separator: string
    readonly labelFrom: DocLabelFrom
    readonly checked: { limit: number; text: string | undefined; blank: boolean }
    /** A text written `''` counts as the blank (`absentOrEmpty`). */
    readonly blankEmpty: boolean
    readonly searched?: (candidate: DocDistinctValue) => string
}

type DistinctRead = { readonly plan: DistinctPlan; readonly prefix: string; readonly blank: boolean }

/**
 * The aggregations of the fields of one search, each named with its prefix: the values by key, and the blank.
 *
 * - A field of the document: a `terms`, and a `missing` for the blank.
 * - Labelled from a document: the `terms` of the values, with a `top_hits` of one under each, among the documents
 *   that have a label, whose `_source` has it.
 * - Labelled by a field: a `terms` of the labels with the values of each, and the values without a label apart; by
 *   several, a `multi_terms` of them, each part missing as `''`.
 * - A field of a nested list: its `terms` inside a `nested` (one for the fields of the same list), counting documents
 *   (`reverse_nested`), not elements; the blank is the documents with no element that holds a value.
 */
function distinctAggs(reads: readonly DistinctRead[]): { [name: string]: object } {
    const aggs: { [name: string]: object } = {}
    const lists = new Map<string, { [name: string]: object }>()
    for (const { plan, prefix: p, blank } of reads) {
        const exact = plan.field.exact
        const size = DistinctValuesRule.candidates(plan.checked.limit)
        const values = { terms: { field: exact, size, order: { _key: 'asc' } } }
        if (plan.path !== undefined) {
            let inner = lists.get(plan.path)
            if (inner === undefined) {
                inner = {}
                lists.set(plan.path, inner)
                aggs[reads.length === 1 ? 'nested' : `n${lists.size - 1}_nested`] = {
                    nested: { path: plan.path },
                    aggs: inner
                }
            }
            inner[`${p}values`] = { ...values, aggs: { docs: { reverse_nested: {} } } }
            if (blank) {
                const holds: EsQuery = plan.blankEmpty
                    ? { bool: { filter: [{ exists: { field: exact } }], must_not: [{ term: { [exact]: '' } }] } }
                    : { exists: { field: exact } }
                aggs[`${p}blank`] = { filter: { bool: { must_not: [{ nested: { path: plan.path, query: holds } }] } } }
            }
            continue
        }
        const [label, ...others] = plan.labels
        if (label === undefined) {
            aggs[`${p}values`] = values
        } else if (plan.labelFrom === 'document') {
            // each value once, with the label of one document that holds it; the value's own path comes too, to find
            // the element of a list of objects that holds it
            const includes = [...new Set([plan.field.path, ...plan.labels.map((l) => l.path)])]
            const exists = plan.labels.map((l): EsQuery => ({ exists: { field: l.exact } }))
            aggs[`${p}values`] = {
                ...values,
                aggs: {
                    // a document that has a label, if one does
                    labelled: {
                        filter:
                            exists.length === 1 ? exists[0]! : { bool: { should: exists, minimum_should_match: 1 } },
                        aggs: { doc: { top_hits: { size: 1, _source: { includes } } } }
                    }
                }
            }
        } else if (others.length === 0) {
            // by the label, each with its values; the values without a label apart
            aggs[`${p}labels`] = {
                terms: { field: label.exact, size, order: { _key: 'asc' } },
                aggs: { values: { terms: { field: exact, size: LABEL_VALUES } } }
            }
            aggs[`${p}unlabelled`] = { missing: { field: label.exact }, aggs: { values } }
        } else {
            aggs[`${p}labels`] = {
                multi_terms: {
                    terms: plan.labels.map((l) => ({ field: l.exact, missing: '' })),
                    size,
                    order: { _key: 'asc' }
                },
                aggs: { values: { terms: { field: exact, size: LABEL_VALUES } } }
            }
            aggs[`${p}unlabelled`] = {
                filter: { bool: { must_not: plan.labels.map((l) => ({ exists: { field: l.exact } })) } },
                aggs: { values }
            }
        }
        if (blank) aggs[`${p}blank`] = { missing: { field: exact } }
    }
    return aggs
}

type DistinctBucket = Bucket & {
    doc_count: number
    docs?: { doc_count?: number }
    values?: DistinctTerms
    labelled?: { doc?: { hits?: { hits?: readonly { _source?: unknown }[] } } }
}
type DistinctTerms = { buckets?: readonly DistinctBucket[]; sum_other_doc_count?: number }

/** The candidates of one field from the aggregations of `distinctAggs`. */
function readDistinct(
    plan: DistinctPlan,
    p: string,
    blank: boolean,
    aggregations: { readonly [name: string]: unknown } | undefined
): { values: DocDistinctValue[]; more: boolean } {
    const aggs = aggregations ?? {}
    const labelled = plan.labels.length > 0
    const values: DocDistinctValue[] = []
    let more = false
    let blankCount = blank ? ((aggs[`${p}blank`] as { doc_count?: number } | undefined)?.doc_count ?? 0) : 0
    // a label of several fields: its parts, a missing one null
    const none = plan.labels.length > 1 ? { labelParts: plan.labels.map(() => null) } : {}
    const take = (
        terms: DistinctTerms | undefined,
        label?: string | null,
        nested = false,
        parts: { labelParts?: readonly (string | null)[] } = none
    ) => {
        more ||= (terms?.sum_other_doc_count ?? 0) > 0
        for (const b of terms?.buckets ?? []) {
            const value = distinctValueOf(plan.field, b)
            if (plan.blankEmpty && value === '') {
                // in a nested list, the blank is read whole by its filter
                if (!nested) blankCount += b.doc_count
            } else {
                const count = nested ? (b.docs?.doc_count ?? 0) : b.doc_count
                values.push({ value, count, ...(label === undefined ? {} : { label }), ...parts })
            }
        }
    }
    if (plan.path !== undefined) {
        const lists = Object.entries(aggs).filter(([name]) => name === 'nested' || name.endsWith('_nested'))
        const inner = lists
            .map(([, agg]) => (agg as { [name: string]: unknown })[`${p}values`])
            .find((a) => a !== undefined)
        take(inner as DistinctTerms | undefined, undefined, true)
    } else if (!labelled) {
        take(aggs[`${p}values`] as DistinctTerms | undefined)
    } else if (plan.labelFrom === 'document') {
        const terms = aggs[`${p}values`] as DistinctTerms | undefined
        more ||= (terms?.sum_other_doc_count ?? 0) > 0
        for (const b of terms?.buckets ?? []) {
            const value = distinctValueOf(plan.field, b)
            if (plan.blankEmpty && value === '') {
                blankCount += b.doc_count
                continue
            }
            const source = b.labelled?.doc?.hits?.hits?.[0]?._source
            const parts = plan.labels.map((l) => labelInSource(source, plan.field.path, l.path, [value, b.key]))
            const present = parts.filter((part) => part !== null)
            values.push({
                value,
                count: b.doc_count,
                label: present.length === 0 ? null : present.join(plan.separator),
                ...(plan.labels.length > 1 ? { labelParts: parts } : {})
            })
        }
    } else {
        const labels = aggs[`${p}labels`] as DistinctTerms | undefined
        more ||= (labels?.sum_other_doc_count ?? 0) > 0
        for (const b of labels?.buckets ?? []) {
            if (plan.labels.length === 1) {
                take(b.values, String(distinctValueOf(plan.labels[0]!, b)))
                continue
            }
            const parts = (Array.isArray(b.key) ? (b.key as unknown[]) : [b.key]).map((k) =>
                typeof k === 'string' || typeof k === 'number' ? String(k) : ''
            )
            const present = parts.filter((part) => part !== '')
            // no part: the documents without a label, read apart
            if (present.length === 0) continue
            take(b.values, present.join(plan.separator), false, {
                labelParts: parts.map((part) => (part === '' ? null : part))
            })
        }
        take((aggs[`${p}unlabelled`] as { values?: DistinctTerms } | undefined)?.values, null)
    }
    if (blank && blankCount > 0) {
        values.unshift({ value: null, count: blankCount, ...(labelled ? { label: null } : {}), ...none })
    }
    return { values, more }
}

/**
 * The text at `labelPath` of a document's `_source`. Where the path goes through a list of objects that also holds the
 * value (`items.code` and `items.name`), from the element whose value is one of `keys`, never another's; elsewhere in a
 * list, the first that has one.
 */
function labelInSource(source: unknown, valuePath: string, labelPath: string, keys: readonly unknown[]): string | null {
    const wanted = new Set(keys.map((k) => String(k)))
    const holds = (node: unknown, segments: readonly string[]): boolean => {
        if (Array.isArray(node)) return node.some((n) => holds(n, segments))
        if (segments.length === 0) {
            return (
                (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') &&
                wanted.has(String(node))
            )
        }
        return (
            typeof node === 'object' &&
            node !== null &&
            holds((node as Record<string, unknown>)[segments[0]!], segments.slice(1))
        )
    }
    // `value` is the rest of the value's path while it goes along the label's; undefined once they part
    const read = (node: unknown, label: readonly string[], value: readonly string[] | undefined): string | null => {
        if (Array.isArray(node)) {
            const elements = value === undefined || value.length === 0 ? node : node.filter((n) => holds(n, value))
            for (const n of elements) {
                const found = read(n, label, value)
                if (found !== null) return found
            }
            return null
        }
        if (label.length === 0) {
            return typeof node === 'string' || typeof node === 'number' ? String(node) : null
        }
        if (typeof node !== 'object' || node === null) return null
        const next = value !== undefined && value[0] === label[0] ? value.slice(1) : undefined
        return read((node as Record<string, unknown>)[label[0]!], label.slice(1), next)
    }
    const found = read(source, labelPath.split('.'), valuePath.split('.'))
    return found === '' ? null : found
}

/** The candidates of two reads over documents apart: a value in both, its counts summed. */
function mergeDistinct(first: readonly DocDistinctValue[], rest: readonly DocDistinctValue[]): DocDistinctValue[] {
    const merged = new Map<string, DocDistinctValue>()
    for (const v of [...first, ...rest]) {
        const key = JSON.stringify([v.value, v.label, v.labelParts])
        const seen = merged.get(key)
        merged.set(key, seen === undefined ? v : { ...seen, count: seen.count + v.count })
    }
    return [...merged.values()]
}

/** A bucket's key as a distinct value: a decimal with its scale, a date in its format, a boolean as one. */
function distinctValueOf(field: DocField, bucket: Bucket): string | number | boolean {
    switch (field.kind) {
        case 'bit':
            return bucket.key_as_string === undefined ? bucket.key === 1 : bucket.key_as_string === 'true'
        case 'date':
            return bucket.key_as_string ?? String(bucket.key)
        case 'dec':
            return typeof bucket.key === 'number' ? bucket.key.toFixed(field.scale ?? 2) : String(bucket.key)
        case 'i32':
        case 'i64':
        case 'f64':
            return Number(bucket.key)
        default:
            return String(bucket.key)
    }
}

/** The key that matches a reference to its document: the id's value as text (a number and its text meet). */
function keyOf(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value)
}

function inValuesOf(field: DocField, values: readonly unknown[]): EsQuery {
    return values.length === 1 ? { term: { [field.exact]: values[0] } } : { terms: { [field.exact]: values } }
}

/** The fields of a mapping as the criteria of a relation see them. */
function scopeOf<C>(query: DocQuery<C>): DocScope<C> {
    return { field: (name) => query.field(name) }
}

function joinKindOf(query: DocQuery<unknown>, relation: string): string {
    const kind = query.joinKind
    if (kind === undefined) {
        throw new Error(
            `DocQuery: the relation ${relation} needs the other side's join kind (setJoin on ${query.index})`
        )
    }
    return kind
}

function conditionsOf<C, Q>(
    target: RelationTarget<C, Q>,
    criteria: unknown,
    scope: DocScope<C>,
    relation: string
): EsQuery | null {
    if (criteria == null) return null
    if (target.conditions === undefined) {
        throw new InvalidRequestException(`the relation ${relation} takes no criteria (its target has no conditions)`)
    }
    return target.conditions(criteria, scope)
}

type Properties = { [key: string]: unknown }

/** The object of the properties at a dotted path, created as inner objects on the way. */
function at(properties: Properties, path: string): Properties {
    let props = properties
    for (const part of path.split('.').slice(0, -1)) {
        const inner = (props[part] ??= { properties: {} }) as { properties: Properties }
        props = inner.properties
    }
    return props
}

/** Sets a value at a dotted path, creating the inner objects. */
function setPath(doc: { [key: string]: unknown }, path: string, value: unknown): void {
    const parts = path.split('.')
    let at = doc
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as { [key: string]: unknown }
    at[parts[parts.length - 1]!] = value
}

function leaf(path: string): string {
    return path.split('.').at(-1)!
}

/** How many partitions each partition field of the index has (`_meta.wdc.partitions`), by its path. */
type PartitionCounts = { [path: string]: number }

function addFields(
    properties: Properties,
    fields: readonly DocField[],
    partitions: PartitionCounts,
    prefix = ''
): void {
    const sub = (field: DocField, path: string | undefined) =>
        path !== undefined && path !== field.path && path.startsWith(field.path + '.')
            ? path.slice(field.path.length + 1)
            : undefined
    for (const field of fields) {
        // the _id is the document's, not a field of its mapping
        if (field.path === ID_PATH) continue
        const own: Properties = { ...mappingType(field) }
        const subfields: Properties = {}
        const exact = sub(field, field.exact)
        if (exact !== undefined) {
            // an analyzed text, compared by its keyword subfield
            own['type'] = 'text'
            if (field.analyzer !== undefined) own['analyzer'] = field.analyzer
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
        const fold = sub(field, field.fold)
        if (fold !== undefined && fold !== sort && fold !== exact) {
            subfields[fold] = { type: 'keyword', normalizer: 'wdc_sort' }
        }
        if (Object.keys(subfields).length > 0) own['fields'] = subfields
        at(properties, field.path)[leaf(field.path)] = own
        if (field.partitions !== undefined) {
            at(properties, field.partitions.path)[leaf(field.partitions.path)] = { type: 'integer' }
            partitions[prefix + field.partitions.path] = field.partitions.count
        }
    }
}

/** Another kind's properties into these: a field two kinds of the same index declare must be declared alike. */
function merge(into: Properties, from: Properties, index: string, path = ''): void {
    for (const [name, value] of Object.entries(from)) {
        const existing = into[name]
        if (existing === undefined) {
            into[name] = value
            continue
        }
        const a = existing as { properties?: Properties }
        const b = value as { properties?: Properties }
        if (a.properties !== undefined && b.properties !== undefined) {
            merge(a.properties, b.properties, index, `${path}${name}.`)
        } else if (JSON.stringify(existing) !== JSON.stringify(value)) {
            throw new Error(`DocQuery ${index}: ${path}${name} is declared differently by two kinds of the join`)
        }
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
