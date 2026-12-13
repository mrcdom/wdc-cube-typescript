/// <reference lib="webworker" />
import { createLabBackend, useSources } from 'wdc-persistence-lab-backend'
import type { LabCall, LabReply } from 'wdc-persistence-lab-model'

/**
 * The lab's back end, off the page's thread: PGlite (PostgreSQL in WebAssembly) and the memory backend, the
 * repositories over each, and the scenarios. The page sends a `LabCall` and gets a `LabReply` of the same id.
 */

// The back end shows the regions of its own source that ran: Vite hands its files over as text.
useSources(import.meta.glob<string>('../../../backend/src/**/*.ts', { query: '?raw', import: 'default', eager: true }))

const backend = createLabBackend()
const scope = self as unknown as DedicatedWorkerGlobalScope

scope.addEventListener('message', (event: MessageEvent<LabCall>) => {
    const { id, operation, body } = event.data
    backend.handle(operation, body).then(
        (answer) => scope.postMessage({ id, ok: true, body: answer } satisfies LabReply),
        (caught: unknown) =>
            scope.postMessage({
                id,
                ok: false,
                message: caught instanceof Error ? caught.message : String(caught)
            } satisfies LabReply)
    )
})
