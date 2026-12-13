import type { SourceRegion } from 'wdc-persistence-lab-model'

/**
 * The back end shows its own source: the page asks what produced an answer, and gets the code that did.
 *
 * A region is marked in a source file with `// #region name` and `// #endregion name`. The files come from whoever
 * bundles the back end — the worker hands them over as text (Vite's `import.meta.glob` with `?raw`), keyed by a path
 * that ends in `backend/src/…`.
 */

let regions = new Map<string, SourceRegion>()

/** Indexes the regions of the back end's source files: path → text. */
export function useSources(files: Readonly<Record<string, string>>): void {
    const index = new Map<string, SourceRegion>()
    for (const [path, text] of Object.entries(files)) {
        const at = path.lastIndexOf('backend/src/')
        const file = at >= 0 ? path.slice(at) : path
        const lines = text.split('\n')
        const open = new Map<string, number>()
        lines.forEach((line, i) => {
            const start = /\/\/ #region ([\w-]+)/.exec(line)
            if (start) open.set(start[1]!, i + 1)
            const end = /\/\/ #endregion ([\w-]+)/.exec(line)
            if (end && open.has(end[1]!)) {
                const from = open.get(end[1]!)!
                index.set(end[1]!, {
                    name: end[1]!,
                    file,
                    line: from + 1,
                    code: dedent(lines.slice(from, i).filter((l) => !/\/\/ #(end)?region /.test(l)))
                })
            }
        })
    }
    regions = index
}

function dedent(lines: string[]): string {
    const indents = lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length)
    const cut = indents.length ? Math.min(...indents) : 0
    return lines.map((l) => l.slice(cut)).join('\n')
}

export function readRegions(names: readonly string[]): SourceRegion[] {
    return names.map((name) => regions.get(name)).filter((r): r is SourceRegion => r !== undefined)
}
