/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { AfterCommitTask } from './AfterCommitTasks.js'
import type { TransactionContext } from './TransactionContext.js'

/** The work run inside a transaction scope. Its result (or the promise's value) is what the scope resolves to. */
export type TransactionWork<T> = (tx: TransactionContext) => Promise<T> | T

/**
 * Programmatic transaction control in the style of EJB CMT (Container-Managed Transaction).
 *
 * The transaction boundary is always the supplied `work`: the framework opens the scope according to the propagation
 * attribute, runs the work (awaiting it) and, at the end:
 *
 * - **COMMITS** on normal completion — unless {@link TransactionContext.setRollbackOnly} was called;
 * - **ROLLS BACK** if the work throws or rejects (the error is rethrown).
 *
 * **A participant that fails dooms the transaction.** If a block that joined the current transaction (`required`,
 * `mandatory`, `supports`) throws, the transaction is rolled back even if the caller catches the error and carries on,
 * and whoever opened it gets a `TransactionSystemException` instead of the result: the use case does not report as
 * done a write that was undone. Only an explicit {@link TransactionContext.setRollbackOnly} rolls back without
 * throwing; {@link TransactionContext.isRollbackOnly} is `true` in both cases.
 *
 * Unlike the Java version (`xxx`/`xxxCall` pairs), there is one method per propagation attribute: the work may return
 * a value, or a promise of one, and the method resolves to it.
 *
 * ```ts
 * await storeTransactions.required(async (tx) => {
 *     await systemRepository.insert(system)
 *     if (businessRuleFailed) {
 *         tx.setRollbackOnly() // aborts without throwing
 *     }
 * })
 *
 * const list = await storeTransactions.required(() => systemRepository.fetch(criteria))
 * ```
 *
 * **No global holder:** each module exposes its own instance, bound to that module's database, so modules with
 * distinct databases have independent transactions.
 *
 * **Flow affinity:** the transaction is bound to the current asynchronous flow (`AsyncLocalStorage` in Node, a
 * single-writer queue in a worker) and is used by one flow at a time. Concurrent subtasks must open their own via
 * {@link TransactionService.requiresNew}.
 */
export interface TransactionService {
    /** REQUIRED — joins the active transaction or opens a new one when there is none. */
    required<T>(work: TransactionWork<T>): Promise<T>

    /** REQUIRES_NEW — suspends the active transaction, opens a new one and resumes the suspended one at the end. */
    requiresNew<T>(work: TransactionWork<T>): Promise<T>

    /** MANDATORY — requires an active transaction; throws `TransactionRequiredException` if there is none. */
    mandatory<T>(work: TransactionWork<T>): Promise<T>

    /** SUPPORTS — takes part in the active transaction, if any; otherwise runs without a transaction. */
    supports<T>(work: TransactionWork<T>): Promise<T>

    /** NOT_SUPPORTED — suspends the active transaction and runs without one; resumes at the end. */
    notSupported<T>(work: TransactionWork<T>): Promise<T>

    /** NEVER — forbids an active transaction; throws `TransactionNotAllowedException` if there is one. */
    never<T>(work: TransactionWork<T>): Promise<T>

    /**
     * Schedules `task` for after the commit of the current transaction: it runs only if the transaction commits, in
     * scheduling order, already outside it (the connection returned). Rolled back (error or
     * {@link TransactionContext.setRollbackOnly}), the task is discarded. Without a current transaction, it runs right
     * away. A task failure is reported and affects neither the transaction's result nor the following tasks.
     *
     * The task belongs to the **physical** transaction: inside a `required` or `supports` that joins another, it waits
     * for the outer one's commit; inside a `requiresNew`, it runs when that one commits, even if the outer one is
     * rolled back later. In `notSupported` and `never` there is no transaction: it runs right away. When it runs, the
     * task is in no transaction at all; if it needs one, it opens its own.
     *
     * `AfterCommitTasks` is the common executor for the implementations.
     */
    afterCommit(task: AfterCommitTask): void
}
