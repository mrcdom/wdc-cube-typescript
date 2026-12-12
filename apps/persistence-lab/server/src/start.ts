import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'

import { createLabHandler } from './http.js'

/**
 * The lab without Vite: the API, and the renderer's build as static files.
 *
 * ```bash
 * pnpm --filter wdc-persistence-lab-renderer-solid build
 * node apps/persistence-lab/server/lib/start.js [port] [static dir]
 * ```
 */

const port = Number(process.argv[2] ?? process.env.PORT ?? 3010)
const root = process.argv[3]

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.map': 'application/json'
}

const api = createLabHandler()

createServer((req, res) => {
    api(req, res, () => {
        if (!root) {
            res.writeHead(404).end()
            return
        }
        const path = normalize(new URL(req.url ?? '/', 'http://lab').pathname).replace(/^(\.\.[/\\])+/, '')
        const file = join(root, path)
        void stat(file)
            .then((info) => (info.isFile() ? file : join(root, 'index.html')))
            .catch(() => join(root, 'index.html'))
            .then((served) => {
                res.writeHead(200, { 'content-type': TYPES[extname(served)] ?? 'application/octet-stream' })
                createReadStream(served).pipe(res)
            })
    })
}).listen(port, () => {
    console.log(`persistence lab on http://localhost:${port}`)
})
