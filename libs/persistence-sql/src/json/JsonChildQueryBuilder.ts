/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Condition } from '../sql/Field.js'
import type { Select } from '../sql/Statement.js'
import type { QueryAmbient } from 'wdc-persistence-domain'

import type { QueryContext } from './QueryContext.js'

/**
 * WHERE clause builder for child queries (1:N and 1:1 relations).
 *
 * Gives access to the parent table ({@link parent}) and to the child table ({@link child}) so that the caller
 * defines the correlation condition: `cq.where(cq.child.PURCHASE_ID.eq(cq.parent.ID))`.
 *
 * When the parent projection bean holds a collection with criteria (`HasCriteria`, as `ProjectionList`), the embedded
 * criteria is propagated via {@link criteria} / {@link criteriaAs} so that the child where clause can apply it to the
 * child query.
 *
 * @typeParam S type of the parent table (e.g. EnPurchase)
 * @typeParam C type of the child table (e.g. EnPurchaseitem)
 */
export class JsonChildQueryBuilder<S, C> {
    /** @internal */
    childTableRef: C | undefined
    /** @internal */
    dslRef: Select | undefined
    /** @internal */
    criteriaRef: unknown = null

    /** @internal Only the builder instantiates it. */
    constructor(
        readonly ctx: QueryContext,
        readonly superTable: S
    ) {}

    /** The child query being built. */
    dsl(): Select {
        return this.dslRef as Select
    }

    /** Adds conditions to the child query (joined by `AND`), answering it for more. */
    where(...conditions: (Condition | null | undefined)[]): Select {
        return this.dsl().where(...conditions)
    }

    /** The parent table instance (the row the child is correlated with) — short for {@link getSuperTable}. */
    get parent(): S {
        return this.superTable
    }

    /** The child table instance, with the alias of this subquery — short for {@link getChildTable}. */
    get child(): C {
        return this.childTableRef as C
    }

    /** The parent table instance (the row the child is correlated with). */
    getSuperTable(): S {
        return this.superTable
    }

    /** The child table instance, with the alias of this subquery. */
    getChildTable(): C {
        return this.childTableRef as C
    }

    /** Criteria propagated from a `HasCriteria` collection, or `null` if no criteria was supplied. */
    get criteria(): unknown {
        return this.criteriaRef
    }

    /** Same as {@link criteria}. */
    getCriteria(): unknown {
        return this.criteriaRef
    }

    /**
     * The criteria, checked to be an instance of the given class.
     *
     * @throws TypeError if the criteria is not of the requested type
     */
    criteriaAs<X>(type: abstract new (...args: never[]) => X): X {
        if (!(this.criteriaRef instanceof type)) {
            throw new TypeError(`the criteria is not a ${type.name}`)
        }
        return this.criteriaRef
    }

    /**
     * The ambient values of the query (language, reference day…), for conditions that depend on them.
     *
     * @throws Error when the query was asked without them
     */
    get ambient(): QueryAmbient {
        return this.ctx.ambient
    }

    /** A name unique in the statement. */
    uniqueName(name: string): string {
        return this.ctx.alias(name)
    }
}
