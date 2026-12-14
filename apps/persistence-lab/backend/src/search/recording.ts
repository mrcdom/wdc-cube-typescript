import type { EsExecutor } from 'wdc-persistence-elastic'

import { Recorder } from '../recorder.js'

// #region recording-executor
/**
 * Every request the search index receives goes to the current run's recording, as the SQL statements do: the
 * method and the index, and the body the library built.
 */
export function recordingExecutor(inner: EsExecutor): EsExecutor {
    const record = async <T>(command: string, body: unknown, run: () => Promise<T>, rows: (r: T) => number | null) => {
        const started = performance.now()
        const sql = JSON.stringify(body, null, 2)
        try {
            const result = await run()
            Recorder.statement({ command, sql, params: [], rows: rows(result), ms: performance.now() - started })
            return result
        } catch (caught) {
            Recorder.statement({
                command,
                sql,
                params: [],
                rows: null,
                ms: performance.now() - started,
                error: caught instanceof Error ? caught.message : String(caught)
            })
            throw caught
        }
    }
    const one = () => 1
    const out: EsExecutor = {
        search: (request) => {
            const { index, pit, ...body } = request
            const target = pit ? 'search (point in time)' : `search ${index}`
            return record(
                target,
                pit ? { ...body, pit } : body,
                () => inner.search(request),
                (r) => r.hits.hits.length
            )
        }
    }
    const i = inner
    return {
        ...out,
        ...(i.openPointInTime && {
            openPointInTime: (index: string, keepAlive: string) =>
                record(
                    `open point in time ${index}`,
                    { keep_alive: keepAlive },
                    () => i.openPointInTime!(index, keepAlive),
                    () => null
                )
        }),
        ...(i.closePointInTime && {
            closePointInTime: (id: string) =>
                record(
                    'close point in time',
                    { id },
                    () => i.closePointInTime!(id),
                    () => null
                )
        }),
        ...(i.index && {
            index: (r) => record(`${r.opType} ${r.index}/${r.id}`, r.document, () => i.index!(r), one)
        }),
        ...(i.update && {
            update: (r) =>
                record(
                    `update ${r.index}/${r.id}`,
                    r.ifVersion
                        ? { doc: r.doc, if_seq_no: r.ifVersion.seqNo, if_primary_term: r.ifVersion.primaryTerm }
                        : { doc: r.doc },
                    () => i.update!(r),
                    (w) => (w.result === 'noop' ? 0 : 1)
                )
        }),
        ...(i.delete && { delete: (r) => record(`delete ${r.index}/${r.id}`, {}, () => i.delete!(r), one) }),
        ...(i.deleteByQuery && {
            deleteByQuery: (r) =>
                record(
                    `delete by query ${r.index}`,
                    { query: r.query },
                    () => i.deleteByQuery!(r),
                    (n) => n
                )
        }),
        ...(i.bulk && {
            bulk: (operations, refresh) =>
                record(
                    `bulk (${operations.length} operations)`,
                    operations
                        .slice(0, 3)
                        .map((o) => ({ [o.action]: { _index: o.index, _id: o.id }, doc: o.document })),
                    () => i.bulk!(operations, refresh),
                    (items) => items.length
                )
        }),
        ...(i.createIndex && {
            createIndex: (r) =>
                record(
                    `create index ${r.index}`,
                    { settings: r.settings, mappings: r.mappings },
                    () => i.createIndex!(r),
                    one
                )
        }),
        ...(i.getMapping && { getMapping: (index: string) => i.getMapping!(index) })
    }
}
// #endregion recording-executor
