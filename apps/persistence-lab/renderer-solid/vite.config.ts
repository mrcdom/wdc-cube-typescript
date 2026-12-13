import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'

export default defineConfig(({ mode }) => ({
    // Everything runs in the browser: the page starts a worker (src/scripts/lab.worker.ts) that holds PGlite. The
    // build is a static site.
    plugins: [solid()],
    // GitHub Pages serves the lab under the showcase's project site (`/<repo>/persistence-lab/`); the dev server and
    // anywhere else serve it at the root. So the base is an input, as in the showcase.
    base: process.env.PUBLIC_BASE_PATH ?? '/',
    // PGlite loads its WebAssembly and data files by URL, relative to its own module: pre-bundling would move it away
    // from them.
    optimizeDeps: { exclude: ['@electric-sql/pglite'] },
    worker: { format: 'es' },
    // wdc-cube's Logger enables debug/info when NODE_ENV === 'development'.
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    server: { port: 3005, open: true },
    build: { outDir: 'build', sourcemap: true }
}))
