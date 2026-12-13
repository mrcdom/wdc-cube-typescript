import type { StatementRecord } from 'wdc-persistence-lab-model'

/**
 * What one run of a scenario did, collected while it runs.
 *
 * The back end runs one request at a time (see `backend.ts`), so the recording of the run in progress is simply the
 * current one: the repository, the transaction service and the session all write to it. Outside a run (loading the
 * seed) nothing is recorded.
 */
export interface Recording {
    readonly statements: StatementRecord[]
    readonly events: string[]
}

let current: Recording | undefined

export const Recorder = {
    async run<T>(work: () => Promise<T>): Promise<{ recording: Recording; outcome: PromiseSettledResult<T> }> {
        const recording: Recording = { statements: [], events: [] }
        const previous = current
        current = recording
        try {
            return { recording, outcome: { status: 'fulfilled', value: await work() } }
        } catch (reason) {
            return { recording, outcome: { status: 'rejected', reason } }
        } finally {
            current = previous
        }
    },

    /** Records a statement the session ran. */
    statement(record: StatementRecord): void {
        current?.statements.push(record)
    },

    /** Narrates a step: what a scenario did, what a memory commit changed. */
    event(text: string): void {
        current?.events.push(text)
    }
}
