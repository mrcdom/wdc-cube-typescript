/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** One run of a query: its context and what is computed once per run (the conditions of a projection). */
interface Frame {
    readonly context: unknown
    readonly memo: WeakMap<object, Map<unknown, unknown>>
}

let frame: Frame | null = null

/** "No context given": a call that inherits the running query's context. */
const INHERIT: unique symbol = Symbol('inherit')

/**
 * The **ambient context** of a memory query: what the column getters, row sources and criterion conditions of a
 * static mapping receive as their last argument while a query runs — the request's database, language, reference
 * day... (see {@link MemoryQuery.withContext}).
 *
 * A memory query is synchronous, so the context is held for the duration of the call and nothing else runs inside
 * it: two requests never see each other's context. The relations of a query run with the context of the query that
 * reached them.
 */
export const MemoryQueryContext = {
    /** @internal Marks a call that inherits the running context. */
    INHERIT,

    /**
     * Runs `work` with `context` (or, with {@link MemoryQueryContext.INHERIT}, with the running one). Calls nested in a
     * run with the same context share its memo.
     */
    run<T>(context: unknown, work: () => T): T {
        const previous = frame
        if (previous != null && (context === INHERIT || context === previous.context)) {
            return work()
        }
        frame = { context: context === INHERIT ? undefined : context, memo: new WeakMap() }
        try {
            return work()
        } finally {
            frame = previous
        }
    },

    /**
     * The context of the running query (`undefined` outside one, or when the query was run without a context) — for
     * helpers that a getter calls and that need it (a translated column).
     */
    current<C = unknown>(): C {
        return frame?.context as C
    },

    /** @internal A value computed once per run, keyed by an object and a second key. */
    memo<T>(owner: object, key: unknown, compute: () => T): T {
        if (frame == null) return compute()
        let byKey = frame.memo.get(owner)
        if (byKey == null) frame.memo.set(owner, (byKey = new Map()))
        if (byKey.has(key)) return byKey.get(key) as T
        const value = compute()
        byKey.set(key, value)
        return value
    }
} as const

/** @internal The source of the running query: the source itself, or what a function of the context gives. */
export function resolveSource<S extends object>(source: S | ((context: never) => S)): S {
    return typeof source === 'function' ? (source as (context: unknown) => S)(frame?.context) : source
}
