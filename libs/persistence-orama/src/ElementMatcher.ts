/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The clauses inside a `nested` query, and the `filter` of a nested sort, as a test of one element of the list: Orama
// indexes documents, not the objects of their lists, so the executor reads the elements itself. Each clause means what
// it means outside the list — the same equality, ranges, presence, folded patterns and words — over one element, so
// that the conditions of a `nested` query hold on the same element, as Elasticsearch's do.

import { InvalidRequestException, Words } from 'wdc-persistence-domain'
import type { EsQuery } from 'wdc-persistence-elastic'

import { parseDate } from './dates.js'
import { asList, clauseValue, containsPattern, single, unsupported, type Obj } from './clauses.js'
import { present, textOf, valueAt, type IndexedField, type OramaIndex } from './OramaIndex.js'

/** A test of one element of a nested list. */
export type ElementTest = (element: unknown) => boolean

const ALL: ElementTest = () => true
const NONE: ElementTest = () => false

/** The elements of a nested list in a document: the objects at its path. */
export function elementsOf(source: unknown, list: string): unknown[] {
    const value = valueAt(source, list)
    if (value === null || value === undefined) return []
    return asList(value).filter((e) => typeof e === 'object' && e !== null)
}

/** Builds the test of an element of the nested list at `list`, from the clauses of a query. */
export class ElementMatcher {
    constructor(
        private readonly index: OramaIndex,
        readonly list: string
    ) {}

    /** The field of the list a clause names; `undefined` for one of the document or of another list (no element has it). */
    #field(path: string): IndexedField | undefined {
        const field = this.index.field(path)
        return field?.list === this.list ? field : undefined
    }

    /** The present values of the field in an element, each one apart (a list of texts in an element). */
    static values(field: IndexedField, element: unknown): unknown[] {
        const value = valueAt(element, field.inner!)
        return value === null || value === undefined ? [] : asList(value).filter(present)
    }

    #equal(field: IndexedField, asked: readonly unknown[]): ElementTest {
        switch (field.kind) {
            case 'keyword': {
                const texts = new Set(asked.map(textOf))
                return (e) => ElementMatcher.values(field, e).some((v) => texts.has(textOf(v)))
            }
            case 'number': {
                const numbers = new Set(asked.map(Number).filter(Number.isFinite))
                return (e) => ElementMatcher.values(field, e).some((v) => numbers.has(Number(v)))
            }
            case 'date': {
                const times = new Set(asked.map((v) => parseDate(v, field.format, field.path)))
                return (e) =>
                    ElementMatcher.values(field, e).some((v) => times.has(parseDate(v, field.format, field.path)))
            }
            case 'boolean': {
                const flags = new Set(asked.map((v) => v === true || v === 'true'))
                return (e) => ElementMatcher.values(field, e).some((v) => flags.has(v === true || v === 'true'))
            }
            default:
                throw unsupported(`term on the ${field.kind} field ${field.path}`)
        }
    }

    #range(path: string, bounds: Obj): ElementTest {
        const field = this.#field(path)
        if (field === undefined) return NONE
        if (field.kind !== 'number' && field.kind !== 'date')
            throw unsupported(`range over the ${field.kind} field ${path}`)
        const format = typeof bounds['format'] === 'string' ? bounds['format'] : field.format
        const read = (v: unknown) => (field.kind === 'date' ? parseDate(v, format, path) : Number(v))
        const tests: ((n: number) => boolean)[] = []
        for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
            const bound = bounds[op]
            if (bound === undefined || bound === null) continue
            const b = read(bound)
            tests.push(
                op === 'gt' ? (n) => n > b : op === 'gte' ? (n) => n >= b : op === 'lt' ? (n) => n < b : (n) => n <= b
            )
        }
        const value = (v: unknown) => (field.kind === 'date' ? parseDate(v, field.format, path) : Number(v))
        return (e) => ElementMatcher.values(field, e).some((v) => tests.every((t) => t(value(v))))
    }

    #folded(path: string, kind: string, test: (folded: string) => boolean): ElementTest {
        const field = this.#field(path)
        if (field === undefined) return NONE
        if (field.kind !== 'sort') throw unsupported(`${kind} on the ${field.kind} field ${path}`)
        return (e) => ElementMatcher.values(field, e).some((v) => test(Words.fold(textOf(v))))
    }

    #words(path: string, body: unknown): ElementTest {
        const field = this.#field(path)
        if (field === undefined) return NONE
        if (field.kind !== 'words') throw unsupported(`match on the ${field.kind} field ${path}`)
        const params = (typeof body === 'string' ? { query: body } : body) as { query?: unknown; operator?: string }
        const asked = Words.split(textOf(params.query ?? ''))
        if (asked.length === 0) return NONE
        const all = (params.operator ?? 'or').toLowerCase() === 'and'
        return (e) => {
            const own = ElementMatcher.values(field, e).flatMap((v) => Words.split(textOf(v)))
            const has = (word: string) => own.some((w) => w.startsWith(word))
            return all ? asked.every(has) : asked.some(has)
        }
    }

    /** The test of a clause over one element. */
    compile(query: EsQuery | undefined): ElementTest {
        if (query === undefined) return ALL
        const entries = Object.entries(query as Obj)
        if (entries.length !== 1) throw new InvalidRequestException('a query clause takes one kind')
        const [kind, body] = entries[0]!
        switch (kind) {
            case 'match_all':
                return ALL
            case 'match_none':
                return NONE
            case 'bool':
                return this.#bool(body as Obj)
            case 'term': {
                const [path, value] = single(body, 'term')
                const params = typeof value === 'object' && value !== null ? (value as Obj) : { value }
                if (params['case_insensitive'] === true) throw unsupported('term with case_insensitive')
                const field = this.#field(path)
                return field === undefined ? NONE : this.#equal(field, [params['value']])
            }
            case 'terms': {
                const [path, values] = single(body, 'terms')
                const field = this.#field(path)
                const asked = asList(values)
                return field === undefined || asked.length === 0 ? NONE : this.#equal(field, asked)
            }
            case 'range': {
                const [path, bounds] = single(body, 'range')
                return this.#range(path, bounds as Obj)
            }
            case 'exists': {
                const field = this.#field(String((body as Obj)['field']))
                return field === undefined ? NONE : (e) => ElementMatcher.values(field, e).length > 0
            }
            case 'match': {
                const [path, params] = single(body, 'match')
                return this.#words(path, params)
            }
            case 'prefix': {
                const [path, params] = single(body, 'prefix')
                const asked = textOf(clauseValue(params, 'prefix'))
                return this.#folded(path, 'prefix', (folded) => folded.startsWith(asked))
            }
            case 'wildcard': {
                const [path, params] = single(body, 'wildcard')
                const inner = containsPattern(textOf(clauseValue(params, 'wildcard')))
                if (inner === undefined) throw unsupported('a wildcard other than *text*')
                return this.#folded(path, 'wildcard', (folded) => folded.includes(inner))
            }
            default:
                // a nested list inside a nested list, ids, regexp, the relations of a join…
                throw unsupported(`${kind} inside the nested list ${this.list}`)
        }
    }

    #bool(body: Obj): ElementTest {
        const list = (name: string) => (body[name] === undefined ? [] : (asList(body[name]) as EsQuery[]))
        const must = [...list('must'), ...list('filter')].map((c) => this.compile(c))
        const should = list('should').map((c) => this.compile(c))
        const mustNot = list('must_not').map((c) => this.compile(c))
        // as Elasticsearch: with a must or a filter, the should clauses are optional; alone, one of them is needed
        const msm = body['minimum_should_match'] ?? (must.length > 0 ? 0 : 1)
        if (msm !== 0 && msm !== 1 && msm !== '0' && msm !== '1')
            throw unsupported(`minimum_should_match ${textOf(msm)}`)
        const needOne = should.length > 0 && Number(msm) === 1
        return (e) => must.every((t) => t(e)) && (!needOne || should.some((t) => t(e))) && !mustNot.some((t) => t(e))
    }
}
