import { Logger, type ServiceLike } from 'wdc-cube'
import type { RunRequest, RunResponse, ServerInfo, SourceRegion } from 'wdc-persistence-lab-model'

const LOG = Logger.get('LabService')

/** What a run answers: every backend's run, their parity, and the server's source that ran. */
export type RunAnswer = RunResponse & { source: SourceRegion[] }

/**
 * The page's one way out: the lab server's API.
 *
 * `/api/info` describes the database, `/api/reset` puts the seed back, `/api/run` runs one scenario on the backends
 * and answers what each one did. In development the server is a middleware of the Vite server; built, it is
 * `wdc-persistence-lab-server`'s own HTTP server.
 */
export class LabService implements ServiceLike {
    public static readonly INSTANCE = new LabService()

    private __initialized = false

    public baseUrl = '/api'

    public get name(): string {
        return 'lab-service'
    }

    public get initialized(): boolean {
        return this.__initialized
    }

    public async postConstruct(): Promise<void> {
        this.__initialized = true
        LOG.info('Initialized')
    }

    public async preDestroy(): Promise<void> {
        this.__initialized = false
    }

    public async fetchInfo(): Promise<ServerInfo> {
        return this.answer(await fetch(`${this.baseUrl}/info`))
    }

    public async reset(): Promise<void> {
        const response = await fetch(`${this.baseUrl}/reset`, { method: 'POST' })
        if (!response.ok) {
            throw new Error(await messageOf(response))
        }
    }

    public async run(request: RunRequest): Promise<RunAnswer> {
        return this.answer(
            await fetch(`${this.baseUrl}/run`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(request)
            })
        )
    }

    private async answer<T>(response: Response): Promise<T> {
        if (!response.ok) {
            throw new Error(await messageOf(response))
        }
        return (await response.json()) as T
    }
}

async function messageOf(response: Response): Promise<string> {
    try {
        const body = (await response.json()) as { message?: string }
        return body.message ?? `${response.status} ${response.statusText}`
    } catch {
        return `${response.status} ${response.statusText}`
    }
}
