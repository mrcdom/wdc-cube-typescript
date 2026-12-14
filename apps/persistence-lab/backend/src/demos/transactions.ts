import { TagCriteria } from 'wdc-persistence-lab-model'

import type { Chapter, ScenarioContext } from '../lab.js'

/**
 * Transactions: the service contract (`TransactionService`) over PGlite's session (wdc-persistence-pglite). The scenarios write scratch tags with fixed ids and look for them
 * afterwards; whatever one leaves committed, its cleanup removes.
 */

const A = 9001
const B = 9002
/** Written by requiresNew inside a transaction, where a pool lends it a second session. */
const C = 9003

async function present({ repos }: ScenarioContext): Promise<number[]> {
    const criteria = new TagCriteria()
    criteria.tagId().in([A, B, C])
    const found = await repos.tags.fetch(criteria.withProjection({ id: 0 }))
    return found.map((tag) => tag.id!).sort((a, b) => a - b)
}

async function removeScratch({ repos }: ScenarioContext): Promise<void> {
    for (const id of [A, B, C]) {
        const criteria = new TagCriteria()
        criteria.tagId().eq(id)
        await repos.transactions.required(() => repos.tags.delete(criteria))
    }
}

export const transactions: Chapter = {
    commit: {
        source: ['demo-tx-commit'],
        cleanup: removeScratch,
        // #region demo-tx-commit
        async run(ctx) {
            // required opens a transaction (or joins the current one); the work's normal end commits it.
            const { repos } = ctx
            await repos.transactions.required(() => repos.tags.insert({ id: A, name: 'scratch-a' }))
            return { afterCommit: await present(ctx) }
        }
        // #endregion demo-tx-commit
    },
    throwRollsBack: {
        source: ['demo-tx-throw'],
        // #region demo-tx-throw
        async run(ctx) {
            // An error thrown by the work rolls the transaction back and reaches the caller intact.
            const { repos, narrate } = ctx
            try {
                await repos.transactions.required(async () => {
                    await repos.tags.insert({ id: A, name: 'scratch-a' })
                    throw new Error('the use case failed after writing')
                })
            } catch (error) {
                narrate(`caught: ${(error as Error).message}`)
            }
            return { afterRollback: await present(ctx) }
        }
        // #endregion demo-tx-throw
    },
    rollbackOnly: {
        source: ['demo-tx-rollback-only'],
        // #region demo-tx-rollback-only
        async run(ctx) {
            // setRollbackOnly undoes the work without an error: the block's result still reaches the caller.
            const { repos } = ctx
            const answer = await repos.transactions.required(async (tx) => {
                await repos.tags.insert({ id: A, name: 'scratch-a' })
                tx.setRollbackOnly()
                return { rollbackOnly: tx.isRollbackOnly() }
            })
            return { answer, afterRollback: await present(ctx) }
        }
        // #endregion demo-tx-rollback-only
    },
    participantFails: {
        source: ['demo-tx-participant'],
        // #region demo-tx-participant
        async run(ctx) {
            // A nested required joins the outer transaction. If it fails, the whole transaction is doomed — even
            // when the caller catches the error and carries on: the owner rolls back and throws
            // TransactionSystemException, instead of reporting as done a write that was undone.
            const { repos, narrate } = ctx
            let outcome: string
            try {
                await repos.transactions.required(async () => {
                    await repos.tags.insert({ id: A, name: 'scratch-a' })
                    try {
                        await repos.transactions.required(async () => {
                            await repos.tags.insert({ id: B, name: 'scratch-b' })
                            throw new Error('the participant failed')
                        })
                    } catch {
                        narrate('the caller caught the participant’s error and carried on')
                    }
                    return 'done?'
                })
                outcome = 'committed'
            } catch (error) {
                outcome = `${(error as Error).constructor.name}: ${(error as Error).message}`
            }
            return { outcome, afterwards: await present(ctx) }
        }
        // #endregion demo-tx-participant
    },
    requiresNew: {
        source: ['demo-tx-requires-new'],
        cleanup: removeScratch,
        // #region demo-tx-requires-new
        async run(ctx) {
            // requiresNew opens a transaction of its own. Beside an open one it needs a second session: a pool lends
            // one (wdc-persistence-node), and the inner transaction commits on its own, before the outer one. PGlite
            // has one session: wdc-persistence-pglite refuses it there instead of waiting forever, and the outer
            // transaction is not doomed by the refusal.
            const { repos, narrate } = ctx
            narrate(`the database has ${ctx.db.sessions === 'one' ? 'one session' : 'a pool of sessions'}`)
            await repos.transactions.required(async (tx) => {
                await repos.tags.insert({ id: A, name: 'scratch-a' })
                try {
                    await repos.transactions.requiresNew(() => repos.tags.insert({ id: C, name: 'scratch-c' }))
                    narrate('inside a transaction — the inner one committed on a second session')
                } catch (error) {
                    narrate(`inside a transaction — ${(error as Error).constructor.name}: ${(error as Error).message}`)
                }
                narrate(`the outer transaction carries on; rollback-only? ${tx.isRollbackOnly()}`)
            })
            await repos.transactions.requiresNew(() => repos.tags.insert({ id: B, name: 'scratch-b' }))
            narrate('with no transaction open, requiresNew opened one and committed it')
            return { afterwards: await present(ctx) }
        }
        // #endregion demo-tx-requires-new
    },
    afterCommit: {
        source: ['demo-tx-after-commit'],
        cleanup: removeScratch,
        // #region demo-tx-after-commit
        async run(ctx) {
            // afterCommit tasks belong to the physical transaction: they run after its commit, outside it — and are
            // discarded if it rolls back.
            const { repos, narrate } = ctx
            for (const rollback of [true, false]) {
                await repos.transactions.required(async (tx) => {
                    await repos.tags.insert({ id: A, name: 'scratch-a' })
                    repos.transactions.afterCommit(() =>
                        narrate(`after commit — inside a transaction? ${tx.isActive()}`)
                    )
                    narrate(rollback ? 'scheduled a task, then rollback-only' : 'scheduled a task, then commit')
                    if (rollback) tx.setRollbackOnly()
                })
            }
            return { afterwards: await present(ctx) }
        }
        // #endregion demo-tx-after-commit
    },
    propagation: {
        source: ['demo-tx-propagation'],
        // #region demo-tx-propagation
        async run({ repos }) {
            // The other propagations: what each one finds, outside a transaction and inside one.
            const t = repos.transactions
            const attempt = async (work: () => Promise<unknown>) => {
                try {
                    return await work()
                } catch (error) {
                    return `${(error as Error).constructor.name}`
                }
            }
            const active = () => async (tx: { isActive(): boolean }) => (tx.isActive() ? 'in a transaction' : 'none')
            return {
                outside: {
                    mandatory: await attempt(() => t.mandatory(active())),
                    supports: await attempt(() => t.supports(active())),
                    notSupported: await attempt(() => t.notSupported(active())),
                    never: await attempt(() => t.never(active()))
                },
                inside: await t.required(async () => ({
                    mandatory: await attempt(() => t.mandatory(active())),
                    supports: await attempt(() => t.supports(active())),
                    notSupported: await attempt(() => t.notSupported(active())),
                    never: await attempt(() => t.never(active()))
                }))
            }
        }
        // #endregion demo-tx-propagation
    }
}
