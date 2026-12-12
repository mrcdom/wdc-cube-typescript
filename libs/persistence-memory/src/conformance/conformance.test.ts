import { describe, it } from 'vitest'

import { createMemoryStore } from '../__tests__/memoryStore.js'
import { storeConformance } from './index.js'

describe('store conformance — memory backend', () => {
    for (const check of storeConformance(() => createMemoryStore().store)) {
        it(check.name, () => check.run())
    }
})
