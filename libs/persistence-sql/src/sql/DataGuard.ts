/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { ConstraintViolationException, InvalidRequestException } from 'wdc-persistence-domain'

import type { SqlExecutor } from './Statement.js'

/**
 * What every statement of a repository goes through, whoever calls it (port of the Java `DataGuardListener`):
 *
 * - a value no column can hold is refused before the statement runs (`InvalidRequestException`): text with half of a
 *   surrogate pair, and a NaN or infinite number;
 * - a change the data refuses (SQLSTATE class 23: a reference to a row that does not exist, a required field without a
 *   value, a value already taken) becomes a `ConstraintViolationException`: the request is wrong, not the server;
 * - a value the column cannot hold as it is (SQLSTATE 22001 text too long, 22003 number out of range, 22021 a
 *   character text cannot hold, PostgreSQL's NUL) becomes an `InvalidRequestException`.
 *
 * The SQLSTATE is read from the error's `code` (as `pg` and PGlite report it). Other errors pass through intact.
 */
export const DataGuard = {
    /** Wraps an executor so that its statements are guarded. */
    wrap(executor: SqlExecutor): SqlExecutor {
        return {
            async query(sql, params) {
                DataGuard.check(params)
                try {
                    return await executor.query(sql, params)
                } catch (error) {
                    throw DataGuard.translate(error)
                }
            }
        }
    },

    /** @throws InvalidRequestException for a value no column holds */
    check(values: readonly unknown[]): void {
        for (const value of values) {
            if (typeof value === 'string' && !value.isWellFormed()) {
                throw new InvalidRequestException('text with an unpaired surrogate: not Unicode')
            }
            if (typeof value === 'number' && !Number.isFinite(value)) {
                throw new InvalidRequestException(`a number must be finite: ${value}`)
            }
        }
    },

    /** The exception that stands for `error`: a domain exception for the SQLSTATEs above, `error` itself otherwise. */
    translate(error: unknown): unknown {
        const state = (error as { code?: unknown } | null)?.code
        if (typeof state !== 'string') return error
        const unfit =
            state === '22001'
                ? 'a text longer than its field holds'
                : state === '22003'
                  ? "a number out of its field's range"
                  : state === '22021'
                    ? 'a character a text field cannot hold'
                    : null
        if (unfit !== null) return withCause(new InvalidRequestException(unfit), error)
        if (!state.startsWith('23')) return error
        const message =
            state === '23502'
                ? 'a required field has no value'
                : state === '23503' || state === '23506'
                  ? 'a reference to a row that does not exist, or a row that is still referenced'
                  : state === '23505'
                    ? 'a value that is already taken'
                    : 'the data refuses the change'
        return withCause(new ConstraintViolationException(message), error)
    }
}

function withCause<E extends Error>(exception: E, cause: unknown): E {
    Object.defineProperty(exception, 'cause', { value: cause, configurable: true, writable: true })
    return exception
}
