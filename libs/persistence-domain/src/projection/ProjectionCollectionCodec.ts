/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { CriterionCodec, type JsonObject, type JsonValue } from '../criteria/CriterionCodec.js'
import { InvalidRequestException } from '../exception/BusinessException.js'
import { hasCriteria, hasSlice } from './HasSlice.js'
import { ProjectionList } from './ProjectionList.js'

/** Writes the shape of a collection item. */
export type ShapeWriter<E> = (item: E) => JsonValue
/** Reads the shape of a collection item. */
export type ShapeReader<E> = (json: JsonValue) => E
/** Writes the embedded criteria — the complete object. */
export type CriteriaWriter = (criteria: unknown) => JsonValue
/** Reads the embedded criteria — the complete object. */
export type CriteriaReader = (json: JsonValue) => unknown

/** The envelope of a projected collection on the wire. */
export interface ProjectionEnvelope {
    shape: JsonValue
    where?: JsonValue
    limit?: number
    offset?: number
}

/**
 * How a **projected collection** of a 1:N relation travels.
 *
 * A projection collection is not a list of results: it is **one** item shape plus what to do with the collection —
 * the criteria that filters it (`HasCriteria`) and the slice to apply (`HasSlice`). These three pieces must reach the
 * other side, or the collection comes back whole and unordered.
 *
 * **The wire shape alone tells a projection from a result.** The projection is an object; the result is the usual
 * array:
 *
 * ```
 * // projection (client → server)
 * "items": { "shape": {…one item…}, "where": {…criteria…}, "limit": 5, "offset": 0 }
 *
 * // result (server → client) — plain array
 * "items": [ {…}, {…}, {…} ]
 * ```
 *
 * The reader decides by the token: an object is a projection, an array is a result. So the same `items` field serves
 * both directions without a second name, and the result keeps its plain array form.
 *
 * The embedded criteria uses the same expressive structure as the top-level criteria — it is the child entity's codec
 * that writes and reads it, through the callbacks. The two codecs cooperate: this one handles the collection envelope,
 * that one the criteria contents. Same wire format as the Java `ProjectionCollectionCodec`.
 */
export const ProjectionCollectionCodec = {
    /**
     * The projected collection as the envelope `{ shape, where?, limit?, offset? }`.
     *
     * Only the shape is mandatory — it is the first element of the collection. Criteria and slice are included when the
     * collection carries them; when absent, the key does not appear at all.
     *
     * @throws InvalidRequestException if the collection is empty (there is no shape to write)
     */
    encode<E>(
        collection: Iterable<E>,
        shapeWriter: ShapeWriter<E>,
        criteriaWriter?: CriteriaWriter | null
    ): ProjectionEnvelope {
        const first = collection[Symbol.iterator]().next()
        if (first.done) {
            throw new InvalidRequestException('a projected collection needs one item: its shape')
        }
        const envelope: ProjectionEnvelope = { shape: shapeWriter(first.value) }
        if (hasCriteria(collection) && collection.criteria != null && criteriaWriter != null) {
            envelope.where = criteriaWriter(collection.criteria)
        }
        if (hasSlice(collection)) {
            if (collection.limit != null) {
                envelope.limit = collection.limit
            }
            if (collection.offset != null) {
                envelope.offset = collection.offset
            }
        }
        return envelope
    },

    /** Writes the envelope under `name` into `out` (see {@link ProjectionCollectionCodec.encode}). */
    write<E>(
        out: JsonObject,
        name: string,
        collection: Iterable<E>,
        shapeWriter: ShapeWriter<E>,
        criteriaWriter?: CriteriaWriter | null
    ): void {
        out[name] = ProjectionCollectionCodec.encode(collection, shapeWriter, criteriaWriter) as unknown as JsonValue
    },

    /** Whether the field's value is a projected collection (object) rather than a list of results (array). */
    isProjectionEnvelope(json: JsonValue | undefined): boolean {
        return typeof json === 'object' && json !== null && !Array.isArray(json)
    },

    /**
     * Reads the envelope and returns the ready projection collection — shape, criteria and slice rehydrated. Unknown
     * keys are skipped.
     *
     * @throws InvalidRequestException if the value is not an envelope, has no `shape`, or if `limit` or `offset` is not
     *         a non-negative JSON integer — negative, it reached the database as a `FETCH -1`
     */
    read<E>(
        json: JsonValue | undefined,
        shapeReader: ShapeReader<E>,
        criteriaReader: CriteriaReader
    ): ProjectionList<E> {
        if (!ProjectionCollectionCodec.isProjectionEnvelope(json)) {
            throw new InvalidRequestException(
                'a projected collection must be an object { shape, where?, limit?, offset? }'
            )
        }
        let shape: E | undefined
        let hasShape = false
        let criteria: unknown = null
        let limit: number | undefined
        let offset: number | undefined
        for (const [key, value] of Object.entries(json as { [key: string]: JsonValue })) {
            switch (key) {
                case 'shape':
                    shape = shapeReader(value)
                    hasShape = true
                    break
                case 'where':
                    criteria = criteriaReader(value)
                    break
                case 'limit':
                    limit = CriterionCodec.readSliceNumber(value, 'limit')
                    break
                case 'offset':
                    offset = CriterionCodec.readSliceNumber(value, 'offset')
                    break
                default:
                // Unknown key: skipped.
            }
        }
        if (!hasShape) {
            throw new InvalidRequestException("a projected collection needs its 'shape'")
        }
        return new ProjectionList<E>(shape as E, criteria).withLimit(limit).withOffset(offset)
    }
} as const
