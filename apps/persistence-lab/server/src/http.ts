import type { IncomingMessage, ServerResponse } from 'node:http'

import { BusinessException } from 'wdc-persistence-domain'
import { toJsonSafe, type RunRequest } from 'wdc-persistence-lab-model'

import { openLabDatabase, type LabDatabase } from './database.js'
import { CHAPTERS } from './demos/index.js'
import { LabRequestError, runScenario } from './lab.js'

/**
 * The lab's HTTP endpoint, as a connect-style middleware: Vite's dev server mounts it, and so does `start.ts`.
 *
 * - `GET  /api/info`  — the database and the row counts of each table on both backends
 * - `POST /api/run`   — `{ chapter, scenario, params, backends? }`: runs a scenario, answers a `RunResponse`
 * - `POST /api/reset` — rebuilds both backends from the seed
 *
 * The database opens on the first request: PGlite loads in well under a second, and a dev server that never serves
 * the lab never pays for it.
 */
export type LabMiddleware = (req: IncomingMessage, res: ServerResponse, next?: () => void) => void

export function createLabHandler(open: () => Promise<LabDatabase> = () => openLabDatabase()): LabMiddleware {
    let database: Promise<LabDatabase> | undefined
    const db = () => (database ??= open())
    // One request at a time: a reset in the middle of a run would pull the rows from under it.
    let queue: Promise<unknown> = Promise.resolve()
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const next = queue.then(work, work)
        queue = next.catch(() => undefined)
        return next
    }

    return (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://lab')
        if (!url.pathname.startsWith('/api/')) {
            if (next) next()
            else reply(res, 404, { message: 'not found' })
            return
        }
        handle(url.pathname, req)
            .then(([status, body]) => reply(res, status, body))
            .catch((caught: unknown) => {
                const status = caught instanceof BusinessException || caught instanceof LabRequestError ? 400 : 500
                reply(res, status, { message: caught instanceof Error ? caught.message : String(caught) })
            })
    }

    async function handle(path: string, req: IncomingMessage): Promise<[number, unknown]> {
        switch (`${req.method} ${path}`) {
            case 'GET /api/info':
                return [200, await serial(async () => (await db()).info())]
            case 'POST /api/reset':
                await serial(async () => (await db()).reset())
                return [204, undefined]
            case 'POST /api/run': {
                const request = (await readJson(req)) as RunRequest
                return [200, await serial(async () => runScenario(await db(), CHAPTERS, request))]
            }
            default:
                return [404, { message: `no endpoint ${req.method} ${path}` }]
        }
    }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
    if (status === 204) {
        res.writeHead(204).end()
        return
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(toJsonSafe(body)))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    if (!text) return {}
    try {
        return JSON.parse(text)
    } catch {
        throw new LabRequestError('the body is not JSON')
    }
}
