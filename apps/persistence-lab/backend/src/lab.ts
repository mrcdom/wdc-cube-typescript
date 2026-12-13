import type { QueryAmbient } from 'wdc-persistence-domain'
import {
    DEFAULT_AMBIENT,
    LOCALES,
    toJsonSafe,
    type LabRepositories,
    type Locale,
    type RunRequest,
    type RunResponse,
    type ScenarioRun,
    type SourceRegion
} from 'wdc-persistence-lab-model'

import type { LabDatabase } from './database.js'
import { Recorder } from './recorder.js'
import { readRegions } from './source.js'

/**
 * The scenarios the pages run, and how a run is carried out.
 *
 * A scenario is a use case written once, against the repository contracts: the lab runs it on PGlite, inside a
 * recording that keeps every statement the database received and every step the scenario narrated.
 */

export type Params = Readonly<Record<string, unknown>>

export interface ScenarioContext {
    readonly repos: LabRepositories
    readonly db: LabDatabase
    readonly ambient: QueryAmbient
    /** Tells the page a step of the scenario, in order. */
    narrate(text: string): void
}

export interface Scenario {
    run(ctx: ScenarioContext, params: Params): Promise<unknown>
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
    const ctx: ScenarioContext = {
        repos: db.repositories(ambient),
        db,
        ambient,
        narrate: (text) => Recorder.event(text)
    }

    const started = performance.now()
    const { recording, outcome } = await Recorder.run(() => scenario.run(ctx, params))
    const run: ScenarioRun = { ok: true, statements: recording.statements, events: recording.events, ms: 0 }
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

    return {
        chapter: request.chapter,
        scenario: request.scenario,
        run,
        source: scenario.source ? readRegions(scenario.source) : []
    }
}

/** The page asked for something that does not exist: refused, not counted as a failure of the scenario. */
export class LabRequestError extends Error {}

function errorOf(caught: unknown) {
    if (caught instanceof Error) {
        return { type: caught.constructor.name, message: caught.message }
    }
    return { type: 'Error', message: String(caught) }
}
