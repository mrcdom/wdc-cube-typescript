import { createLabHandler } from './http.js'

/**
 * Mounts the lab's API on Vite's dev server: one `pnpm start`, one process, one port.
 *
 * Typed structurally rather than against `vite`, so this package does not depend on it.
 */
export function persistenceLab(): {
    name: string
    configureServer(server: { middlewares: { use(handler: ReturnType<typeof createLabHandler>): void } }): void
} {
    return {
        name: 'persistence-lab-api',
        configureServer(server) {
            server.middlewares.use(createLabHandler())
        }
    }
}
