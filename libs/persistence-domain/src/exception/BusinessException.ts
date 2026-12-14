/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Base of the errors a use case reports to its caller: the request or the data, not the server, is the problem.
 *
 * The classes here are pure — they know no transport. Mapping them to a status code (400, 404, 409, 429…) is the job
 * of the layer that exposes them, which tells them apart by class.
 */
export class BusinessException extends Error {
    /**
     * Wraps `error` in a `BusinessException` with `message`, unless it already is one (then it is returned as is). The
     * original error is kept as the `cause` (Java keeps it as a suppressed exception).
     */
    static wrap(message: string, error: unknown): BusinessException {
        if (error instanceof BusinessException) {
            return error
        }
        return new BusinessException(message, { cause: error })
    }

    constructor(message?: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'BusinessException'
    }
}

/**
 * The request cannot be interpreted: it carries a value this side does not know how to honor.
 *
 * Separates "the request is wrong" from "the server broke". A REST layer returns it as 400, with the message in the
 * body — which should say which value arrived and which ones are accepted, since it is the caller's only clue.
 */
export class InvalidRequestException extends BusinessException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'InvalidRequestException'
    }
}

/**
 * A write the data refuses: a reference to a row that does not exist, a required field without a value, a value
 * already taken. It is the request that is wrong (400), not the server.
 */
export class ConstraintViolationException extends InvalidRequestException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'ConstraintViolationException'
    }
}

/**
 * More rows match than the request may take: an export past its ceiling, a scan past what the backend answers. Nothing
 * is cut in silence — the caller narrows the criteria, or pages with a cursor. A request that is wrong (400).
 */
export class ResultTooLargeException extends InvalidRequestException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'ResultTooLargeException'
    }
}

/**
 * A write over data that changed since it was read: another write came between the reading and this one, and this one
 * would undo it. Nothing was written; the caller reads again and decides (409 over REST). Raised by a backend with
 * optimistic concurrency — the version read with the data is sent with the write.
 */
export class ConcurrentUpdateException extends BusinessException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'ConcurrentUpdateException'
    }
}

/**
 * The backend cannot do what was asked: a feature of the contract it does not implement (a relation, a pattern, an
 * aggregate a search engine in the browser has no index for). Nothing was done; the same request may work on another
 * backend. Says which feature and which backend (501 over REST).
 */
export class UnsupportedOperationException extends BusinessException {
    constructor(
        /** What was asked, as the message names it: `"wildcard"`, `"has_child"`, `"composite aggregation"`. */
        readonly feature: string,
        /** The backend that refused it: `"orama"`. */
        readonly backend: string,
        message?: string
    ) {
        super(message ?? `${backend} does not support ${feature}`)
        this.name = 'UnsupportedOperationException'
    }
}

/** What was asked for does not exist (404 over REST). */
export class NotFoundException extends BusinessException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'NotFoundException'
    }
}

/** The other side could not be reached; `cause` holds the failure of the transport. */
export class OfflineException extends BusinessException {
    constructor(cause?: unknown) {
        super(cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined, { cause })
        this.name = 'OfflineException'
    }
}

/** Thrown when an operation is denied for lack of permission or authentication (403 over REST). */
export class AccessDeniedException extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'AccessDeniedException'
    }
}

/**
 * Thrown when a request conflicts with the requester's **transactional state** — it is not an authorization denial.
 * Typical case: a write arrives without the transaction header (`X-Tx-Id`) while the requester has an open remote
 * transaction; accepting it (autocommit) would leave an orphan record. Maps to HTTP 409 (Conflict), distinct from
 * {@link AccessDeniedException} (403), so as not to pollute security error handling.
 */
export class TransactionConflictException extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'TransactionConflictException'
    }
}

/**
 * The caller asked too often, or failed too often: it must wait before trying again. Maps to HTTP 429 (Too Many
 * Requests), with `Retry-After` when {@link TooManyRequestsException.retryAfterSeconds} is known; a REST client gets
 * it back for any 429.
 */
export class TooManyRequestsException extends Error {
    /** The seconds to wait before trying again; `null` when not known. */
    readonly retryAfterSeconds: number | null

    constructor(message: string, retryAfterSeconds?: number | null) {
        super(message)
        this.name = 'TooManyRequestsException'
        this.retryAfterSeconds = retryAfterSeconds ?? null
    }
}

/**
 * Thrown when opening a remote transaction once a **cap** on open transactions is reached — global (protects the
 * connection pool), per owner (keeps one client from monopolizing the pool), or per user (whose begins wait their turn
 * a while, and past it are refused). Maps to HTTP 429, as every {@link TooManyRequestsException}: the requester should
 * finish pending transactions and try again.
 */
export class TransactionLimitExceededException extends TooManyRequestsException {
    constructor(message: string, retryAfterSeconds?: number | null) {
        super(message, retryAfterSeconds)
        this.name = 'TransactionLimitExceededException'
    }
}
