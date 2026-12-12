import { readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { SourceRegion } from 'wdc-persistence-lab-model'

/**
 * The server shows its own source: the page asks what produced an answer, and gets the code that did.
 *
 * A region is marked in a source file with `// #region name` and `// #endregion name`. The files are read from
 * `src/`, next to the compiled `lib/` — the lab runs from the repository, where both are.
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

let index: Promise<Map<string, SourceRegion>> | undefined

async function files(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) out.push(...(await files(path)))
        else if (entry.name.endsWith('.ts')) out.push(path)
    }
    return out
}

async function build(): Promise<Map<string, SourceRegion>> {
    const regions = new Map<string, SourceRegion>()
    for (const file of await files(SRC)) {
        const lines = (await readFile(file, 'utf8')).split('\n')
        const open = new Map<string, number>()
        lines.forEach((line, i) => {
            const start = /\/\/ #region ([\w-]+)/.exec(line)
            if (start) open.set(start[1]!, i + 1)
            const end = /\/\/ #endregion ([\w-]+)/.exec(line)
            if (end && open.has(end[1]!)) {
                const from = open.get(end[1]!)!
                regions.set(end[1]!, {
                    name: end[1]!,
                    file: 'server/src/' + relative(SRC, file),
                    line: from + 1,
                    code: dedent(lines.slice(from, i).filter((l) => !/\/\/ #(end)?region /.test(l)))
                })
            }
        })
    }
    return regions
}

function dedent(lines: string[]): string {
    const indents = lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length)
    const cut = indents.length ? Math.min(...indents) : 0
    return lines.map((l) => l.slice(cut)).join('\n')
}

export async function readRegions(names: readonly string[]): Promise<SourceRegion[]> {
    index ??= build().catch(() => new Map())
    const regions = await index
    return names.map((name) => regions.get(name)).filter((r): r is SourceRegion => r !== undefined)
}
