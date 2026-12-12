/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * The kind of a value, by the suffix of the builder method that declares it (`addI64` → `'i64'`) — the names of the
 * SQL `JsonValueKinds`, so that a value list or a measure is declared with the same words on both backends.
 *
 * In memory a value is stored with its type, so the kind rarely changes anything: it only tells a measure over an
 * expression how to answer (`'dec'`: the exact decimal text, as SQL reads a `NUMERIC`).
 */
export type ValueKindName = 'i64' | 'i32' | 'f64' | 'dec' | 'str' | 'bit' | 'odt' | 'ldt' | 'date' | 'bin' | 'json'
