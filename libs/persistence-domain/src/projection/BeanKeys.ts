/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * The names of the properties of the bean `B` that hold a `V` (optional or not, `null` allowed) — what a mapping's
 * field shorthand accepts (`addI64('id', column)`: `id` must be a `number` property of the bean), so the getter and the
 * setter it derives (`(b) => b.id`, `(b, v) => (b.id = v)`) are type-checked as the written ones would be.
 */
export type BeanKeys<B, V> = {
    [K in keyof B]-?: [NonNullable<B[K]>] extends [V] ? ([V] extends [NonNullable<B[K]>] ? K : never) : never
}[keyof B] &
    string

/** @internal The getter of the bean property `name`. */
export function beanGetter<B, V>(name: string): (bean: B) => V | null | undefined {
    return (bean) => (bean as Record<string, V | null | undefined>)[name]
}

/** @internal The setter of the bean property `name`. */
export function beanSetter<B, V>(name: string): (bean: B, value: V) => void {
    return (bean, value) => {
        ;(bean as Record<string, V>)[name] = value
    }
}
