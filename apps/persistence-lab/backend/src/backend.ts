import { toJsonSafe, type LabOperation, type RunRequest } from 'wdc-persistence-lab-model'

import { openLabDatabase, type LabDatabase } from './database.js'
import { CHAPTERS } from './demos/index.js'
import { LabRequestError, runScenario } from './lab.js'

/**
 * The lab's back end, as the page's worker calls it: an operation and its body as JSON text in, the answer as JSON
 * text out — the criteria and projections of a request still travel as text, as they would to a server.
 *
 * - `info`  — the database and the row counts of each table on both backends
 * - `run`   — `{ chapter, scenario, params, backends? }`: runs a scenario, answers a `RunResponse`
 * - `reset` — rebuilds both backends from the seed
 *
 * The database opens on the first call: PGlite loads in about a second, and creating the back end costs nothing.
 */
export interface LabBackend {
    handle(operation: LabOperation, body: string): Promise<string>
}

export function createLabBackend(open: () => Promise<LabDatabase> = openLabDatabase): LabBackend {
    let database: Promise<LabDatabase> | undefined
    const db = () => (database ??= open())
    // One call at a time: a reset in the middle of a run would pull the rows from under it, and a run's recording is
    // the current one (see recorder.ts).
    let queue: Promise<unknown> = Promise.resolve()
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const next = queue.then(work, work)
        queue = next.catch(() => undefined)
        return next
    }

    return {
        async handle(operation, body) {
            const answer = await serial(async () => {
                switch (operation) {
                    case 'info':
                        return (await db()).info()
                    case 'reset':
                        return (await db()).reset()
                    case 'run':
                        return runScenario(await db(), CHAPTERS, parse(body) as RunRequest)
                    default:
                        throw new LabRequestError(`no operation ${String(operation)}`)
                }
            })
            return JSON.stringify(toJsonSafe(answer ?? null))
        }
    }
}

function parse(body: string): unknown {
    if (!body) return {}
    try {
        return JSON.parse(body)
    } catch {
        throw new LabRequestError('the body is not JSON')
    }
}
