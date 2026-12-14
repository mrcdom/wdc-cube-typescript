import type { IncomingMessage, ServerResponse } from 'node:http'

import type { LabBackend } from 'wdc-persistence-lab-backend'
import type { LabOperation } from 'wdc-persistence-lab-model'

const OPERATIONS: readonly LabOperation[] = ['info', 'reset', 'run']

/**
 * The lab's back end over HTTP: `POST /<operation>` with the body as JSON text, answered with JSON text — what the
 * worker does with messages in the page. A refusal or a failure answers 400 or 500 with `{ message }`.
 */
export function labMiddleware(backend: LabBackend) {
    return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
        const operation = (req.url ?? '').replace(/^\//, '').split('?')[0] as LabOperation
        if (req.method !== 'POST' || !OPERATIONS.includes(operation)) {
            next()
            return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            backend.handle(operation, Buffer.concat(chunks).toString('utf8')).then(
                (answer) => {
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(answer)
                },
                (caught: unknown) => {
                    res.writeHead(500, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ message: caught instanceof Error ? caught.message : String(caught) }))
                }
            )
        })
    }
}
