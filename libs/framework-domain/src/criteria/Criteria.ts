/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Criterion } from './Criterion.js'

/**
 * Contract shared by every `XxxCriteria`: exposes the filterable fields as a list.
 *
 * It exists so that translating the criteria into a condition is written **once**. Without it, each entity needs one
 * `if` per field, and every new operator means rewriting that block in every entity. With the list, the core walks
 * the provided fields and all that is left for each entity is to say which column matches each name.
 *
 * The order is the declaration order in the criteria, and it is the order in which the conditions enter the `AND` —
 * hence predictable in the generated SQL.
 */
export interface Criteria {
    /**
     * The fields that were actually instantiated.
     *
     * A field is only created when someone asks for it, so this list holds the touched ones — set or not. Telling
     * "touched" from "filters" is done with {@link Criterion.isSet}, and is the translator's responsibility.
     */
    criterions(): readonly Criterion<unknown, unknown>[]

    /**
     * The alternative groups: the criteria matches when its own fields match **and** at least one group matches.
     *
     * The fields of a criteria always join with `AND`, and `or()` only joins the requests of a single field. A
     * disjunction across fields — "my purchases, or the ones of my store" — needs groups: each one is a criteria of the
     * same entity, with its fields in `AND`, and the groups join with `OR`. A group may have groups of its own. An empty
     * list means no alternative; a group with no field set matches every row.
     *
     * Only the filter fields of a group count: its projection and its ordering are ignored, since the query has one of
     * each, and they belong to the outer criteria.
     *
     * **The groups are for code on the server** — the data policy uses them to restrict the rows a role reaches — and
     * do not travel: the codecs refuse them on both sides of the wire (`CriterionCodec.refuseAnyOf`). A disjunction
     * chosen by the client would be any tree of `OR`s over any columns; what a client needs, a term searched in several
     * columns, is a criteria field of its own, translated by the repository.
     */
    anyOf(): readonly Criteria[]
}
