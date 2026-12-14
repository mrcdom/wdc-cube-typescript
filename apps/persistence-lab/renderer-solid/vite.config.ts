import { defineConfig, type Plugin } from 'vite'
import solid from '@solidjs/vite-plugin'

/**
 * The Docker mode (`vite --mode docker`): the dev server runs the lab's back end itself, on Node, over the PostgreSQL
 * and the Elasticsearch of `docker-compose.yml`, and answers the page's calls at `/lab/<operation>`. One process, as in
 * the page's mode, where a worker holds the back end.
 */
function labServer(): Plugin {
    return {
        name: 'wdc-persistence-lab-server',
        async configureServer(server) {
            const { createLabBackend } = await import('wdc-persistence-lab-backend')
            const { labMiddleware, openServerDatabase, useSourcesFromDisk } = await import('wdc-persistence-lab-server')
            useSourcesFromDisk()
            const backend = createLabBackend(() =>
                openServerDatabase({ pgUrl: process.env.LAB_PG_URL, esUrl: process.env.LAB_ES_URL })
            )
            server.middlewares.use('/lab', labMiddleware(backend))
        }
    }
}

export default defineConfig(({ mode }) => {
    const docker = mode === 'docker'
    return {
        // In the page's mode everything runs in the browser: the page starts a worker (src/scripts/lab.worker.ts) that
        // holds PGlite and Orama, and the build is a static site.
        plugins: docker ? [solid(), labServer()] : [solid()],
        // GitHub Pages serves the lab under the showcase's project site (`/<repo>/persistence-lab/`); the dev server
        // and anywhere else serve it at the root. So the base is an input, as in the showcase.
        base: process.env.PUBLIC_BASE_PATH ?? '/',
        // PGlite loads its WebAssembly and data files by URL, relative to its own module: pre-bundling would move it
        // away from them.
        optimizeDeps: { exclude: ['@electric-sql/pglite'] },
        worker: { format: 'es' },
        define: {
            // wdc-cube's Logger enables debug/info when NODE_ENV === 'development'.
            'process.env.NODE_ENV': JSON.stringify(docker ? 'development' : mode),
            // Where the page sends its calls: the worker, or the dev server of the Docker mode.
            'import.meta.env.VITE_LAB_BACKEND': JSON.stringify(docker ? 'http' : 'worker')
        },
        server: { port: 3005, open: true },
        build: { outDir: 'build', sourcemap: true }
    }
})
