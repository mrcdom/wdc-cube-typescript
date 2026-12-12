import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'
import { persistenceLab } from 'wdc-persistence-lab-server/vite'

export default defineConfig(({ mode }) => ({
    // The lab server answers /api inside the dev server: one command, and the queries run in this process — on an
    // embedded PGlite, or on the PostgreSQL that WDC_PG_URL names.
    plugins: [solid(), persistenceLab()],
    // wdc-cube's Logger enables debug/info when NODE_ENV === 'development'.
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    server: { port: 3005, open: true },
    build: { outDir: 'build', sourcemap: true }
}))
