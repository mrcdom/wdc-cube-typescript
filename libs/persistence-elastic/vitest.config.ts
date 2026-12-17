import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts'],
        // Against a server just started, creating an index and the first searches take seconds: past vitest's 5 s
        // default, a test that times out keeps sending requests into the next one.
        testTimeout: 30_000
    }
})
