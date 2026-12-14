import { Logger, type ServiceLike } from 'wdc-cube'
import type {
    DatabaseInfo,
    LabCall,
    LabOperation,
    LabReply,
    RunRequest,
    RunResponse,
    SourceRegion
} from 'wdc-persistence-lab-model'

const LOG = Logger.get('LabService')

/** What a run answers: the run, and the back end's source that ran. */
export type RunAnswer = RunResponse & { source: SourceRegion[] }

/** Where the back end listens: a `Worker` fits it as it is. */
export interface LabPort {
    postMessage(call: LabCall): void
    addEventListener(type: 'message', listener: (event: { data: LabReply }) => void): void
}

/**
 * The page's one way out: the lab's back end, which runs in a Web Worker — PGlite, the repositories and the
 * scenarios.
 *
 * `info` describes the database, `reset` puts the seed back, `run` runs one scenario and answers what it did. Every
 * call crosses to the worker as JSON text and comes back as JSON text. The renderer creates the worker and
 * {@link connect}s it before the first call.
 */
export class LabService implements ServiceLike {
    public static readonly INSTANCE = new LabService()

    private __initialized = false
    private __port: LabPort | undefined
    private __next = 1
    private __engines: Promise<DatabaseInfo> | undefined
    private readonly __pending = new Map<number, { resolve(body: string): void; reject(error: Error): void }>()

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

    /** Sends the calls to `port` and takes its replies. */
    public connect(port: LabPort): void {
        this.__port = port
        port.addEventListener('message', ({ data }) => {
            const pending = this.__pending.get(data.id)
            if (!pending) return
            this.__pending.delete(data.id)
            if (data.ok) pending.resolve(data.body)
            else pending.reject(new Error(data.message))
        })
    }

    public async fetchInfo(): Promise<DatabaseInfo> {
        return JSON.parse(await this.call('info')) as DatabaseInfo
    }

    /** The databases the back end runs on, asked once: the engines do not change while the page is open. */
    public engines(): Promise<DatabaseInfo> {
        this.__engines ??= this.fetchInfo().catch((caught: unknown) => {
            this.__engines = undefined
            throw caught
        })
        return this.__engines
    }

    public async reset(): Promise<void> {
        await this.call('reset')
    }

    public async run(request: RunRequest): Promise<RunAnswer> {
        return JSON.parse(await this.call('run', JSON.stringify(request))) as RunAnswer
    }

    private call(operation: LabOperation, body = ''): Promise<string> {
        const port = this.__port
        if (!port) {
            return Promise.reject(new Error('The lab’s back end is not connected.'))
        }
        const id = this.__next++
        return new Promise<string>((resolve, reject) => {
            this.__pending.set(id, { resolve, reject })
            port.postMessage({ id, operation, body })
        })
    }
}
