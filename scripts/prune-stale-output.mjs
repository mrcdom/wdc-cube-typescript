/**
 * Removes from each library's `lib/` what no source emits any more.
 *
 * `tsc -b` writes the outputs of the sources that exist and never deletes the
 * ones whose source is gone: after `CubeBuilder.ts` was removed for 2.0.0, a
 * checkout compiled before still had `lib/impl/CubeBuilder.js`, and `files:
 * ["lib"]` would have packed it. The index no longer exports it, so nothing
 * sees it, but the tarball would carry a removed API. CI publishes from a fresh
 * checkout; a pack made on a working copy (the README's "Trying a version that
 * is not published") does not.
 *
 * For every library compiled by `tsc` into `lib/` from `src/`, a file of `lib/`
 * (`.js`, `.d.ts` and their maps) is stale when neither `src/<same>.ts` nor
 * `src/<same>.tsx` exists. Folders left empty go too. Run it before `tsc -b`
 * (the root `compile`, and each library's `prepack`); with a library's folder
 * as the argument it prunes only that one.
 */
import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { argv, stdout } from 'node:process'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const OUTPUT = /(\.d\.ts|\.js)(\.map)?$/

const libraries = argv[2]
    ? [resolve(argv[2])]
    : readdirSync(join(root, 'libs')).map((name) => join(root, 'libs', name))

const compiledByTsc = (dir) => {
    const config = join(dir, 'tsconfig.json')
    if (!existsSync(config) || !existsSync(join(dir, 'src')) || !existsSync(join(dir, 'lib'))) return false
    const text = readFileSync(config, 'utf8')
    return /"rootDir"\s*:\s*"(\.\/)?src"/.test(text) && /"outDir"\s*:\s*"(\.\/)?lib"/.test(text)
}

const removed = []

const prune = (dir, lib, src) => {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) {
            prune(path, lib, src)
            if (readdirSync(path).length === 0) rmdirSync(path)
            continue
        }
        if (!OUTPUT.test(name)) continue
        const stem = relative(lib, path).replace(OUTPUT, '')
        if (existsSync(join(src, stem + '.ts')) || existsSync(join(src, stem + '.tsx'))) continue
        unlinkSync(path)
        removed.push(relative(root, path))
    }
}

for (const dir of libraries) {
    if (!compiledByTsc(dir)) continue
    prune(join(dir, 'lib'), join(dir, 'lib'), join(dir, 'src'))
}

if (removed.length) stdout.write(`prune-stale-output: removed ${removed.length} file(s) no source emits:\n  ${removed.join('\n  ')}\n`)
