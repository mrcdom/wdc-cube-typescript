/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

const CRITERIA = new WeakMap<object, unknown>()

/**
 * Attaches a criteria to the projection of a to-one relation (a bean field), the counterpart of what
 * {@link ProjectionList} does for a collection: the mapping of the relation applies the related entity's conditions
 * to the join, so that only parents whose related row matches are returned.
 *
 * The bean itself is returned unchanged (the criteria is kept aside, keyed by the object), so it stays a plain
 * projection bean for everything else.
 *
 * ```ts
 * new VisitCriteria().withProjection(
 *     new Visit().withPet(ProjectionValues.INSTANCE.filtered(new Pet().withId(pv.i64), new PetCriteria().withSpeciesId('dog')))
 * )
 * ```
 */
export function filteredBean<T extends object>(bean: T, criteria: unknown): T {
    CRITERIA.set(bean, criteria)
    return bean
}

/** The criteria attached to a projected bean by {@link filteredBean}, or `undefined`. */
export function criteriaOf(bean: unknown): unknown {
    return typeof bean === 'object' && bean !== null ? CRITERIA.get(bean) : undefined
}
