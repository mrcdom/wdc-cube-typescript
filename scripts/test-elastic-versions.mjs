/**
 * Runs the suite of wdc-persistence-elastic against each Elasticsearch version it supports, one container at a time.
 *
 * `pnpm --filter wdc-persistence-elastic test:versions` starts each version in Docker on a port of its own, waits for
 * it, runs the whole suite with `WDC_ES_URL` pointing at it once per official client (9.x, and 8.19 with
 * `WDC_ES_CLIENT=8`), stops it, and prints one line per version and client. It fails when any run fails. The versions
 * are `ES_VERSIONS` below, or `WDC_ES_VERSIONS=9.2.0,9.5.7` to choose; `WDC_ES_CLIENTS=9` runs one client only.
 *
 * ## Why these versions
 *
 * The oldest release of 9.0 (the oldest the library declares), the versions of the clusters it runs against in
 * production today, and the newest. A version that passes here is a version the README may list as tested. The two
 * clients are the ends of the peer dependency (`>=8.19.0`): 8.19 is the one applications on 8.x still use.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ES_VERSIONS = ['9.0.8', '9.1.6', '9.2.0', '9.5.7']
const BASE_PORT = 59300
const READY_SECONDS = 240
const CLIENTS = ['9', '8']

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const versions = (process.env.WDC_ES_VERSIONS ?? ES_VERSIONS.join(','))
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
const clients = (process.env.WDC_ES_CLIENTS ?? CLIENTS.join(','))
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)

function docker(...args) {
    return execFileSync('docker', args, { encoding: 'utf8' }).trim()
}

async function ready(url) {
    const until = Date.now() + READY_SECONDS * 1000
    while (Date.now() < until) {
        try {
            const response = await fetch(url)
            if (response.ok) {
                const health = await fetch(`${url}/_cluster/health?wait_for_status=yellow&timeout=30s`)
                if (health.ok) return ((await response.json()).version ?? {}).number
            }
        } catch {
            // not listening yet
        }
        await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new Error(`${url} did not answer in ${READY_SECONDS} s`)
}

const results = []
for (const [i, version] of versions.entries()) {
    const name = `wdc-es-versions-${version}`
    const port = BASE_PORT + i
    const url = `http://localhost:${port}`
    console.log(`\n== Elasticsearch ${version} on ${url}`)
    try {
        docker(
            'run',
            '-d',
            '--rm',
            '--name',
            name,
            '-p',
            `${port}:9200`,
            '-e',
            'discovery.type=single-node',
            '-e',
            'xpack.security.enabled=false',
            '-e',
            'ES_JAVA_OPTS=-Xms1g -Xmx1g',
            `docker.elastic.co/elasticsearch/elasticsearch:${version}`
        )
        const answered = (await ready(url)) ?? version
        for (const client of clients) {
            const run = spawnSync('pnpm', ['--filter', 'wdc-persistence-elastic', 'test'], {
                cwd: root,
                env: { ...process.env, WDC_ES_URL: url, WDC_ES_CLIENT: client },
                encoding: 'utf8'
            })
            const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
            const tests = /Tests\s+(.+)$/m.exec(output)?.[1]?.trim() ?? 'no summary'
            if (run.status !== 0) process.stdout.write(output)
            results.push({ version: answered, client, ok: run.status === 0, tests })
        }
    } catch (error) {
        const tests = error instanceof Error ? error.message : String(error)
        results.push({ version, client: clients.join(', '), ok: false, tests })
    } finally {
        spawnSync('docker', ['stop', name], { stdio: 'ignore' })
    }
}

console.log('\n| Elasticsearch | client | result | tests |\n| --- | --- | --- | --- |')
for (const r of results) console.log(`| ${r.version} | ${r.client} | ${r.ok ? 'pass' : 'FAIL'} | ${r.tests} |`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
