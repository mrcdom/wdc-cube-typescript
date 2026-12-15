/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * A database not open yet: the promise of it, or a function that opens it (`() => PGlite.create(…)`), called on the
 * first use.
 */
export type PendingDatabase<D> = PromiseLike<D> | (() => D | PromiseLike<D>)

/** Whether the value is a database not open yet: a function, or a promise that is not itself a session. */
export function isPending<D>(value: D | PendingDatabase<D>): value is PendingDatabase<D> {
    if (typeof value === 'function') return true
    const v = value as { then?: unknown; query?: unknown } | null
    return typeof v === 'object' && v !== null && typeof v.then === 'function' && typeof v.query !== 'function'
}

/**
 * Opens the database once, on the first call, and answers the same one afterwards; concurrent first calls share the
 * one opening. A failure reaches every caller that waited on it and is not kept: the next call opens again — calls the
 * function again; a promise, already settled, answers its error again. A database already open is answered as it is.
 */
export function opener<D>(source: D | PendingDatabase<D>): () => Promise<D> {
    if (!isPending(source)) {
        const open = Promise.resolve(source)
        return () => open
    }
    let opening: Promise<D> | undefined
    return () => {
        if (opening === undefined) {
            const started = (async () => (typeof source === 'function' ? await source() : await source))()
            opening = started
            started.catch(() => {
                if (opening === started) opening = undefined
            })
        }
        return opening
    }
}
