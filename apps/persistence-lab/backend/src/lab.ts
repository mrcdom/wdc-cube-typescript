import type { QueryAmbient } from 'wdc-persistence-domain'
import {
    BACKENDS,
    DEFAULT_AMBIENT,
    LOCALES,
    canonicalJson,
    toJsonSafe,
    type Backend,
    type BackendRun,
    type LabRepositories,
    type Locale,
    type RunRequest,
    type RunResponse,
    type SourceRegion
} from 'wdc-persistence-lab-model'

import type { LabDatabase } from './database.js'
import { Recorder } from './recorder.js'
import { readRegions } from './source.js'

/**
 * The scenarios the pages run, and how a run is carried out.
 *
 * A scenario is a use case written once, against the repository contracts: the lab runs it on SQL and on memory,
 * each inside a recording of its own, and compares the two answers.
 */

export type Params = Readonly<Record<string, unknown>>

export interface ScenarioContext {
    readonly backend: Backend
    readonly repos: LabRepositories
    readonly db: LabDatabase
    readonly ambient: QueryAmbient
    /** Tells the page a step of the scenario, in order. */
    narrate(text: string): void
}

export interface Scenario {
    run(ctx: ScenarioContext, params: Params): Promise<unknown>
    /** Where it can run. Default: both. */
    readonly backends?: readonly Backend[]
    /** Needs a second session while a transaction is open, which PGlite — one session — does not have. */
    readonly needsSecondSession?: boolean
    /** Runs after the scenario, unrecorded — for a scenario that leaves something behind to clean it up. */
    readonly cleanup?: (ctx: ScenarioContext) => Promise<void>
    /** The regions of the back end's source to show beside the answer. */
    readonly source?: readonly string[]
}

export type Chapter = Readonly<Record<string, Scenario>>

/** Reads the request's ambient values, refusing what is not one. */
export function ambientOf(params: Params): QueryAmbient {
    const locale = LOCALES.includes(params.locale as Locale) ? (params.locale as Locale) : DEFAULT_AMBIENT.locale
    const day =
        typeof params.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.day) ? params.day : DEFAULT_AMBIENT.day
    return { locale, day }
}

export async function runScenario(
    db: LabDatabase,
    chapters: Readonly<Record<string, Chapter>>,
    request: RunRequest
): Promise<RunResponse & { source: SourceRegion[] }> {
    const scenario = chapters[request.chapter]?.[request.scenario]
    if (!scenario) {
        throw new LabRequestError(`unknown scenario: ${request.chapter}/${request.scenario}`)
    }
    const params = request.params ?? {}
    const ambient = ambientOf(params)
    const wanted = (request.backends ?? BACKENDS).filter((b) => BACKENDS.includes(b))
    const allowed = scenario.backends ?? BACKENDS

    const runs: BackendRun[] = []
    for (const backend of wanted) {
        if (!allowed.includes(backend)) {
            continue
        }
        if (backend === 'sql' && scenario.needsSecondSession) {
            runs.push({
                backend,
                ok: false,
                statements: [],
                events: [],
                ms: 0,
                skipped:
                    'PGlite is a single session, and a transaction that is open holds it: wdc-persistence-pglite ' +
                    'refuses a second transaction beside it (TransactionSystemException). Memory runs it.'
            })
            continue
        }
        const repos = backend === 'sql' ? db.sql(ambient) : db.memory(ambient)
        const ctx: ScenarioContext = { backend, repos, db, ambient, narrate: (text) => Recorder.event(text) }
        const started = performance.now()
        const { recording, outcome } = await Recorder.run(() => scenario.run(ctx, params))
        const run: BackendRun = { backend, ok: true, statements: recording.statements, events: recording.events, ms: 0 }
        if (outcome.status === 'fulfilled') {
            run.result = toJsonSafe(outcome.value)
        } else {
            run.ok = false
            run.error = errorOf(outcome.reason)
        }
        run.ms = performance.now() - started
        if (scenario.cleanup) {
            await scenario.cleanup(ctx).catch(() => undefined)
        }
        runs.push(run)
    }

    return {
        chapter: request.chapter,
        scenario: request.scenario,
        runs,
        parity: parityOf(runs),
        source: scenario.source ? readRegions(scenario.source) : []
    }
}

/** The page asked for something that does not exist: answered as a 400, not as a failure of the scenario. */
export class LabRequestError extends Error {}

function errorOf(caught: unknown) {
    if (caught instanceof Error) {
        return { type: caught.constructor.name, message: caught.message }
    }
    return { type: 'Error', message: String(caught) }
}

function parityOf(runs: readonly BackendRun[]): RunResponse['parity'] {
    const ran = runs.filter((run) => !run.skipped)
    if (ran.length < 2) return 'single'
    const [a, b] = ran as [BackendRun, BackendRun]
    if (a.ok !== b.ok) return 'different'
    if (!a.ok) return a.error?.type === b.error?.type ? 'same' : 'different'
    return canonicalJson(a.result) === canonicalJson(b.result) ? 'same' : 'different'
}
