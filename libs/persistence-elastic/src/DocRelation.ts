/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { nestedSort, type DocField, type DocSort, type NestedSortOptions } from './DocField.js'
import { DocFieldsBuilder, makeField, type FieldDecl } from './DocFieldsBuilder.js'
import type { EsQuery } from './EsExecutor.js'

/** The element type of a collection field (`Room[]` → `Room`), or the type of a to-one field. */
export type ElementOf<T> = NonNullable<T> extends readonly (infer E)[] ? E : NonNullable<T>

/**
 * The fields of a related document as a criterion sees them: inside a nested list, every path is the full one
 * (`rooms.code`), which the clause of a `nested` query needs — a clause cannot name the element's field by its own
 * path and miss.
 */
export interface DocScope<C> {
    field(name: keyof C & string): DocField
}

/**
 * The other side of a relation, and how a projection's criteria reach it: `conditions` translates the criteria a
 * `ProjectionList` (or `PV.filtered`) carries, `order` reads their ordering. Without them, the relation takes no
 * criteria and comes in its own order. A plain mapping stands for a target with neither.
 */
export interface RelationTarget<C, Q> {
    readonly QUERY: Q
    conditions?(criteria: unknown, scope: DocScope<C>): EsQuery | null
    order?(criteria: unknown, scope: DocScope<C>): readonly DocSort[]
}

/** A target, given as itself, as its mapping, or by a function — for two mappings that name each other. */
export type Target<C, Q> = Q | RelationTarget<C, Q> | (() => Q | RelationTarget<C, Q>)

/** The target of a declaration, resolved. */
export function resolveTarget<C, Q extends object>(target: Target<C, Q>): RelationTarget<C, Q> {
    const given = typeof target === 'function' ? (target as () => Q | RelationTarget<C, Q>)() : target
    return 'QUERY' in given ? (given as RelationTarget<C, Q>) : ({ QUERY: given } as RelationTarget<C, Q>)
}

/** The element of a nested list: its fields, with paths relative to the element. */
export interface DocElement<C> {
    /** The projection of every field. */
    newProjectionBean(): C
    /** @internal */
    readonly beanFactory: () => C
    /** @internal */
    readonly decls: readonly FieldDecl[]
}

/**
 * Declares the element of a nested list — the objects of a `nested` field, read as beans. The paths are those of the
 * element (`code`, not `rooms.code`); the document that holds the list places them:
 *
 * ```ts
 * // prettier-ignore
 * static readonly ROOM = new DocElementBuilder<Room>()
 *     .setBeanFactory(() => ({}))
 *     .addStr('code')
 *     .addI32('seats')
 *     .build()
 * ```
 */
export class DocElementBuilder<C> extends DocFieldsBuilder<C> {
    build(): DocElement<C> {
        const beanFactory = this.beanFactory
        if (beanFactory === undefined) throw new Error('DocElementBuilder: setBeanFactory is required')
        const decls = [...this.decls]
        return {
            beanFactory,
            decls,
            newProjectionBean() {
                const bean = beanFactory() as { [key: string]: unknown }
                for (const d of decls) bean[d.name] = true
                return bean as C
            }
        }
    }
}

/** The fields of an element under the path of its list. */
export function elementScope<C>(element: DocElement<C>, path: string): DocScope<C> & { readonly fields: DocField[] } {
    const fields = element.decls.map((d) => makeField(d, path))
    const byName = new Map(fields.map((f) => [f.name, f]))
    return {
        fields,
        field(name) {
            const field = byName.get(name)
            if (field === undefined) throw new Error(`DocScope: ${name} is not a field of the elements of ${path}`)
            return field
        }
    }
}

/** The criteria over a nested list of the document, and the order by a field of its elements. */
export interface NestedScope<C> extends DocScope<C> {
    /** The documents with an element that matches the clause; `null` when the clause is (no condition). */
    where(clause: EsQuery | null | undefined): EsQuery | null
    /** The documents with at least one element. */
    any(): EsQuery
    /**
     * The documents in the order of a field of their elements, ascending: of the elements that match `where` (all,
     * without it), the least value by default (`mode`). A document with none is a missing value — last, as SQL puts a
     * `NULL` ascending, unless `nullsFirst()` — or, with `missing`, that value.
     *
     * ```ts
     * // the stock of a unit, its levels summed; a product with no level there as 0
     * PRODUCTS.nested('levels').asc('quantity', { where: { term: { 'levels.unitId': 3 } }, mode: 'sum', missing: 0 })
     * ```
     */
    asc(name: keyof C & string, options?: NestedSortOptions): DocSort
    /** As {@link asc}, descending: the greatest value by default, a document with none first unless `nullsLast()`. */
    desc(name: keyof C & string, options?: NestedSortOptions): DocSort
}

/** The criteria over the children of the document (parent-child join). */
export interface ChildScope<C> extends DocScope<C> {
    /**
     * The documents with a child that matches the clause (`has_child`) — with `min`, at least that many; `null` when
     * the clause is `null` and no count is asked.
     */
    where(clause: EsQuery | null | undefined, count?: { readonly min?: number; readonly max?: number }): EsQuery | null
    /** The documents with at least one child. */
    any(): EsQuery
}

/** The criteria over the parent of the document (parent-child join). */
export interface ParentScope<C> extends DocScope<C> {
    /** The documents whose parent matches the clause (`has_parent`); `null` when the clause is. */
    where(clause: EsQuery | null | undefined): EsQuery | null
}

const MATCH_ALL: EsQuery = { match_all: {} }

export function nestedScope<C>(scope: DocScope<C>, path: string): NestedScope<C> {
    return {
        field: (name) => scope.field(name),
        where: (clause) => (clause == null ? null : { nested: { path, query: clause } }),
        any: () => ({ nested: { path, query: MATCH_ALL } }),
        asc: (name, options) => nestedSort(scope.field(name), path, 'asc', options),
        desc: (name, options) => nestedSort(scope.field(name), path, 'desc', options)
    }
}

/**
 * The query on the other side of a join: its kind's term, and the clause. The term keeps the nested objects of a
 * parent out — a `match_all`, or a clause like "no city", would match them too in the `inner_hits`.
 */
function ofKind(kind: EsQuery, clause: EsQuery | null | undefined): EsQuery {
    return clause == null ? kind : { bool: { filter: [kind, clause] } }
}

export function childScope<C>(scope: DocScope<C>, type: string, kind: EsQuery): ChildScope<C> {
    return {
        field: (name) => scope.field(name),
        where(clause, count) {
            if (clause == null && count?.min === undefined && count?.max === undefined) return null
            return {
                has_child: {
                    type,
                    query: ofKind(kind, clause),
                    ...(count?.min === undefined ? {} : { min_children: count.min }),
                    ...(count?.max === undefined ? {} : { max_children: count.max })
                }
            }
        },
        any: () => ({ has_child: { type, query: kind } })
    }
}

export function parentScope<C>(scope: DocScope<C>, parentType: string, kind: EsQuery): ParentScope<C> {
    return {
        field: (name) => scope.field(name),
        where: (clause) =>
            clause == null ? null : { has_parent: { parent_type: parentType, query: ofKind(kind, clause) } }
    }
}
