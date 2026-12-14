import type { SqlExecutor } from 'wdc-persistence-sql'

import type { DocQuery } from 'wdc-persistence-elastic'

import type { ProductDocument } from './products.js'

/**
 * From SQL to the index: the documents are written from the rows — the database keeps the products, the index is a
 * copy shaped for searching. Three statements read every product with its category, its tags and its notes; one
 * `bulk` writes them. A product changed later is written again by id (`reindexProducts`), after the commit of the
 * transaction that changed it.
 */

interface ProductRow {
    id: number | string
    sku: string
    name: string
    name_pt: string | null
    kind: string
    price: string
    rating: number | null
    active: boolean
    released_on: string | null
    category_id: number | string | null
    category: string | null
    category_pt: string | null
}

/** The rows of a statement, as the shape the statement selects. */
async function rowsOf<R>(sql: SqlExecutor, text: string, params: unknown[]): Promise<R[]> {
    return (await sql.query(text, params)).rows as unknown as R[]
}

// #region index-documents
/** Reads the products (all of them, or those of `ids`) with SQL and writes their documents. */
export async function indexProducts(
    sql: SqlExecutor,
    docs: DocQuery<ProductDocument>,
    ids?: readonly number[]
): Promise<number> {
    const only = ids ? 'WHERE p.id = ANY($1::bigint[])' : ''
    const params = ids ? [ids.map(String)] : []
    const products = await rowsOf<ProductRow>(
        sql,
        `SELECT p.id, p.sku, p.name, coalesce(p.name_pt, p.name) AS name_pt, p.kind, p.price::text AS price,
                p.rating, p.active, to_char(p.released_on, 'YYYY-MM-DD') AS released_on,
                p.category_id, c.name AS category, coalesce(c.name_pt, c.name) AS category_pt
           FROM product p LEFT JOIN category c ON c.id = p.category_id ${only} ORDER BY p.id`,
        params
    )
    const tags = await rowsOf<{ product_id: number | string; name: string }>(
        sql,
        `SELECT pt.product_id, t.name FROM product_tag pt JOIN tag t ON t.id = pt.tag_id
           ${ids ? 'WHERE pt.product_id = ANY($1::bigint[])' : ''} ORDER BY pt.product_id, t.name`,
        params
    )
    const notes = await rowsOf<{ product_id: number | string; pos: number; text: string; text_pt: string }>(
        sql,
        `SELECT product_id, pos, text, coalesce(text_pt, text) AS text_pt FROM product_note
           ${ids ? 'WHERE product_id = ANY($1::bigint[])' : ''} ORDER BY product_id, pos`,
        params
    )

    const byProduct = <R extends { product_id: number | string }>(rows: readonly R[]) => {
        const map = new Map<number, R[]>()
        for (const row of rows) {
            const id = Number(row.product_id)
            map.set(id, [...(map.get(id) ?? []), row])
        }
        return map
    }
    const tagsOf = byProduct(tags)
    const notesOf = byProduct(notes)

    const documents: ProductDocument[] = products.map((p) => {
        const id = Number(p.id)
        return {
            id,
            sku: p.sku,
            name: p.name,
            name_pt: p.name_pt ?? p.name,
            kind: p.kind,
            price: p.price,
            rating: p.rating,
            active: p.active,
            released_on: p.released_on,
            category_id: p.category_id == null ? null : Number(p.category_id),
            category: p.category,
            category_pt: p.category_pt,
            tags: (tagsOf.get(id) ?? []).map((t) => t.name),
            notes: (notesOf.get(id) ?? []).map((n) => ({ pos: n.pos, text: n.text, text_pt: n.text_pt }))
        }
    })
    if (documents.length === 0) return 0
    await docs.bulk(
        documents.map((bean) => ({ save: bean })),
        { refresh: 'wait_for' }
    )
    return documents.length
}
// #endregion index-documents
