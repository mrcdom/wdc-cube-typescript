/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'
import type { Criteria } from './Criteria.js'
import type { Criterion, Join, Predicate } from './Criterion.js'
import { Operator } from './Operator.js'

/** A JSON value as produced by `JSON.parse` (or about to go through `JSON.stringify`). */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** A JSON object being written: the codecs set keys on it. */
export type JsonObject = { [key: string]: JsonValue }

/** One request on the wire: `{ "o": "GE", "v": [10.0] }`. */
export interface PredicateJson {
    o: string
    v?: JsonValue[]
}

/**
 * A criteria field on the wire: `{ "or": true, "p": [ … ], "either": [ … ], "not": [ … ] }`. The requests that say how
 * they join ({@link Criterion.either}, {@link Criterion.not}) go under their own key; `p` holds the others.
 */
export interface CriterionJson {
    or?: true
    p: PredicateJson[]
    either?: PredicateJson[]
    not?: PredicateJson[]
}

/** How to write a value of the field's type (never called with `null`). */
export type ValueWriter<T> = (value: T) => JsonValue

/**
 * How to read a value of the field's type from a JSON value that is not `null`. Returns `null` when the token makes
 * nothing of it (e.g. `""` for a number); throws when it cannot be parsed.
 */
export type ValueReader<T> = (json: JsonValue) => T | null

class InvalidInput extends Error {}

function describe(json: unknown): string {
    if (Array.isArray(json)) return 'an array'
    if (json === null) return 'null'
    return typeof json === 'object' ? 'an object' : `${typeof json} ${JSON.stringify(json)}`
}

function invalidToken(json: unknown): InvalidInput {
    return new InvalidInput(`unexpected ${describe(json)}`)
}

function isObject(json: unknown): json is { [key: string]: JsonValue } {
    return typeof json === 'object' && json !== null && !Array.isArray(json)
}

const INTEGER_TEXT = /^[+-]?\d+$/

/** Lenient read of a whole number, as the Java `InputCoerceUtils.asLong`. */
function asWhole(json: JsonValue, min: number, max: number): number | null {
    let value: number
    if (typeof json === 'number') {
        value = json
    } else if (typeof json === 'string') {
        if (json === '') return null
        if (!INTEGER_TEXT.test(json)) throw new InvalidInput(`for input string: "${json}"`)
        value = Number(json)
    } else if (typeof json === 'boolean') {
        return json ? 1 : 0
    } else {
        throw invalidToken(json)
    }
    if (!Number.isInteger(value)) throw new InvalidInput(`not a whole number: ${value}`)
    if (value < min || value > max) throw new InvalidInput(`out of range: ${value}`)
    return value
}

function asBoolean(json: JsonValue): boolean | null {
    if (typeof json === 'boolean') return json
    if (typeof json === 'number') return Math.trunc(json) !== 0
    if (typeof json === 'string') {
        if (json.length === 1) {
            if ('sStT'.includes(json)) return true
            if ('nNfF'.includes(json)) return false
            return null
        }
        const lower = json.toLowerCase()
        if (lower === 'true' || lower === 'sim') return true
        if (lower === 'false' || lower === 'nao' || lower === 'não') return false
        return null
    }
    throw invalidToken(json)
}

function asString(json: JsonValue): string {
    if (typeof json === 'string') return json
    if (typeof json === 'boolean' || typeof json === 'number') return String(json)
    throw invalidToken(json)
}

/** ISO-8601 date-time with an offset, as `DateTimeFormatter.ISO_OFFSET_DATE_TIME` reads it. */
const ISO_OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}(:\d{2})?)$/

/**
 * How a criteria field travels.
 *
 * Written once, here, instead of repeated in each entity codec: what changes from field to field is the value type,
 * not the shape. Each entity codec only says which value reader/writer to use.
 *
 * The shape is an object with the requests:
 *
 * ```json
 * "price": { "or": true, "p": [ { "o": "GE", "v": [10.0] }, { "o": "IS_NULL" } ] }
 * ```
 *
 * The requests marked with {@link Criterion.either} or {@link Criterion.not} go under keys of their own, `"either"`
 * and `"not"`, with the same shape as `"p"`:
 *
 * ```json
 * "name": { "p": [ { "o": "ILIKE", "v": ["%ana%"] } ], "not": [ { "o": "ILIKE", "v": ["z%"] } ] }
 * ```
 *
 * Keys of their own, and not a mark on each request, because of what an older reader does with them: it skips a key it
 * does not know, and the filter gets looser — the field is still listed, and the mismatch shows. A mark it skipped
 * would turn an excluded request into a required one, the opposite filter, in silence.
 *
 * **A bare value would not be enough.** A field carries several requests, each with its operator and its arity —
 * `BETWEEN` takes two values, `IN` takes many, `IS NULL` none — and the disjunction belongs to the field, not to the
 * request. Reducing that to `"price": 10.0` would discard everything but equality, and silently: the other side would
 * receive a looser filter than requested, returning extra rows with nothing pointing out the loss.
 *
 * The wire format is identical to the Java `CriterionCodec`'s, so a TypeScript client and a Java server (or the other
 * way round) understand each other. The Java version streams; this one works on parsed JSON values (`JSON.parse` /
 * `JSON.stringify`), which is what a browser or a worker has at hand.
 */
export const CriterionCodec = {
    /** Integer (Java `long`). Numbers beyond `Number.MAX_SAFE_INTEGER` lose precision. */
    LONG_OUT: ((v: number) => v) as ValueWriter<number>,
    LONG_IN: ((json: JsonValue) =>
        asWhole(json, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)) as ValueReader<number>,

    /** 32-bit integer (Java `int`). */
    INT_OUT: ((v: number) => v) as ValueWriter<number>,
    INT_IN: ((json: JsonValue) => asWhole(json, -2147483648, 2147483647)) as ValueReader<number>,

    /** Floating point (Java `double`). */
    DOUBLE_OUT: ((v: number) => v) as ValueWriter<number>,
    DOUBLE_IN: ((json: JsonValue) => {
        if (typeof json === 'number') return json
        if (typeof json === 'boolean') return json ? 1 : 0
        if (typeof json === 'string') {
            if (json === '') return null
            const value = Number(json.trim())
            if (Number.isNaN(value) && json.trim() !== 'NaN') throw new InvalidInput(`for input string: "${json}"`)
            return value
        }
        throw invalidToken(json)
    }) as ValueReader<number>,

    STRING_OUT: ((v: string) => v) as ValueWriter<string>,
    STRING_IN: ((json: JsonValue) => asString(json)) as ValueReader<string>,

    BOOL_OUT: ((v: boolean) => v) as ValueWriter<boolean>,
    BOOL_IN: ((json: JsonValue) => asBoolean(json)) as ValueReader<boolean>,

    /**
     * Date and time as ISO-8601 text with an offset — the form in which the rest of the transport writes them (Java
     * `OffsetDateTime`). A `Date` has no offset of its own, so it is written in UTC (`…Z`).
     */
    ODT_OUT: ((v: Date) => v.toISOString()) as ValueWriter<Date>,
    ODT_IN: ((json: JsonValue) => {
        const text = asString(json)
        if (!ISO_OFFSET_DATE_TIME.test(text)) {
            throw new InvalidInput(`Text '${text}' could not be parsed as an ISO offset date-time`)
        }
        const date = new Date(text)
        if (Number.isNaN(date.getTime())) {
            throw new InvalidInput(`Text '${text}' could not be parsed as an ISO offset date-time`)
        }
        return date
    }) as ValueReader<Date>,

    /**
     * Reads the ordering name, rejecting what it does not recognize.
     *
     * **Unlike an unknown operator, which is discarded**, here the read fails. The difference is what each discard
     * would produce: without a request, the filter gets looser and the field is still listed — the mismatch shows;
     * without the ordering, the list comes back in arbitrary order, and whoever displays it presents it as if it were
     * the requested order. The other side has no way to notice.
     *
     * @returns the accepted name, or `null` for a JSON `null`
     * @throws InvalidRequestException if the name is not among the accepted ones — which a REST layer returns as 400,
     *         naming the received value and the accepted ones.
     */
    readOrderBy<E extends string>(json: JsonValue | undefined, accepted: readonly E[]): E | null {
        if (json == null) {
            return null
        }
        let name: string
        try {
            name = asString(json)
        } catch (e) {
            throw new InvalidRequestException(`unknown ordering: ${(e as Error).message}`)
        }
        const found = accepted.find((candidate) => candidate === name)
        if (found !== undefined) {
            return found
        }
        throw new InvalidRequestException(`unknown ordering: '${name}' — accepted: ${accepted.join(', ')}`)
    },

    /**
     * The field on the wire, or `undefined` if there is nothing to write.
     *
     * A field that is not set produces no key at all — this keeps short the criteria that filters by a single field,
     * the common case.
     */
    encode<T>(
        criterion: Criterion<unknown, T> | null | undefined,
        valueWriter: ValueWriter<T>
    ): CriterionJson | undefined {
        if (criterion == null || !criterion.isSet()) {
            return undefined
        }
        // Key order as Java writes it: "or" before "p".
        const out: CriterionJson = criterion.disjunctive() ? { or: true, p: [] } : { p: [] }
        const write = (predicate: Predicate<T>): PredicateJson => {
            const p: PredicateJson = { o: predicate.operator }
            if (predicate.values.length > 0) {
                p.v = predicate.values.map((value) => (value == null ? null : valueWriter(value)))
            }
            return p
        }
        for (const predicate of criterion.predicates()) {
            if (predicate.join === undefined) {
                out.p.push(write(predicate))
            } else {
                ;(out[predicate.join] ??= []).push(write(predicate))
            }
        }
        return out
    },

    /** Writes the field under `name` into `out`, if there is something to write (see {@link CriterionCodec.encode}). */
    write<T>(
        out: JsonObject,
        name: string,
        criterion: Criterion<unknown, T> | null | undefined,
        valueWriter: ValueWriter<T>
    ): void {
        const json = CriterionCodec.encode(criterion, valueWriter)
        if (json !== undefined) {
            out[name] = json as unknown as JsonValue
        }
    },

    /** The name the alternative groups would have on the wire, where they are refused. */
    ANY_OF: 'anyOf',

    /**
     * Refuses to write a criteria that has alternative groups ({@link Criteria.anyOf}): they are for code on the
     * server, and do not travel.
     *
     * A disjunction across fields chosen by the client would let it send any tree of `OR`s over any columns — the
     * queries the provisioned orderings exist to avoid. Leaving the groups out instead would send a looser filter than
     * the one built, with nothing pointing out the loss; hence the failure, on the side that built it. A search of one
     * term over several columns is a criteria field of its own, which the repository translates.
     *
     * @throws InvalidRequestException if the criteria has groups
     */
    refuseAnyOf(criteria: Criteria | null | undefined): void {
        if (criteria != null && criteria.anyOf().length > 0) {
            throw CriterionCodec.anyOfDoesNotTravel()
        }
    },

    /**
     * The failure for alternative groups on the wire — thrown by the reader that meets an `anyOf` key, which a REST
     * layer returns as 400 instead of skipping it and answering with a looser filter.
     */
    anyOfDoesNotTravel(): InvalidRequestException {
        return new InvalidRequestException(
            'alternative groups (anyOf) are server-side only and do not travel; search several columns with a ' +
                'criteria field of its own'
        )
    },

    /**
     * Reads the field in the format above, restoring the requests into `criterion`.
     *
     * Restores through {@link Criterion.restore}, not through the fluent methods: `eq(null)` adds no request — right
     * for whoever builds a screen filter — and would silently erase what the other side sent.
     *
     * **It also accepts a bare value** (`"price": 10.0`), reading it as equality — the minimal form of an equality
     * filter. A bare `null` (or an absent value) adds no request.
     *
     * **A value that does not read is refused** ({@link InvalidRequestException}, 400 in the API): only the JSON `null`
     * is a null operand. A token the reader would turn into `null` — `""` for a number — would otherwise become
     * `IS NULL`/`IS NOT NULL`, and `NE [""]` in a `delete` would match every row. A request that does not hold together
     * is refused by {@link Criterion.restore}. Unknown keys are skipped; an unknown operator discards its request.
     *
     * @throws InvalidRequestException if a value does not read, or a request does not hold together
     */
    read<T>(json: JsonValue | undefined, criterion: Criterion<unknown, T>, valueReader: ValueReader<T>): void {
        if (json === undefined || json === null) {
            return
        }
        if (!isObject(json)) {
            criterion.restore('EQ', [readValue(json, criterion, valueReader)])
            return
        }
        for (const [key, value] of Object.entries(json)) {
            switch (key) {
                case 'or':
                    criterion.restoreDisjunctive(value !== null && readOr(value, criterion) === true)
                    break
                case 'p':
                    readPredicates(value, criterion, valueReader)
                    break
                case 'either':
                case 'not':
                    readPredicates(value, criterion, valueReader, key)
                    break
                default:
                // Unknown key: skipped, as the Java reader does.
            }
        }
    },

    /**
     * Reads a slice number of a request (`limit`, `offset`, `page`, `pageSize`): a JSON integer, not negative.
     *
     * Anything else — `null`, text (`"10"`), a boolean, a fraction, a negative number — is refused instead of
     * interpreted: read leniently, `null` became 0 (no limit) and a negative number reached the database as a
     * `FETCH -1`. A number that is not given is simply not read.
     *
     * @throws InvalidRequestException if the value is not a non-negative JSON integer
     */
    readSliceNumber(json: JsonValue | undefined, name: string): number {
        if (typeof json !== 'number' || !Number.isInteger(json) || json > 2147483647 || json < -2147483648) {
            throw new InvalidRequestException(`'${name}' must be an integer`)
        }
        if (json < 0) {
            throw new InvalidRequestException(`'${name}' must not be negative`)
        }
        return json
    }
} as const

function readOr(value: JsonValue, criterion: Criterion<unknown, unknown>): boolean | null {
    try {
        return asBoolean(value)
    } catch (e) {
        throw new InvalidRequestException(`criterion '${criterion.name()}': ${(e as Error).message}`)
    }
}

function readPredicates<T>(
    json: JsonValue,
    criterion: Criterion<unknown, T>,
    valueReader: ValueReader<T>,
    join?: Join
): void {
    if (!Array.isArray(json)) {
        throw new InvalidRequestException(`criterion '${criterion.name()}': '${join ?? 'p'}' must be an array`)
    }
    for (const item of json) {
        if (!isObject(item)) {
            throw new InvalidRequestException(`criterion '${criterion.name()}': a request must be an object`)
        }
        let operator: Operator | null = null
        const values: (T | null)[] = []
        for (const [key, value] of Object.entries(item)) {
            switch (key) {
                case 'o':
                    // An unknown operator is discarded, not translated by approximation (see below).
                    operator = value === null ? null : Operator.parse(asStringOrFail(value, criterion))
                    break
                case 'v':
                    if (!Array.isArray(value)) {
                        throw new InvalidRequestException(`criterion '${criterion.name()}': 'v' must be an array`)
                    }
                    for (const v of value) {
                        values.push(v === null ? null : readValue(v, criterion, valueReader))
                    }
                    break
                default:
                // Unknown key: skipped.
            }
        }
        // An unknown operator is discarded: it happens when one side is newer than the other. Picking the "closest"
        // one would produce a different filter with nothing signaling it; leaving the request out produces a looser
        // one, which is equally wrong — but the field is still listed, and the mismatch shows.
        if (operator !== null) {
            criterion.restore(operator, values, join)
        }
    }
}

function asStringOrFail(value: JsonValue, criterion: Criterion<unknown, unknown>): string {
    try {
        return asString(value)
    } catch (e) {
        throw new InvalidRequestException(`criterion '${criterion.name()}': ${(e as Error).message}`)
    }
}

/**
 * Reads a value that is not the JSON `null`; one the reader makes nothing of, or cannot parse, means a malformed
 * request.
 */
function readValue<T>(json: JsonValue, criterion: Criterion<unknown, T>, valueReader: ValueReader<T>): T {
    let value: T | null
    try {
        value = valueReader(json)
    } catch (e) {
        if (e instanceof InvalidRequestException) throw e
        throw new InvalidRequestException(`criterion '${criterion.name()}': ${(e as Error)?.message ?? String(e)}`, {
            cause: e
        })
    }
    if (value === null || value === undefined) {
        throw new InvalidRequestException(
            `criterion '${criterion.name()}': a value that is not null doesn't read as one`
        )
    }
    return value
}
