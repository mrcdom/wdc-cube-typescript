/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { deepEquals } from 'wdc-persistence-domain'

/** Thrown by the conformance checks when an expectation fails. */
export class ConformanceError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ConformanceError'
    }
}

function show(value: unknown): string {
    try {
        return JSON.stringify(value, (_k, v: unknown) =>
            v instanceof Uint8Array ? `bytes[${[...v].join(',')}]` : v === undefined ? '<undefined>' : v
        )
    } catch {
        return String(value)
    }
}

/** A tiny assertion library, so that the suite runs under any test runner. */
export const assert = {
    ok(condition: unknown, message = 'expected a truthy value'): void {
        if (!condition) throw new ConformanceError(message)
    },

    /** Deep equality by content (dates by instant, bytes by content). */
    equal<T>(actual: T, expected: T, message = ''): void {
        if (!deepEquals(actual, expected)) {
            throw new ConformanceError(
                `${message ? message + ': ' : ''}expected ${show(expected)}, got ${show(actual)}`
            )
        }
    },

    /** `null` or `undefined` — a projected field whose column holds nothing, or a field not projected. */
    absent(value: unknown, message = ''): void {
        if (value != null) {
            throw new ConformanceError(`${message ? message + ': ' : ''}expected no value, got ${show(value)}`)
        }
    },

    /** The promise rejects with an instance of `type` (by class, or by `name` along the prototype chain). */
    async rejects(
        promise: Promise<unknown> | (() => Promise<unknown>),
        type: abstract new (...args: never[]) => Error,
        message = ''
    ): Promise<Error> {
        let error: unknown
        try {
            await (typeof promise === 'function' ? promise() : promise)
        } catch (caught) {
            error = caught
        }
        if (error === undefined) {
            throw new ConformanceError(`${message ? message + ': ' : ''}expected ${type.name}, nothing was thrown`)
        }
        if (!(error instanceof type)) {
            throw new ConformanceError(
                `${message ? message + ': ' : ''}expected ${type.name}, got ${(error as Error)?.name}: ${
                    (error as Error)?.message
                }`
            )
        }
        return error
    }
} as const
