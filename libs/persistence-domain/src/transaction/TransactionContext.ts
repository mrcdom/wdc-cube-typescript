/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Handle of the current transaction, handed to the work executed by `TransactionService`.
 *
 * It does not expose the lifecycle: opening, committing and rolling back are the framework's responsibility (the
 * boundary is the callback). The work uses this handle only to mark rollback and query the transaction state.
 */
export interface TransactionContext {
    /**
     * Marks the current transaction for rollback. A **one-way** operation: once marked, it cannot be unmarked, and the
     * framework rolls back at the end of the scope.
     *
     * @throws Error if there is no active transaction (e.g. inside `never()` or `notSupported()`).
     */
    setRollbackOnly(): void

    /** `true` if the current transaction is already marked for rollback. */
    isRollbackOnly(): boolean

    /**
     * `true` if there is an active transaction in this scope (false in `never`/`notSupported`, or in `supports` when
     * there was no transaction on entry).
     */
    isActive(): boolean
}
