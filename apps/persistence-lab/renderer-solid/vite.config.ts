import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'

export default defineConfig(({ mode }) => ({
    // Everything runs in the browser: the page starts a worker (src/scripts/lab.worker.ts) that holds PGlite and the
    // memory backend. The build is a static site.
    plugins: [solid()],
    // PGlite loads its WebAssembly and data files by URL, relative to its own module: pre-bundling would move it away
    // from them.
    optimizeDeps: { exclude: ['@electric-sql/pglite'] },
    worker: { format: 'es' },
    // wdc-cube's Logger enables debug/info when NODE_ENV === 'development'.
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    server: { port: 3005, open: true },
    build: { outDir: 'build', sourcemap: true }
}))
