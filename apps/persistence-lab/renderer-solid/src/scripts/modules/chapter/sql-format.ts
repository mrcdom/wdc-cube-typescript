/**
 * Breaks a statement the libraries rendered on one line before its main clauses, puts a subquery of the select list on
 * a line of its own, puts each column of a JSON row (`(SELECT to_json(r) FROM (SELECT a AS "x", …) AS r)`) on a line of
 * its own, and indents what a parenthesis opens — enough to read it, not a pretty-printer. Quoted names and text are
 * left alone.
 */
const CLAUSES =
    /^(SELECT|FROM|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|OFFSET|LEFT JOIN LATERAL|LEFT JOIN|JOIN|UNION ALL|UNION|VALUES|SET|RETURNING|INSERT INTO|UPDATE|DELETE FROM|WITH)\b/

/** Where the columns of a JSON row begin: the keys are their aliases. */
const JSON_ROW = '(SELECT to_json(r) FROM (SELECT '

export function formatSql(sql: string): string {
    let out = ''
    let depth = 0
    // the depths whose commas separate the columns of a JSON row
    const rows: number[] = []
    let i = 0
    const indent = () => '\n' + '  '.repeat(depth)
    while (i < sql.length) {
        if (sql.startsWith(JSON_ROW, i)) {
            depth += 2
            rows.push(depth)
            out += JSON_ROW.trimEnd() + indent()
            i += JSON_ROW.length
            continue
        }
        const ch = sql[i]!
        if (ch === '"' || ch === "'") {
            const end = closing(sql, i, ch)
            out += sql.slice(i, end)
            i = end
            continue
        }
        if (ch === '(') {
            depth++
            out += ch
            i++
            continue
        }
        if (ch === ')') {
            if (rows.at(-1) === depth) {
                rows.pop()
                depth--
                out += indent() + ch
                i++
                continue
            }
            depth = Math.max(0, depth - 1)
            out += ch
            i++
            continue
        }
        if (ch === ',' && rows.at(-1) === depth) {
            out += ',' + indent()
            i++
            while (sql[i] === ' ') i++
            continue
        }
        if (ch === ',' && depth === 0 && /^\s*\(SELECT\b/.test(sql.slice(i + 1))) {
            // A subquery in the select list (a count beside the rows, say) on a line of its own.
            out += ',\n  '
            i++
            while (sql[i] === ' ' || sql[i] === '\n') i++
            continue
        }
        if (ch === ' ' && i > 0) {
            const match = CLAUSES.exec(sql.slice(i + 1))
            if (match) {
                out += '\n' + '  '.repeat(depth)
                i++
                continue
            }
        }
        out += ch
        i++
    }
    return out
}

function closing(sql: string, start: number, quote: string): number {
    let i = start + 1
    while (i < sql.length) {
        if (sql[i] === quote) {
            if (sql[i + 1] === quote) {
                i += 2
                continue
            }
            return i + 1
        }
        i++
    }
    return sql.length
}
