import { type JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import type { ViewProps } from 'wdc-cube-solid'
import { ChapterCardScope, OverviewScope, OverviewTrackScope } from 'wdc-persistence-lab-presentation/overview'

import { Glyph } from '../glyph'
import Css from './overview.module.scss'

export function OverviewView(props: ViewProps<OverviewScope>): JSX.Element {
    return (
        <div class={Css.page}>
            <section class={Css.hero}>
                <h1>The persistence libraries, running</h1>
                <Show
                    when={props.scope.database !== 'PostgreSQL'}
                    fallback={
                        <p>
                            Every page of this lab runs real queries, on the servers of the Docker mode: PostgreSQL (
                            {props.scope.version}) with transactions from <code>wdc-persistence-node</code>, and
                            Elasticsearch ({props.scope.searchVersion}) read by <code>wdc-persistence-elastic</code>. A
                            scenario is written once, against the repository contracts. The page shows the answer, the
                            statements and requests the servers received, and the code that ran.
                        </p>
                    }
                >
                    <p>
                        Every page of this lab runs real queries, here in your browser: a Web Worker holds a PostgreSQL
                        compiled to WebAssembly ({props.scope.database || 'PGlite'}) and an Orama search index beside
                        it. A scenario is written once, against the repository contracts, and runs on{' '}
                        <code>wdc-persistence-sql</code>, with transactions from <code>wdc-persistence-pglite</code>,
                        and on <code>wdc-persistence-elastic</code> over <code>wdc-persistence-orama</code>. The page
                        shows the answer, the statements and requests the index received, and the code that ran.
                    </p>
                </Show>
                <p class={Css.muted}>
                    The tables are not a system: each column is there because it shows a feature. Writes are rolled back
                    at the end of their scenario, so the seed is always what you read.
                </p>
            </section>

            <Show when={props.scope.error}>
                <p class={Css.error}>{props.scope.error}</p>
            </Show>

            <For each={props.scope.tracks}>
                {(track, index) => (
                    <Track
                        scope={track}
                        loading={props.scope.loading}
                        kind={index() === 0 ? 'Table' : 'Index'}
                        onRefresh={index() === 0 ? () => props.scope.onRefresh() : undefined}
                    />
                )}
            </For>
        </div>
    )
}

/** A track: what it is, the tables or indexes it reads, and its chapters. */
function Track(props: {
    scope: OverviewTrackScope
    loading: boolean
    kind: 'Table' | 'Index'
    onRefresh?: () => void
}): JSX.Element {
    return (
        <section class={Css.section}>
            <div class={Css.sectionHead}>
                <h2>{props.scope.title}</h2>
                <Show when={props.onRefresh}>
                    {(onRefresh) => (
                        <button class={Css.ghost} onClick={() => onRefresh()()}>
                            <Glyph name="reset" size={14} /> Count again
                        </button>
                    )}
                </Show>
            </div>
            <p class={Css.trackSummary}>{props.scope.summary}</p>
            <div class={Css.trackLibraries}>
                <For each={props.scope.libraries}>{(library) => <span class={Css.chip}>{library}</span>}</For>
            </div>
            <table class={Css.tables}>
                <thead>
                    <tr>
                        <th>{props.kind}</th>
                        <th class={Css.number}>Rows</th>
                        <th>What it is there to show</th>
                    </tr>
                </thead>
                <tbody>
                    <Show
                        when={!props.loading || props.scope.tables.length > 0}
                        fallback={
                            <tr>
                                <td colspan={3} class={Css.muted}>
                                    Opening the database and loading the seed…
                                </td>
                            </tr>
                        }
                    >
                        <For each={props.scope.tables}>
                            {(table) => (
                                <tr>
                                    <td>
                                        <code>{table.name}</code>
                                    </td>
                                    <td class={Css.number}>
                                        <Show
                                            when={table.rows !== undefined}
                                            fallback={<span class={Css.muted}>on first use</span>}
                                        >
                                            {table.rows}
                                        </Show>
                                    </td>
                                    <td class={Css.muted}>{table.purpose}</td>
                                </tr>
                            )}
                        </For>
                    </Show>
                </tbody>
            </table>
            <div class={Css.cards}>
                <For each={props.scope.chapters}>{(card) => <ChapterCard scope={card} />}</For>
            </div>
        </section>
    )
}

function ChapterCard(props: { scope: ChapterCardScope }): JSX.Element {
    return (
        <button class={Css.card} onClick={() => props.scope.onOpen()}>
            <span class={Css.cardTitle}>
                <Glyph name={props.scope.icon} />
                {props.scope.title}
            </span>
            <span class={Css.cardSummary}>{props.scope.summary}</span>
            <span class={Css.cardFoot}>
                <For each={props.scope.libraries}>{(library) => <span class={Css.chip}>{library}</span>}</For>
                <span class={Css.count}>
                    {props.scope.scenarios} scenario{props.scope.scenarios === 1 ? '' : 's'}
                </span>
            </span>
        </button>
    )
}
