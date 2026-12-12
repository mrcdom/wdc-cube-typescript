import { AsyncLocalStorage } from 'node:async_hooks'

import type { StatementRecord } from 'wdc-persistence-lab-model'

/**
 * What one run of a scenario did, collected while it runs.
 *
 * Kept in `AsyncLocalStorage`, as the transactions of `wdc-persistence-node` keep theirs: everything awaited inside
 * the run — the repository, the transaction service, the connection — writes to the same recording, and two runs
 * at the same time never mix. Outside a run (loading the seed) nothing is recorded.
 */
export interface Recording {
    readonly statements: StatementRecord[]
    readonly events: string[]
    /** The pool's connection numbers, renumbered from 1 in the order this run first used them. */
    readonly connections: Map<number, number>
}

const CURRENT = new AsyncLocalStorage<Recording>()

export const Recorder = {
    run<T>(work: () => Promise<T>): { recording: Recording; done: Promise<T> } {
        const recording: Recording = { statements: [], events: [], connections: new Map() }
        return { recording, done: CURRENT.run(recording, work) }
    },

    /** Records a statement a pooled connection ran (its pool-wide number is renumbered for the run). */
    statement(connection: number, record: Omit<StatementRecord, 'connection'>): void {
        const recording = CURRENT.getStore()
        if (!recording) return
        let local = recording.connections.get(connection)
        if (local === undefined) {
            local = recording.connections.size + 1
            recording.connections.set(connection, local)
        }
        recording.statements.push({ connection: local, ...record })
    },

    /** Narrates a step: what a scenario did, what a memory commit changed. */
    event(text: string): void {
        CURRENT.getStore()?.events.push(text)
    }
}
