#!/usr/bin/env node
/// <reference types="node" />
/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// wdc-sql-tables: the Table classes of a schema, written into a folder from the database's catalog. Run it again
// after a migration: it rewrites the files it wrote, and deletes those of the tables gone.

import { mkdir, readdir, readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { GENERATED_HEADER, generateTables } from '../codegen/generateTables.js'

const USAGE = `Usage: wdc-sql-tables --url <postgres url> --out <folder> [--schema <name>] [--import <module>]
                      [--qualify | --no-qualify]

Writes a Table class a table of the schema (public by default) into the folder, with an index.ts.
  --url      the database, as pg takes it (postgres://user:password@host:5432/db); else $DATABASE_URL
  --out      the folder of the classes
  --schema   the schema to read (public)
  --import   the module the classes import Table and Sequence from (wdc-persistence-sql)
  --qualify  the classes name the schema; the default for any schema but public`

async function main(): Promise<number> {
    const { values } = parseArgs({
        options: {
            url: { type: 'string' },
            out: { type: 'string' },
            schema: { type: 'string' },
            import: { type: 'string' },
            qualify: { type: 'boolean' },
            'no-qualify': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' }
        }
    })
    const url = values.url ?? process.env['DATABASE_URL']
    if (values.help === true || url === undefined || values.out === undefined) {
        process.stderr.write(USAGE + '\n')
        return values.help === true ? 0 : 2
    }
    let pg: typeof import('pg')
    try {
        pg = (await import('pg')).default as unknown as typeof import('pg')
    } catch {
        process.stderr.write('wdc-sql-tables needs the pg driver: npm install --save-dev pg\n')
        return 1
    }
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    let files
    try {
        files = await generateTables(
            { query: (sql, params) => client.query(sql, params as unknown[]) },
            {
                ...(values.schema === undefined ? {} : { schema: values.schema }),
                ...(values.import === undefined ? {} : { importFrom: values.import }),
                ...(values.qualify === true
                    ? { qualify: true }
                    : values['no-qualify'] === true
                      ? { qualify: false }
                      : {})
            }
        )
    } finally {
        await client.end()
    }
    const out = values.out
    await mkdir(out, { recursive: true })
    const written = new Set(files.map((f) => f.path))
    let changed = 0
    for (const file of files) {
        const path = join(out, file.path)
        const before = await readFile(path, 'utf8').catch(() => undefined)
        if (before === file.source) continue
        if (before !== undefined && !before.startsWith(GENERATED_HEADER)) {
            process.stderr.write(`wdc-sql-tables: ${path} was not written by it; left as it is\n`)
            continue
        }
        await writeFile(path, file.source)
        changed++
    }
    // the files of the tables gone: only those it wrote
    let removed = 0
    for (const name of await readdir(out)) {
        if (!name.endsWith('.ts') || written.has(name)) continue
        const path = join(out, name)
        if ((await readFile(path, 'utf8')).startsWith(GENERATED_HEADER)) {
            await unlink(path)
            removed++
        }
    }
    const tables = files.length - 1
    process.stdout.write(`wdc-sql-tables: ${tables} tables in ${out}; ${changed} written, ${removed} deleted\n`)
    return 0
}

main().then(
    (code) => (process.exitCode = code),
    (error: unknown) => {
        process.stderr.write(`wdc-sql-tables: ${error instanceof Error ? error.message : String(error)}\n`)
        process.exitCode = 1
    }
)
