/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * The ambient values of a query: what a static mapping needs to build its expressions and that changes from one
 * request to the next — the language of a translatable column, the reference day of a derived field, the tenant, the
 * request's database (in memory)…
 *
 * Empty here; an application declares its own **once**, by augmenting this interface, and both backends see it: the
 * SQL `JsonQueryBuilder` and the memory `MemoryQueryBuilder` take the values with each query (`{ ambient }`) and give
 * them to the mapping's callbacks as `ctx.ambient`.
 *
 * ```ts
 * declare module 'wdc-persistence-domain' {
 *     interface QueryAmbient {
 *         readonly locale: 'en-US' | 'pt-BR'
 *         readonly day: string
 *     }
 * }
 * ```
 */
// oxlint-disable-next-line typescript/no-empty-object-type -- an interface to be augmented by the application
export interface QueryAmbient {}
