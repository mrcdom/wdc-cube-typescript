import { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PgliteTransactionService } from './PgliteTransactionService.js'
import { PreparedPgliteSession } from './PreparedPgliteSession.js'

// a database of its own per test: the prepared statements of one do not meet the next
let db: PGlite
beforeEach(async () => {
    db = new PGlite()
    await db.exec('CREATE TABLE pet (name text PRIMARY KEY)')
})
afterEach(() => db.close())

/** The statements prepared on the session. */
async function prepared(): Promise<string[]> {
    const { rows } = await db.query<{ statement: string }>('SELECT statement FROM pg_prepared_statements')
    return rows.map((r) => r.statement)
}

/** A database opened later: counts the openings, and fails the first `failures` of them. */
function later(failures = 0) {
    const opener = {
        calls: 0,
        open: async (): Promise<PGlite> => {
            opener.calls++
            await new Promise((resolve) => setTimeout(resolve, 5))
            if (opener.calls <= failures) throw new Error(`open failed (${opener.calls})`)
            return db
        }
    }
    return opener
}

const names = async (tx: PgliteTransactionService) =>
    (await tx.executor.query<{ name: string }>('SELECT name FROM pet WHERE name > $1 ORDER BY name', [''])).rows.map(
        (r) => r.name
    )

describe('PgliteTransactionService over a database opened later', () => {
    it('opens it on the first statement, once, and prepares the statements', async () => {
        const opener = later()
        const tx = new PgliteTransactionService(opener.open)
        expect(opener.calls).toBe(0)
        await tx.executor.query('INSERT INTO pet VALUES ($1)', ['Rex'])
        expect(await names(tx)).toEqual(['Rex'])
        expect(await names(tx)).toEqual(['Rex'])
        expect(opener.calls).toBe(1)
        expect((await prepared()).sort()).toEqual([
            'INSERT INTO pet VALUES ($1)',
            'SELECT name FROM pet WHERE name > $1 ORDER BY name'
        ])
    })

    it('shares one opening among the first uses that come together', async () => {
        const opener = later()
        const tx = new PgliteTransactionService(opener.open)
        const all = await Promise.all([names(tx), names(tx), tx.supports(() => names(tx)), names(tx)])
        expect(all).toEqual([[], [], [], []])
        expect(opener.calls).toBe(1)
    })

    it('throws a failure to open to the statement that asked, and opens again on the next one', async () => {
        const opener = later(1)
        const tx = new PgliteTransactionService(opener.open)
        // the service runs one flow at a time: the second statement, queued, asks after the failure, and opens again
        const first = await Promise.allSettled([names(tx), names(tx)])
        expect(first.map((r) => r.status)).toEqual(['rejected', 'fulfilled'])
        expect((first[0] as PromiseRejectedResult).reason).toEqual(new Error('open failed (1)'))
        expect(opener.calls).toBe(2)
        expect(await names(tx)).toEqual([])
        expect(opener.calls).toBe(2)
        // a transaction whose BEGIN could not run, as with any session
        const failing = new PgliteTransactionService(later(1).open)
        await expect(failing.required(() => names(failing))).rejects.toThrow('Failed to open the transaction')
        await failing.required(async () => expect(await names(failing)).toEqual([]))
    })

    it('runs transactions and exclusive flows over it as over the database', async () => {
        const tx = new PgliteTransactionService(later().open)
        const insert = (name: string) => tx.executor.query('INSERT INTO pet VALUES ($1)', [name])
        // the first statement of all is the BEGIN of a transaction
        await tx.required(async (ctx) => {
            await insert('Rex')
            ctx.setRollbackOnly()
        })
        await tx.exclusive(async () => {
            expect(await names(tx)).toEqual([])
            await tx.required(() => insert('Tom'))
        })
        await expect(tx.required(async () => (await insert('Bob'), Promise.reject(new Error('rule'))))).rejects.toThrow(
            'rule'
        )
        expect(await names(tx)).toEqual(['Tom'])
    })

    it('takes the promise of the database too; preparation off when asked', async () => {
        const tx = new PgliteTransactionService(Promise.resolve(db))
        expect(await names(tx)).toEqual([])
        expect(await prepared()).toHaveLength(1)
        await db.close()
        db = await PGlite.create()
        await db.exec('CREATE TABLE pet (name text PRIMARY KEY)')
        const off = new PgliteTransactionService(later().open, { preparedStatements: false })
        expect(await names(off)).toEqual([])
        expect(await prepared()).toEqual([])
        // a rejected promise cannot be opened again: its error, each time
        const rejected = new PgliteTransactionService(Promise.reject(new Error('gone')))
        await expect(names(rejected)).rejects.toThrow('gone')
        await expect(names(rejected)).rejects.toThrow('gone')
    })

    it('PreparedPgliteSession opens a function of the database once, and again after a failure', async () => {
        const opener = later(1)
        const session = new PreparedPgliteSession(opener.open)
        await expect(session.query('SELECT 1 AS one WHERE $1::int = 1', [1])).rejects.toThrow('open failed (1)')
        // together, the first uses after the failure share one opening
        const one = 'SELECT 1 AS one WHERE $1::int = 1'
        const rows = await Promise.all([session.query(one, [1]), session.query(one, [1]), session.query(one, [2])])
        expect(rows.map((r) => r.rows)).toEqual([[{ one: 1 }], [{ one: 1 }], []])
        expect(opener.calls).toBe(2)
    })
})
