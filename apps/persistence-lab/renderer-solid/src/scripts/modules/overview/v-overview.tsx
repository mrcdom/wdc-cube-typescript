import { type JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import type { ViewProps } from 'wdc-cube-solid'
import { ChapterCardScope, OverviewScope } from 'wdc-persistence-lab-presentation/overview'

import { Glyph } from '../glyph'
import Css from './overview.module.scss'

export function OverviewView(props: ViewProps<OverviewScope>): JSX.Element {
    return (
        <div class={Css.page}>
            <section class={Css.hero}>
                <h1>The persistence libraries, running</h1>
                <p>
                    Every page of this lab runs real queries, here in your browser: a Web Worker holds a PostgreSQL
                    compiled to WebAssembly ({props.scope.database || 'PGlite'}) and the memory backend. A scenario is
                    written once, against the repository contracts, and runs twice: on SQL —{' '}
                    <code>wdc-persistence-sql</code>, with transactions from <code>wdc-persistence-pglite</code> — and
                    on memory, with <code>wdc-persistence-memory</code>. The page shows what each backend answered, the
                    statements the database received, whether the two answers agree, and the code that ran.
                </p>
                <p class={Css.muted}>
                    The tables are not a system: each column is there because it shows a feature. Writes are rolled back
                    at the end of their scenario, so the seed is always what you read.
                </p>
            </section>

            <section class={Css.section}>
                <div class={Css.sectionHead}>
                    <h2>Tables</h2>
                    <button class={Css.ghost} onClick={() => props.scope.onRefresh()}>
                        <Glyph name="reset" size={14} /> Count again
                    </button>
                </div>
                <Show when={props.scope.error}>
                    <p class={Css.error}>{props.scope.error}</p>
                </Show>
                <table class={Css.tables}>
                    <thead>
                        <tr>
                            <th>Table</th>
                            <th class={Css.number}>SQL rows</th>
                            <th class={Css.number}>Memory rows</th>
                            <th>What it is there to show</th>
                        </tr>
                    </thead>
                    <tbody>
                        <Show
                            when={!props.scope.loading || props.scope.tables.length > 0}
                            fallback={
                                <tr>
                                    <td colspan={4} class={Css.muted}>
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
                                        <td class={Css.number}>{table.sql}</td>
                                        <td class={Css.number}>{table.memory}</td>
                                        <td class={Css.muted}>{table.purpose}</td>
                                    </tr>
                                )}
                            </For>
                        </Show>
                    </tbody>
                </table>
            </section>

            <section class={Css.section}>
                <h2>Chapters</h2>
                <div class={Css.cards}>
                    <For each={props.scope.chapters}>{(card) => <ChapterCard scope={card} />}</For>
                </div>
            </section>
        </div>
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
