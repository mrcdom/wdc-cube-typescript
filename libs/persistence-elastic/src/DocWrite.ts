/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The writes of a DocQuery: the document of a bean, the fields an update writes, the version a read bean carries,
// and the comparison of the declared index with the live one.

import { InvalidRequestException, Repository } from 'wdc-persistence-domain'

import { ID_PATH, writeValue, type DocField } from './DocField.js'
import { makeField, type FieldDecl } from './DocFieldsBuilder.js'
import type { EsBulkItem, EsExecutor, EsRefresh, EsVersion } from './EsExecutor.js'

/** The options of a write of one document. */
export interface DocWriteOptions {
    /** Runs the write on this executor instead of the mapping's `setExecutor` supplier. */
    readonly executor?: EsExecutor
    /** When the write is visible to the searches: at the next refresh (1 s by default), or `wait_for` the refresh. */
    readonly refresh?: EsRefresh
    /** The parent's id, for a document of a child kind of a join: its join field, and the shard it lives in. */
    readonly parent?: unknown
}

/** The options of {@link DocQuery.deleteById}. */
export interface DocDeleteOptions extends DocWriteOptions {
    /** The bean as it was read: with its version (`setVersioned`), a change since then refuses the delete. */
    readonly expected?: object | null
}

/** The options of {@link DocQuery.deleteWhere}: `delete_by_query` refreshes or not, it does not wait for one. */
export interface DocDeleteWhereOptions {
    readonly executor?: EsExecutor
    readonly refresh?: boolean
}

/** One operation of {@link DocQuery.bulk}: as the method of the same name, with its options. */
export type DocBulkOperation<B> =
    | { readonly insert: B; readonly parent?: unknown }
    | { readonly save: B; readonly parent?: unknown }
    | { readonly update: B; readonly old?: B | null; readonly projection?: B | null; readonly parent?: unknown }
    | { readonly delete: unknown; readonly expected?: B | null; readonly parent?: unknown }

/** The options of {@link DocQuery.bulk}. */
export interface DocBulkOptions {
    readonly executor?: EsExecutor
    readonly refresh?: EsRefresh
}

/** The options of {@link DocQuery.createIndex}: settings and mappings of the application, over the declared ones. */
export interface DocIndexOptions {
    readonly executor?: EsExecutor
    /** Merged into the declared settings: the application's analyzers, `number_of_shards`, `mapping.total_fields`… */
    readonly settings?: { readonly [key: string]: unknown }
    /** Merged into the declared mappings: `dynamic`, fields the mapping does not read… */
    readonly mappings?: { readonly [key: string]: unknown }
}

/**
 * Some operations of a `bulk` failed: `items` has the result of each one in its order — what it did, or its error
 * (the domain's exception). The ones that did not fail were written: a bulk is not a transaction.
 */
export class BulkWriteException extends Error {
    readonly items: readonly EsBulkItem[]
    readonly failed: number

    constructor(items: readonly EsBulkItem[]) {
        const failures = items.filter((i) => i.error !== undefined)
        const first = failures[0]
        const reason = first?.error instanceof Error ? first.error.message : String(first?.error)
        super(`${failures.length} of ${items.length} writes failed; the first, ${first?.id}: ${reason}`, {
            cause: first?.error
        })
        this.name = 'BulkWriteException'
        this.items = items
        this.failed = failures.length
    }
}

// :: Versions

const VERSIONS = new WeakMap<object, EsVersion>()

/** The version of a bean read from a versioned mapping, or written by one. */
export function versionOf(bean: unknown): EsVersion | undefined {
    return typeof bean === 'object' && bean !== null ? VERSIONS.get(bean) : undefined
}

export function recordVersion(bean: unknown, version: EsVersion | undefined): void {
    if (version !== undefined && typeof bean === 'object' && bean !== null) VERSIONS.set(bean, version)
}

// :: Documents

type Bean = { [key: string]: unknown }
type Doc = { [key: string]: unknown }

/** A nested list a document holds: where it is, and its element's fields (paths relative to the element). */
export interface NestedList {
    readonly name: string
    readonly path: string
    readonly decls: readonly FieldDecl[]
}

/** Sets a value at a dotted path of a document, creating the inner objects on the way. */
function setAt(doc: Doc, path: string, value: unknown): void {
    const parts = path.split('.')
    let at = doc
    for (const part of parts.slice(0, -1)) {
        const inner = at[part]
        at = (typeof inner === 'object' && inner !== null && !Array.isArray(inner) ? inner : (at[part] = {})) as Doc
    }
    at[parts[parts.length - 1]!] = value
}

/** The document's `_id` of a bean: its id's value as text. */
export function idOf(id: DocField, bean: unknown, what: string): string {
    const value = (bean as Bean | null | undefined)?.[id.name]
    if (value === null || value === undefined) throw new InvalidRequestException(`${what} without the id`)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return String(value)
    throw new InvalidRequestException(`${what}: the id must be a text or a number`)
}

function elements(list: NestedList, value: unknown): Doc[] | null {
    if (value === null || value === undefined) return null
    if (!Array.isArray(value)) {
        throw new InvalidRequestException(`the list ${list.name} takes an array`)
    }
    const fields = list.decls.map((d) => makeField(d))
    return value.map((item) => {
        const doc: Doc = {}
        for (const field of fields) {
            const v = (item as Bean | null)?.[field.name]
            if (v !== undefined) write(doc, field, v)
        }
        return doc
    })
}

/** A field's value into the document, and its partition beside it when the field has partitions. */
function write(doc: Doc, field: DocField, value: unknown): void {
    const written = writeValue(field, value)
    setAt(doc, field.path, written)
    if (field.partitions !== undefined) {
        const p = written === null ? null : field.partitions.of(value)
        if (p !== null && (!Number.isInteger(p) || p < 0 || p >= field.partitions.count)) {
            throw new InvalidRequestException(
                `the partition of ${field.name} is from 0 to ${field.partitions.count - 1}, not ${String(p)}`
            )
        }
        setAt(doc, field.partitions.path, p)
    }
}

/** The fields of a bean a mapping writes: its own fields, but the one that is the `_id`. */
function written(fields: readonly DocField[]): DocField[] {
    return fields.filter((f) => f.path !== ID_PATH)
}

/** The whole document of a bean: every field and nested list with a value; the relations to others are not in it. */
export function documentOf(fields: readonly DocField[], lists: readonly NestedList[], bean: unknown): Doc {
    const b = bean as Bean
    const doc: Doc = {}
    for (const field of written(fields)) {
        const value = b[field.name]
        if (value !== undefined) write(doc, field, value)
    }
    for (const list of lists) {
        const value = b[list.name]
        if (value !== undefined) setAt(doc, list.path, elements(list, value))
    }
    return doc
}

/**
 * The fields an update writes, as `Repository.update` reads its arguments: those the projection marks, or with no
 * projection every field when `oldBean` is given and those with a value when it is not — and, of these, those that
 * differ from `oldBean`. A `null` clears the field. The id is the key, never written. `null` when there is nothing.
 */
export function partialOf(
    fields: readonly DocField[],
    lists: readonly NestedList[],
    id: DocField,
    newBean: unknown,
    oldBean: unknown,
    projection: unknown
): Doc | null {
    const n = newBean as Bean
    const marks = (name: string) =>
        projection != null ? (projection as Bean)[name] : oldBean != null ? true : (n[name] ?? null)
    const changed = (name: string) =>
        Repository.changed(n, oldBean as Bean | null, { [name]: marks(name) } as Bean, (b) => b[name])
    const doc: Doc = {}
    let any = false
    for (const field of written(fields)) {
        if (field === id || !changed(field.name)) continue
        write(doc, field, n[field.name])
        any = true
    }
    for (const list of lists) {
        if (!changed(list.name)) continue
        setAt(doc, list.path, elements(list, n[list.name]))
        any = true
    }
    return any ? doc : null
}

// :: Index definitions

type Obj = { [key: string]: unknown }

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `extra` merged into `base`, object by object; a value of `extra` wins. */
export function mergeDeep(base: Obj, extra: Obj | undefined): Obj {
    if (extra === undefined) return base
    const out: Obj = { ...base }
    for (const [key, value] of Object.entries(extra)) {
        const current = out[key]
        out[key] = isObj(current) && isObj(value) ? mergeDeep(current, value) : value
    }
    return out
}

/** The parameters of a field compared with the index, when the declaration sets them. */
const COMPARED = ['analyzer', 'search_analyzer', 'normalizer', 'format', 'scaling_factor'] as const

/** The relations of a join, compared: a parent with one child is answered as a text, not a list. */
function relationsOf(relations: unknown): string {
    const entries = Object.entries(isObj(relations) ? relations : {}).map(
        ([parent, children]) =>
            [parent, (Array.isArray(children) ? children : [children]).map(String).sort(byText)] as const
    )
    return JSON.stringify(entries.sort(([a], [b]) => byText(a, b)))
}

function byText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

/**
 * How the live properties differ from the declared ones, one line a difference: a declared field missing, of another
 * type, or with another analyzer, normalizer, format or scale. What the index has and the mapping does not read is
 * no difference.
 */
/** The partition counts an index mapping records (`_meta.wdc.partitions`), by the path of each partition field. */
export function partitionsOfMeta(meta: unknown): { [path: string]: unknown } {
    const wdc = isObj(meta) ? meta['wdc'] : undefined
    const partitions = isObj(wdc) ? wdc['partitions'] : undefined
    return isObj(partitions) ? partitions : {}
}

/**
 * The partition fields whose count the live index does not record as declared, a line each: an index loaded with
 * another count would make a distinct count wrong, with no error. The function of the partition (`of`) cannot be
 * seen in the index: only its count is checked.
 */
export function partitionDifferences(
    declared: { [path: string]: unknown },
    live: { [path: string]: unknown },
    out: string[] = []
): string[] {
    for (const [path, count] of Object.entries(declared)) {
        const recorded = live[path]
        if (recorded === undefined) {
            out.push(
                `${path}: the index does not record its partitions (_meta.wdc.partitions), ${String(count)} declared`
            )
        } else if (recorded !== count) {
            out.push(`${path}: ${JSON.stringify(recorded)} partitions in the index, ${String(count)} declared`)
        }
    }
    return out
}

export function mappingDifferences(declared: Obj, live: Obj | undefined, path = '', out: string[] = []): string[] {
    for (const [name, value] of Object.entries(declared)) {
        const d = value as Obj
        const l = live?.[name] as Obj | undefined
        const at = path + name
        if (l === undefined) {
            out.push(`${at}: not in the index`)
            continue
        }
        const dType = (d['type'] as string | undefined) ?? 'object'
        const lType = (l['type'] as string | undefined) ?? 'object'
        if (dType !== lType) {
            out.push(`${at}: ${lType} in the index, ${dType} declared`)
            continue
        }
        for (const key of COMPARED) {
            if (d[key] !== undefined && l[key] !== d[key]) {
                out.push(
                    `${at}: ${key} ${JSON.stringify(l[key] ?? null)} in the index, ${JSON.stringify(d[key])} declared`
                )
            }
        }
        if (dType === 'join' && relationsOf(l['relations']) !== relationsOf(d['relations'])) {
            out.push(`${at}: the relations of the join differ`)
        }
        if (isObj(d['properties']))
            mappingDifferences(d['properties'], l['properties'] as Obj | undefined, `${at}.`, out)
        if (isObj(d['fields'])) mappingDifferences(d['fields'], l['fields'] as Obj | undefined, `${at}.`, out)
    }
    return out
}
