/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { QueryAmbient } from 'wdc-persistence-domain'

/** What every memory query may be asked with — the counterpart of the SQL `QueryOptions` (no executor here). */
export interface MemoryQueryOptions {
    /** The ambient values the mapping's callbacks read ({@link MemoryQueryContext.ambient}). */
    readonly ambient?: QueryAmbient
}

/** One run of a query: its context and what is computed once per run (the conditions of a projection). */
interface Frame {
    readonly context: MemoryQueryContext
    readonly memo: WeakMap<object, Map<unknown, unknown>>
}

let frame: Frame | null = null

/** "No options given": a call that inherits the running query's ambient values. */
const INHERIT: unique symbol = Symbol('inherit')

/**
 * The context of a memory query — the counterpart of the SQL `QueryContext`: what the column getters, row sources,
 * criterion conditions and orderings of a static mapping receive as their last argument (`ctx`), with the
 * {@link QueryAmbient} values the query was asked with (`fetch(criteria, projection, { ambient })`).
 *
 * ```ts
 * qb.setTable((ctx) => ctx.ambient.db.customers)
 *     .addStr('name', (b) => b.name, (b, v) => (b.name = v), (r, ctx) => translated(r, ctx.ambient.locale))
 * ```
 *
 * A memory query is synchronous, so the context is held for the duration of the call and nothing else runs inside
 * it: two requests never see each other's values. The relations of a query run with the context of the query that
 * reached them.
 */
export class MemoryQueryContext {
    readonly #ambient: QueryAmbient | undefined

    /** @internal Created per run. */
    constructor(ambient?: QueryAmbient) {
        this.#ambient = ambient
    }

    /**
     * The ambient values the query was asked with.
     *
     * @throws Error when the query was asked without them: a mapping that reads them cannot guess
     */
    get ambient(): QueryAmbient {
        if (this.#ambient === undefined) {
            throw new Error('the mapping reads the query ambient, and the query was asked without one ({ ambient })')
        }
        return this.#ambient
    }

    /** Whether the query was asked with ambient values. */
    hasAmbient(): boolean {
        return this.#ambient !== undefined
    }

    /** @internal The ambient values, or `undefined`. */
    get ambientOrUndefined(): QueryAmbient | undefined {
        return this.#ambient
    }

    /**
     * The context of the running query (`undefined` outside one) — for a helper that a getter calls and that was not
     * given the `ctx`.
     */
    static current(): MemoryQueryContext | undefined {
        return frame?.context
    }

    /** @internal Marks a call that inherits the running ambient values. */
    static readonly INHERIT = INHERIT

    /**
     * @internal Runs `work` with `ambient` (or, with {@link MemoryQueryContext.INHERIT}, with the running one). Calls
     * nested in a run with the same ambient share its context and memo.
     */
    static run<T>(ambient: QueryAmbient | undefined | typeof INHERIT, work: () => T): T {
        const previous = frame
        if (previous != null && (ambient === INHERIT || ambient === previous.context.ambientOrUndefined)) {
            return work()
        }
        frame = {
            context: new MemoryQueryContext(ambient === INHERIT ? undefined : ambient),
            memo: new WeakMap()
        }
        try {
            return work()
        } finally {
            frame = previous
        }
    }

    /** @internal The running context (a fresh one without ambient values outside a run). */
    static running(): MemoryQueryContext {
        return frame?.context ?? NO_AMBIENT
    }

    /** @internal A value computed once per run, keyed by an object and a second key. */
    static memo<T>(owner: object, key: unknown, compute: () => T): T {
        if (frame == null) return compute()
        let byKey = frame.memo.get(owner)
        if (byKey == null) frame.memo.set(owner, (byKey = new Map()))
        if (byKey.has(key)) return byKey.get(key) as T
        const value = compute()
        byKey.set(key, value)
        return value
    }
}

const NO_AMBIENT = new MemoryQueryContext()

/** @internal The ambient of a call's options: the given one, or "inherit the running one". */
export function ambientOf(options: MemoryQueryOptions | undefined): QueryAmbient | typeof INHERIT {
    return options?.ambient ?? INHERIT
}

/** @internal The source of the running query: the source itself, or what a function of the context gives. */
export function resolveSource<S extends object>(source: S | ((ctx: MemoryQueryContext) => S)): S {
    return typeof source === 'function'
        ? (source as (ctx: MemoryQueryContext) => S)(MemoryQueryContext.running())
        : source
}
