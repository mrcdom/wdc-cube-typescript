import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts'],
        // Starting PGlite takes seconds, and more while other files run beside it (the generator's test compiles its
        // classes with tsc): past vitest's 5 s default, a test would fail on the time alone.
        testTimeout: 30_000
    }
})
