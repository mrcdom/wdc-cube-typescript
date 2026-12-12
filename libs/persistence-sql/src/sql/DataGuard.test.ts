import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'
import { ConstraintViolationException, InvalidRequestException } from 'wdc-persistence-domain'

import { DataGuard } from './DataGuard.js'
import type { SqlExecutor } from './Statement.js'

describe('DataGuard', () => {
    it('refuses values no column holds before running', async () => {
        const ran: string[] = []
        const guarded = DataGuard.wrap({
            async query(sql) {
                ran.push(sql)
                return { rows: [] }
            }
        })
        await expect(guarded.query('x', [Number.NaN])).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(guarded.query('x', ['\uD800'])).rejects.toBeInstanceOf(InvalidRequestException)
        expect(ran).toEqual([])
    })

    it('turns the SQLSTATEs refused by the data into domain exceptions (on PGlite)', async () => {
        const db = new PGlite()
        try {
            const exec: SqlExecutor = DataGuard.wrap({
                async query(sql, params) {
                    const r = await db.query<Record<string, unknown>>(sql, params as unknown[])
                    return { rows: r.rows, rowCount: r.affectedRows }
                }
            })
            await db.exec('CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(3) NOT NULL)')
            await exec.query('INSERT INTO t VALUES ($1, $2)', [1, 'a'])
            await expect(exec.query('INSERT INTO t VALUES ($1, $2)', [1, 'b'])).rejects.toBeInstanceOf(
                ConstraintViolationException
            )
            await expect(exec.query('INSERT INTO t VALUES ($1, $2)', [2, null])).rejects.toBeInstanceOf(
                ConstraintViolationException
            )
            const tooLong = exec.query('INSERT INTO t VALUES ($1, $2)', [3, 'abcd'])
            await expect(tooLong).rejects.toBeInstanceOf(InvalidRequestException)
            await expect(tooLong).rejects.not.toBeInstanceOf(ConstraintViolationException)
            await expect(exec.query('SELECT * FROM nowhere', [])).rejects.not.toBeInstanceOf(InvalidRequestException)
        } finally {
            await db.close()
        }
    })
})
