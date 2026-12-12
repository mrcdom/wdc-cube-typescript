/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** Base exception of the `TransactionService` transaction control. */
export class TransactionException extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'TransactionException'
    }
}

/**
 * Thrown when an active transaction is forbidden for the operation — in particular, by `never(...)` when a transaction
 * already exists in scope.
 */
export class TransactionNotAllowedException extends TransactionException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'TransactionNotAllowedException'
    }
}

/** Thrown when an operation requires an active transaction and there is none — in particular, by `mandatory(...)`. */
export class TransactionRequiredException extends TransactionException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'TransactionRequiredException'
    }
}

/**
 * Thrown when a transaction infrastructure operation fails in a way that affects its health — for example, a failure
 * in commit or rollback, suspend/resume (REQUIRES_NEW / NOT_SUPPORTED) or obtaining a connection — and to the opener of
 * a transaction that a failed participant doomed. Signals that the consistency of the transaction could not be
 * guaranteed.
 */
export class TransactionSystemException extends TransactionException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'TransactionSystemException'
    }
}

/**
 * A remote transaction this server does not know: never begun here, already ended or reaped, or held by another
 * instance of the server. A REST API answers it with 410.
 */
export class UnknownTransactionException extends TransactionSystemException {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'UnknownTransactionException'
    }
}
