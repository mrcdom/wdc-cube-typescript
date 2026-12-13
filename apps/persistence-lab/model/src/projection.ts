import {
    InvalidRequestException,
    ProjectionCollectionCodec,
    ProjectionList,
    ProjectionSet,
    ProjectionValues,
    criteriaOf,
    hasCriteria,
    hasSlice,
    type JsonObject,
    type JsonValue
} from 'wdc-persistence-domain'

import { PRODUCT_KINDS, SITUATIONS } from './beans.js'
import { StockMoveCriteria, ProductCriteria } from './criteria.js'

/**
 * Projections on the wire.
 *
 * A projection is a bean whose set properties are the fields to fetch, each holding a marker value of its kind
 * (`ProjectionValues`). It travels as that bean's JSON — the marker values written as any value of the kind would
 * be — and a collection travels as the envelope of `ProjectionCollectionCodec`: one item's shape, plus the criteria
 * and the slice the collection carries (`{ shape, where?, limit?, offset? }`).
 *
 * Reading it back needs to know each field's kind, to put the right marker in place: that is what a {@link Shape}
 * says. The SQL and memory mappings of the back end declare the same fields; this is the client's half of them.
 */

const PV = ProjectionValues.INSTANCE

type ScalarKind = 'i64' | 'i32' | 'f64' | 'dec' | 'str' | 'bit' | 'date' | 'odt' | 'ldt' | 'bin' | 'json'

type FieldShape =
    | ScalarKind
    | { readonly enm: readonly string[] }
    | { readonly values: 'i64' }
    | { readonly one: () => Shape }
    | {
          readonly many: () => Shape
          readonly set?: boolean
          readonly criteria?: { write(criteria: unknown): JsonValue; read(json: JsonValue): unknown }
      }

/** The fields of an entity a projection may name, and the kind of each. */
export type Shape = Readonly<Record<string, FieldShape>>

const MARKERS: Record<ScalarKind, () => unknown> = {
    i64: () => PV.i64,
    i32: () => PV.i32,
    f64: () => PV.f64,
    dec: () => PV.bDec,
    str: () => PV.str,
    bit: () => PV.bool,
    date: () => PV.localDate,
    odt: () => PV.offsetDateTime,
    ldt: () => PV.offsetDateTime,
    bin: () => PV.bin,
    json: () => ({})
}

export const TAG_SHAPE: Shape = { id: 'i64', name: 'str' }

export const NOTE_SHAPE: Shape = { pos: 'i32', text: 'str' }

export const CATEGORY_SHAPE: Shape = {
    id: 'i64',
    name: 'str',
    parent: { one: () => CATEGORY_SHAPE },
    products: {
        many: () => PRODUCT_SHAPE,
        criteria: {
            write: (criteria) => (criteria as ProductCriteria).toJson(),
            read: (json) => ProductCriteria.fromJson(json)
        }
    }
}

export const MOVE_SHAPE: Shape = {
    id: 'i64',
    quantity: 'i32',
    movedAt: 'ldt',
    note: 'str',
    product: { one: () => PRODUCT_SHAPE }
}

export const PRODUCT_SHAPE: Shape = {
    id: 'i64',
    sku: 'str',
    name: 'str',
    kind: { enm: PRODUCT_KINDS },
    price: 'dec',
    weightKg: 'f64',
    rating: 'i32',
    active: 'bit',
    releasedOn: 'date',
    validUntil: 'date',
    createdAt: 'odt',
    updatedAt: 'ldt',
    thumbnail: 'bin',
    attributes: 'json',
    situation: { enm: SITUATIONS },
    stock: 'i32',
    tagIds: { values: 'i64' },
    category: { one: () => CATEGORY_SHAPE },
    replacement: { one: () => PRODUCT_SHAPE },
    tags: { many: () => TAG_SHAPE, set: true },
    notes: { many: () => NOTE_SHAPE },
    moves: {
        many: () => MOVE_SHAPE,
        criteria: {
            write: (criteria) => (criteria as StockMoveCriteria).toJson(),
            read: (json) => StockMoveCriteria.fromJson(json)
        }
    }
}

/** The projection as it travels. */
export function writeProjection(bean: object, shape: Shape): JsonObject {
    const out: JsonObject = {}
    for (const [name, field] of Object.entries(shape)) {
        const value = (bean as Record<string, unknown>)[name]
        if (value === undefined || value === null) {
            continue
        }
        if (typeof field === 'string') {
            out[name] = writeScalar(field, value)
        } else if ('enm' in field) {
            out[name] = String(value as string)
        } else if ('values' in field) {
            out[name] = [1]
        } else if ('one' in field) {
            out[name] = writeProjection(value as object, field.one())
        } else {
            const items = value as Iterable<object>
            ProjectionCollectionCodec.write(
                out,
                name,
                items,
                (item) => writeProjection(item, field.many()),
                field.criteria ? (criteria) => field.criteria!.write(criteria) : null
            )
        }
    }
    return out
}

/** The projection rebuilt from the wire, with the marker of each field's kind. */
export function readProjection<B extends object>(json: JsonValue | undefined, shape: Shape): B {
    if (json == null || typeof json !== 'object' || Array.isArray(json)) {
        throw new InvalidRequestException('a projection must be an object')
    }
    const bean: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(json)) {
        const field = shape[name]
        if (field === undefined) {
            throw new InvalidRequestException(`'${name}' is not a field that can be projected`)
        }
        if (value === null) {
            continue
        }
        if (typeof field === 'string') {
            bean[name] = MARKERS[field]()
        } else if ('enm' in field) {
            bean[name] = field.enm[0]
        } else if ('values' in field) {
            bean[name] = [PV.i64]
        } else if ('one' in field) {
            bean[name] = readProjection(value, field.one())
        } else {
            const list = ProjectionCollectionCodec.read(
                value,
                (item) => readProjection(item, field.many()),
                (where) => (field.criteria ? field.criteria.read(where) : undefined)
            )
            if (field.set) {
                bean[name] = new ProjectionSet(list[0], list.criteria).withLimit(list.limit).withOffset(list.offset)
            } else {
                bean[name] = list
            }
        }
    }
    return bean as B
}

/** A projected collection: one item's shape, with the criteria and the slice it carries. */
export function projectionList<E>(shape: E, criteria?: unknown, limit?: number, offset?: number): ProjectionList<E> {
    return new ProjectionList(shape, criteria).withLimit(limit).withOffset(offset)
}

function writeScalar(kind: ScalarKind, value: unknown): JsonValue {
    switch (kind) {
        case 'odt':
        case 'ldt':
            return value instanceof Date ? value.toISOString() : String(value)
        case 'bin':
            return ''
        case 'json':
            return {}
        default:
            return value as JsonValue
    }
}

/** For the pages: what a projection asks, as dotted paths (`category.name`, `moves[limit 3]`). */
export function describeProjection(bean: object, prefix = ''): string[] {
    const paths: string[] = []
    for (const [name, value] of Object.entries(bean)) {
        if (value === undefined || value === null) continue
        const path = prefix + name
        if (value instanceof ProjectionList || value instanceof ProjectionSet) {
            const slice = hasSlice(value) && value.limit != null ? `[limit ${value.limit}]` : '[]'
            const filtered = hasCriteria(value) && value.criteria != null ? ' (filtered)' : ''
            paths.push(path + slice + filtered)
            const first = value instanceof ProjectionList ? value[0] : [...value][0]
            if (first) paths.push(...describeProjection(first as object, path + '[].'))
        } else if (
            typeof value === 'object' &&
            !(value instanceof Date) &&
            !(value instanceof Uint8Array) &&
            !Array.isArray(value)
        ) {
            const filtered = criteriaOf(value) != null ? ' (filtered)' : ''
            if (Object.keys(value).length === 0) {
                paths.push(path)
            } else {
                paths.push(path + filtered)
                paths.push(...describeProjection(value, path + '.'))
            }
        } else {
            paths.push(path)
        }
    }
    return paths
}
