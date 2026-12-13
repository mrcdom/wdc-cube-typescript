/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'
import { Operator } from './Operator.js'
import { Words } from './Words.js'

/** A comparison request: the operator and the values that go with it. */
export class Predicate<T> {
    readonly operator: Operator
    readonly values: readonly (T | null)[]

    /** @internal Built by {@link Criterion}; the values array is frozen. */
    constructor(operator: Operator, values: readonly (T | null)[]) {
        this.operator = operator
        this.values = Object.freeze([...values])
    }

    /** First value, or `null` — shortcut for single-value operators. */
    value(): T | null {
        return this.values.length === 0 ? null : (this.values[0] ?? null)
    }

    toString(): string {
        return this.values.length === 0 ? this.operator : `${this.operator} [${this.values.map(String).join(', ')}]`
    }
}

/**
 * Criterion on a field: the comparison requests made and how they combine.
 *
 * This class alone covers the field whose only sensible comparison is identity — enum, boolean, foreign key. Ordered
 * and text fields use the subclasses ({@link ComparableCriterion}, {@link TextCriterion}), which add what the type
 * allows.
 *
 * It is the singular of `XxxCriteria` — a criteria aggregates several `Criterion`, one per filterable field, and each
 * field that is set becomes an `AND` condition in the query.
 *
 * **Successive requests accumulate, and by default they hold together (`AND`).** That is what makes a range built in
 * two lines — `ge(start)` then `le(end)`, as it comes out of two screen fields — mean what is expected, and what makes
 * `ne(1)` followed by `ne(2)` exclude both. Were `OR` the default, these two cases would return nearly the whole table
 * with nothing pointing out the error.
 *
 * **Alternatives are requested with {@link Criterion.or}**, which marks the field as disjunctive:
 *
 * ```ts
 * criteria.name().or().startingWith('CAFE')
 * criteria.name().startingWith('CHA')
 * // (name ILIKE 'CAFE%' OR name ILIKE 'CHA%')
 * ```
 *
 * The disjunction applies **within** the field; across different fields the combination is always `AND`.
 *
 * **A null (or undefined) value adds no request**, instead of erasing the previous ones: this preserves the habit of
 * building a filter from screen fields, where empty means "do not filter by this". To erase what was already requested
 * there is {@link Criterion.clear}; to compare with null, {@link Criterion.isNull}.
 *
 * No method here knows SQL. The translation lives in the persistence layer, which matches {@link Criterion.name} to
 * the column and converts the value; the REST client only serializes. This keeps the same class valid on both sides.
 *
 * @typeParam C - type of the `XxxCriteria` that holds this field
 * @typeParam T - type of the compared value
 */
export class Criterion<C, T> {
    /**
     * The `XxxCriteria` this field belongs to, so that requests can be chained.
     *
     * **It is not state, it is navigation** — and so it does not travel. What describes the filter is the name, the
     * requests and the disjunction; the owner is re-established on the other side, when the criteria is rebuilt.
     */
    #owner: C | undefined

    readonly #name: string

    readonly #predicates: Predicate<T>[] = []

    #disjunctive = false

    constructor(owner: C | null | undefined, name: string) {
        this.#owner = owner ?? undefined
        this.#name = name
    }

    /**
     * Gives the owner back to a criterion that arrived without it — the case of a criterion rebuilt from the transport.
     *
     * Without an owner, `eq()` and friends would return `undefined` and the chain would break on first use.
     */
    rebind(owner: C): void {
        this.#owner = owner
    }

    /** `true` when the criterion does not yet know which `XxxCriteria` it belongs to. */
    detached(): boolean {
        return this.#owner === undefined
    }

    /** Logical name of the field — it is how the translation finds the matching column. */
    name(): string {
        return this.#name
    }

    /** Requests made on this field, in the order they were made. */
    predicates(): readonly Predicate<T>[] {
        return [...this.#predicates]
    }

    /** `true` when the requests on this field combine with `OR`. */
    disjunctive(): boolean {
        return this.#disjunctive
    }

    /** `true` when there is at least one request, i.e. when this field must become a condition. */
    isSet(): boolean {
        return this.#predicates.length > 0
    }

    /**
     * Marks the field as disjunctive: its requests combine with `OR` among themselves.
     *
     * It applies to the whole field, not just to the next request — calling it once is enough, at any point.
     */
    or(): this {
        this.#disjunctive = true
        return this
    }

    /** Requires all requests again (`AND`), undoing {@link Criterion.or}. */
    and(): this {
        this.#disjunctive = false
        return this
    }

    /** Erases the requests on this field, so it no longer filters. Does not undo {@link Criterion.or}. */
    clear(): C {
        this.#predicates.length = 0
        return this.owner()
    }

    /** Equality. `null`/`undefined` adds no request. */
    eq(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('EQ', value)
    }

    /** Not equal to. `null`/`undefined` adds no request. */
    ne(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('NE', value)
    }

    /**
     * Belongs to the set. `null`/`undefined` adds no request; an empty set matches no row, so a search finds nothing, a
     * count is 0 and a delete deletes nothing.
     *
     * Takes any iterable (array, `Set`…). The Java varargs overload has no counterpart: pass an array.
     */
    in(values: Iterable<T | null> | null | undefined): C {
        if (values == null) {
            return this.owner()
        }
        if (typeof values === 'string') {
            throw new TypeError(`criterion '${this.#name}': in() takes a collection of values, not a string`)
        }
        this.#predicates.push(new Predicate<T>('IN', [...values]))
        return this.owner()
    }

    isNull(): C {
        return this.add('IS_NULL')
    }

    isNotNull(): C {
        return this.add('IS_NOT_NULL')
    }

    /**
     * Restores a request exactly as it came from the transport, bypassing the rules of the fluent methods.
     *
     * It exists for deserialization, and only for it: `eq(null)` adds no request, which is right for whoever builds the
     * filter from a screen, but would silently erase an `EQ NULL` the other side sent.
     *
     * **A request that does not hold together is refused** ({@link InvalidRequestException}, 400 in the API): an
     * operator with the wrong number of values, a `null` where null never compares (`GT`, `LIKE`, `BETWEEN`…), a pattern
     * search on a field that is not text. Kept, such a request would translate to no condition while the field still
     * counts as set — and a `delete` guarded by "the key is set" would go out without a `WHERE`. `EQ`/`NE` with `null`
     * are valid: `IS NULL`/`IS NOT NULL`. An `undefined` value counts as `null`.
     *
     * @throws InvalidRequestException if the request does not hold together
     */
    restore(operator: Operator, values: readonly (T | null | undefined)[] | null | undefined): void {
        if (Operator.parse(operator) === null) {
            throw new InvalidRequestException(`criterion '${this.#name}': unknown operator ${String(operator)}`)
        }
        const list = values == null ? [] : values.map((v) => v ?? null)
        if (!Operator.accepts(operator, list.length)) {
            throw new InvalidRequestException(
                `criterion '${this.#name}': ${operator} doesn't accept ${list.length} value(s)`
            )
        }
        if (!Operator.comparesWithNull(operator) && list.includes(null)) {
            throw new InvalidRequestException(`criterion '${this.#name}': ${operator} doesn't accept a null value`)
        }
        if ((operator === 'LIKE' || operator === 'ILIKE' || operator === 'WORDS') && !this.acceptsPattern()) {
            throw new InvalidRequestException(`criterion '${this.#name}': ${operator} only applies to text`)
        }
        if (operator === 'WORDS' && (typeof list[0] !== 'string' || Words.split(list[0]).length === 0)) {
            throw new InvalidRequestException(`criterion '${this.#name}': WORDS needs a text with a word in it`)
        }
        this.#predicates.push(new Predicate<T>(operator, list))
    }

    /** Sets the disjunction when rebuilding the criterion from the transport. */
    restoreDisjunctive(disjunctive: boolean): void {
        this.#disjunctive = disjunctive
    }

    /**
     * Whether pattern searches (`LIKE`/`ILIKE`) make sense on this field. Only {@link TextCriterion} says yes — this is
     * the Java `instanceof TextCriterion` check, made overridable to keep the modules free of import cycles.
     */
    protected acceptsPattern(): boolean {
        return false
    }

    /** Adds a request; visible to the subclasses, which offer the operators according to the field type. */
    protected add(operator: Operator, ...values: T[]): C {
        this.#predicates.push(new Predicate<T>(operator, values))
        return this.owner()
    }

    /**
     * The owning criteria, for subclasses to return when chaining. `undefined` (typed as `C`, as Java's `null`) while
     * detached.
     */
    protected owner(): C {
        return this.#owner as C
    }

    toString(): string {
        if (!this.isSet()) {
            return `${this.#name} (not set)`
        }
        return `${this.#name} ${this.#disjunctive ? 'any of ' : 'all of '}[${this.#predicates.map(String).join(', ')}]`
    }
}

/**
 * Criterion for an ordered field — number, date, timestamp.
 *
 * Adds to equality what only makes sense where an order exists. Splitting it into a subclass is what keeps
 * `criteria.roles().between(...)` from compiling: whoever declares the field knows the column type and picks the class,
 * so the restriction costs nothing to whoever writes the criteria and prevents the error at its source.
 *
 * @typeParam C - type of the `XxxCriteria` that holds this field
 * @typeParam T - type of the compared value
 */
export class ComparableCriterion<C, T> extends Criterion<C, T> {
    /** Greater than. `null`/`undefined` adds no request. */
    gt(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('GT', value)
    }

    /** Greater than or equal to. `null`/`undefined` adds no request. */
    ge(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('GE', value)
    }

    /** Less than. `null`/`undefined` adds no request. */
    lt(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('LT', value)
    }

    /** Less than or equal to. `null`/`undefined` adds no request. */
    le(value: T | null | undefined): C {
        return value == null ? this.owner() : this.add('LE', value)
    }

    /**
     * Range closed at both ends.
     *
     * **Accepts an open bound.** Only the start becomes `>=`; only the end becomes `<=`; neither adds a request. This is
     * the everyday case of a period filter on screen, where usually only one date is filled in — requiring both ends
     * would push that decision onto every caller.
     */
    between(start: T | null | undefined, end: T | null | undefined): C {
        if (start == null && end == null) {
            return this.owner()
        }
        if (start == null) {
            return this.le(end)
        }
        if (end == null) {
            return this.ge(start)
        }
        return this.add('BETWEEN', start, end)
    }
}

/** The escape character of patterns; the SQL translation declares it (`ESCAPE '\'`). */
const ESCAPE = '\\'

function empty(s: string | null | undefined): s is null | undefined | '' {
    return s == null || s.length === 0
}

/**
 * Criterion for a text field.
 *
 * Extends {@link ComparableCriterion} because text is ordered too — `name().ge('M')` is a legitimate query — and adds
 * pattern searches.
 *
 * **The wildcards are part of the value** of `like` and `ilike`: `like('%CAFE%')` differs from `like('CAFE')`, exactly
 * as in SQL, and {@link TextCriterion.ESCAPE} makes a wildcard literal. Adding them automatically would seem convenient,
 * but would take from whoever writes the query the ability to anchor at the start — which is precisely what decides
 * whether an index is used.
 *
 * @typeParam C - type of the `XxxCriteria` that holds this field
 */
export class TextCriterion<C> extends ComparableCriterion<C, string> {
    /** The escape character of patterns; the SQL translation declares it (`ESCAPE '\'`). */
    static readonly ESCAPE = ESCAPE

    /** `LIKE`, case-sensitive. Null or empty text adds no request. */
    like(pattern: string | null | undefined): C {
        return empty(pattern) ? this.owner() : this.add('LIKE', pattern)
    }

    /** `ILIKE`, case-insensitive. Null or empty text adds no request. */
    ilike(pattern: string | null | undefined): C {
        return empty(pattern) ? this.owner() : this.add('ILIKE', pattern)
    }

    /**
     * `ILIKE '%value%'` — the most common substring search, with the wildcards added for convenience. The value is
     * literal: a `%` or `_` in it is searched for, not taken as a wildcard.
     */
    containing(fragment: string | null | undefined): C {
        return empty(fragment) ? this.owner() : this.ilike('%' + TextCriterion.escape(fragment) + '%')
    }

    /**
     * `ILIKE 'value%'` — anchored at the start, which is what lets the database use an index. The value is literal, as
     * in {@link TextCriterion.containing}.
     */
    startingWith(prefix: string | null | undefined): C {
        return empty(prefix) ? this.owner() : this.ilike(TextCriterion.escape(prefix) + '%')
    }

    /**
     * Each word of the text starts some word of the field, accents and case aside: `matchingWords('farm sao')` matches
     * `Farmácia São José`. It is the search a person types into a box — the words in any order, each one cut short.
     *
     * A word is a run of letters and digits ({@link Words}), so `'s.a.'` asks for `s` and `a`, and a text with no word
     * in it (null, empty, only punctuation) adds no request.
     *
     * Unlike {@link TextCriterion.containing}, it does not scan the text: each backend answers it from an index of the
     * words (in PostgreSQL, the words DDL of `wdc-persistence-sql`), which is what keeps it fast on large tables.
     */
    matchingWords(text: string | null | undefined): C {
        return Words.split(text).length === 0 ? this.owner() : this.add('WORDS', text as string)
    }

    /** The text as a literal inside a pattern: `%`, `_` and {@link TextCriterion.ESCAPE} itself get the escape in front. */
    static escape(text: string): string {
        let out = ''
        for (const ch of text) {
            if (ch === '%' || ch === '_' || ch === ESCAPE) {
                out += ESCAPE
            }
            out += ch
        }
        return out
    }

    protected override acceptsPattern(): boolean {
        return true
    }
}
