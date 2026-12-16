/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from 'wdc-persistence-domain'

import {
    DocSort,
    partitionOf,
    readValue,
    type Blank,
    type DocField,
    type DocKind,
    type Partitions
} from './DocField.js'

/**
 * The partitions of a field's values, as declared: `path`, the field of the document that holds the partition, and
 * `count`, from 1 to 10 000; `of` is by default a stable hash of the value's text. See {@link Partitions}.
 */
export interface PartitionsOptions {
    readonly path: string
    readonly count: number
    readonly of?: (value: unknown) => number
}

/** The options of a text field. */
export interface StrOptions {
    /** The `keyword` field equality, lists, ranges and patterns compare: the path itself by default. */
    readonly exact?: string
    /** The subfield of the word search (`matchingWords`), indexed with the words analyzer of `toIndexMapping`. */
    readonly words?: string
    /** The field the order reads: the exact one by default; a subfield with the `wdc_sort` normalizer orders case and accents aside. */
    readonly sort?: string
    /**
     * A subfield that holds the value folded (the `wdc_sort` normalizer: no accents, no case), for `distinctValues` by
     * a text — when the order should read the value as it is. A folded `sort` serves already.
     */
    readonly fold?: string
    /** Whether `''` counts as blank; `'absent'` by default. */
    readonly blank?: Blank
    /**
     * The analyzer of the text (one the index's settings declare, `createIndex`): the field is then `text`, and
     * `exact` names its `keyword` subfield (with none, the text is searched by its analyzer and compared by nothing).
     */
    readonly analyzer?: string
    /** The partitions of the values, for an exact distinct count (`Measure.countDistinct`); see {@link Partitions}. */
    readonly partitions?: PartitionsOptions
    /**
     * Whether every document has a value in the field (of a nested list: every element): a promise the aggregate keeps
     * to — a key over the field has no null group to read, and a sum over it is a `sum`, null over no document. The
     * writes do not check it; a document without the value would be left out of the groups.
     */
    readonly required?: boolean
}

/** The options of a field of another kind. */
export interface FieldOptions {
    readonly exact?: string
    readonly sort?: string
    /** The partitions of the values, for an exact distinct count (`Measure.countDistinct`); see {@link Partitions}. */
    readonly partitions?: PartitionsOptions
    /**
     * Whether every document has a value in the field (of a nested list: every element): a promise the aggregate keeps
     * to — a key over the field has no null group to read, and a sum over it is a `sum`, null over no document. The
     * writes do not check it; a document without the value would be left out of the groups.
     */
    readonly required?: boolean
}

/** A field as declared: the paths are those of the document (or of the element of a nested list). */
export interface FieldDecl {
    readonly name: string
    readonly kind: DocKind
    readonly path: string
    readonly exact?: string
    readonly words?: string
    readonly sort?: string
    readonly fold?: string
    readonly blank?: Blank
    readonly format?: string
    readonly scale?: number
    readonly analyzer?: string
    readonly partitions?: PartitionsOptions
    readonly required?: boolean
    readonly mapping?: { readonly [key: string]: unknown }
}

/** The field of a declaration, with every path under `prefix` (the path of a nested list) when there is one. */
export function makeField(decl: FieldDecl, prefix?: string): DocField {
    const under = (path: string) => (prefix === undefined ? path : `${prefix}.${path}`)
    const exact = under(decl.exact ?? decl.path)
    const field: DocField = {
        name: decl.name,
        kind: decl.kind,
        path: under(decl.path),
        exact,
        words: decl.words === undefined ? undefined : under(decl.words),
        sort: decl.sort === undefined ? exact : under(decl.sort),
        fold:
            decl.fold !== undefined
                ? under(decl.fold)
                : decl.sort !== undefined && (decl.kind === 'str' || decl.kind === 'strList')
                  ? under(decl.sort)
                  : undefined,
        blank: decl.blank ?? 'absent',
        format: decl.format,
        scale: decl.scale,
        analyzer: decl.analyzer,
        partitions: partitionsOf(decl, under),
        required: decl.required === true,
        mapping: decl.mapping,
        asc: () => new DocSort(field, 'asc'),
        desc: () => new DocSort(field, 'desc')
    }
    return field
}

function partitionsOf(decl: FieldDecl, under: (path: string) => string): Partitions | undefined {
    const p = decl.partitions
    if (p === undefined) return undefined
    if (!Number.isInteger(p.count) || p.count < 1 || p.count > 10000) {
        throw new InvalidRequestException(`the partitions of ${decl.name} are from 1 to 10 000, not ${String(p.count)}`)
    }
    return { path: under(p.path), count: p.count, of: p.of ?? partitionOf(p.count) }
}

/** The value at a dotted path of an object: a key with the dots, or the inner objects. */
export function valueAt(source: unknown, path: string): unknown {
    if (typeof source !== 'object' || source === null) return undefined
    const record = source as { [key: string]: unknown }
    if (path in record) return record[path]
    const dot = path.indexOf('.')
    return dot < 0 ? undefined : valueAt(record[path.slice(0, dot)], path.slice(dot + 1))
}

/** A bean of an object of `_source`, read by the fields' paths `relative` to it. */
export function readBean<B>(
    beanFactory: () => B,
    fields: readonly { readonly field: DocField; readonly relative: string }[],
    source: unknown
): B {
    const bean = beanFactory() as { [key: string]: unknown }
    for (const { field, relative } of fields) {
        const value = readValue(field.kind, valueAt(source, relative))
        if (value !== undefined) bean[field.name] = value
    }
    return bean as B
}

/**
 * The fields of a mapping, one a line — the bean field, where its value is, and the fields each operation reads
 * (`exact`, `words`, `sort`). Shared by {@link DocMappingBuilder} (a document) and {@link DocElementBuilder} (an
 * element of a nested list).
 */
export abstract class DocFieldsBuilder<B> {
    protected beanFactory: (() => B) | undefined
    protected readonly decls: FieldDecl[] = []

    setBeanFactory(factory: () => B): this {
        this.beanFactory = factory
        return this
    }

    protected add(decl: FieldDecl): this {
        if (this.declared(decl.name)) {
            throw new Error(`${this.constructor.name}: the field ${decl.name} is declared twice`)
        }
        this.decls.push(decl)
        return this
    }

    /** Whether a bean field is declared already (a field or, in a document, a relation). */
    protected declared(name: string): boolean {
        return this.decls.some((f) => f.name === name)
    }

    addStr(name: keyof B & string, path: string = name, options: StrOptions = {}): this {
        return this.add({ name, kind: 'str', path, ...options })
    }
    addI32(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.add({ name, kind: 'i32', path, ...options })
    }
    addI64(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.add({ name, kind: 'i64', path, ...options })
    }
    addF64(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.add({ name, kind: 'f64', path, ...options })
    }
    /** A decimal, read as its exact text: `scaled_float` with `scale` places (2 by default), or `keyword`. */
    addDec(
        name: keyof B & string,
        path: string = name,
        options: FieldOptions & { readonly scale?: number } = {}
    ): this {
        return this.add({ name, kind: 'dec', path, ...options })
    }
    addBit(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.add({ name, kind: 'bit', path, ...options })
    }
    /** A date read as the text the document holds; `format` is the field's (`yyyy-MM-dd HH:mm:ss`), for its ranges. */
    addDate(
        name: keyof B & string,
        path: string = name,
        options: FieldOptions & { readonly format?: string } = {}
    ): this {
        return this.add({ name, kind: 'date', path, ...options })
    }
    /** A date-time read as a `Date`. */
    addOdt(name: keyof B & string, path: string = name, options: FieldOptions = {}): this {
        return this.add({ name, kind: 'odt', path, ...options })
    }
    /** A list of texts (a `keyword` with many values), read as an array. */
    addStrList(name: keyof B & string, path: string = name, options: StrOptions = {}): this {
        return this.add({ name, kind: 'strList', path, ...options })
    }
    /**
     * An object, read and written as it is. In the index (`toIndexMapping`) it is `flattened`, or the fragment given as
     * `mapping` — `{ type: 'nested', properties: { ... } }` for an object whose lists are searched element by element.
     */
    addJson(
        name: keyof B & string,
        path: string = name,
        options: { readonly mapping?: { readonly [key: string]: unknown } } = {}
    ): this {
        return this.add({
            name,
            kind: 'json',
            path,
            ...(options.mapping === undefined ? {} : { mapping: options.mapping })
        })
    }
    /** A point (`geo_point`), read and written as `{ lat, lon }`: grouped by map tile (`Group.tile`), never compared. */
    addGeoPoint(name: keyof B & string, path: string = name): this {
        return this.add({ name, kind: 'geo', path })
    }
}
