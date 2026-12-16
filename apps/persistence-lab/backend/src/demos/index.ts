import type { Chapter } from '../lab.js'
import { aggregates, ambient, criteria, fields, joins, paging, projections, relations } from './reading.js'
import { dashboard } from './dashboard.js'
import { search, searchAggregates, searchPaging, searchRelations, searchWords, searchWrites } from './search.js'
import { sqlModel } from './sql.js'
import { transactions } from './transactions.js'
import { writes } from './writes.js'

/** Every chapter of the lab, by the name the page asks for. */
export const CHAPTERS: Readonly<Record<string, Chapter>> = {
    fields,
    projections,
    criteria,
    paging,
    relations,
    ambient,
    joins,
    aggregates,
    writes,
    transactions,
    sql: sqlModel,
    search,
    'search-words': searchWords,
    'search-paging': searchPaging,
    'search-relations': searchRelations,
    'search-aggregates': searchAggregates,
    'search-writes': searchWrites,
    dashboard
}
