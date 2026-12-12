import { type JSX } from '@solidjs/web'
import { For, Match, Show, Switch } from 'solid-js'
import type { ViewProps } from 'wdc-cube-solid'
import {
    BackendRunScope,
    ChapterScope,
    InputScope,
    SourceScope,
    StatementScope
} from 'wdc-persistence-lab-presentation/chapter'

import { Glyph } from '../glyph'
import Css from './chapter.module.scss'
import { formatSql } from './sql-format'

export function ChapterView(props: ViewProps<ChapterScope>): JSX.Element {
    return (
        <div class={Css.page}>
            <header class={Css.header}>
                <h1>{props.scope.title}</h1>
                <p class={Css.summary}>{props.scope.summary}</p>
                <div class={Css.chips}>
                    <For each={props.scope.libraries}>{(library) => <span class={Css.chip}>{library}</span>}</For>
                </div>
            </header>

            <div class={Css.intro}>
                <For each={props.scope.intro}>{(paragraph) => <Rich text={paragraph} />}</For>
            </div>

            <nav class={Css.tabs} role="tablist">
                <For each={props.scope.scenarios}>
                    {(tab) => (
                        <button
                            role="tab"
                            aria-selected={tab.current ? 'true' : 'false'}
                            class={{ [Css.tab]: true, [Css.tabCurrent]: tab.current }}
                            onClick={() => tab.onSelect()}
                        >
                            {tab.title}
                        </button>
                    )}
                </For>
            </nav>

            <section class={Css.scenario}>
                <h2>{props.scope.scenarioTitle}</h2>
                <div class={Css.lesson}>
                    <For each={props.scope.lesson}>{(paragraph) => <Rich text={paragraph} />}</For>
                </div>
                <Show when={props.scope.tryThis}>
                    {(text) => (
                        <p class={Css.tryThis}>
                            <strong>Try:</strong> <Rich text={text()} inline />
                        </p>
                    )}
                </Show>

                <div class={Css.inputs}>
                    <For each={props.scope.inputs}>{(input) => <Input scope={input} />}</For>
                </div>

                <div class={Css.actions}>
                    <button class={Css.run} disabled={props.scope.running} onClick={() => props.scope.onRun()}>
                        <Glyph name="play" size={14} />
                        {props.scope.running ? 'Running…' : 'Run'}
                    </button>
                    <Show when={props.scope.inputs.length > 0}>
                        <button class={Css.secondary} onClick={() => props.scope.onResetInputs()}>
                            Initial inputs
                        </button>
                    </Show>
                    <span class={Css.ambient}>
                        locale <code>{props.scope.locale}</code> · day <code>{props.scope.day}</code>
                    </span>
                </div>
            </section>

            <Show when={props.scope.error}>
                <p class={Css.failure}>{props.scope.error}</p>
            </Show>

            <Show when={props.scope.parity}>
                <Parity parity={props.scope.parity} />
            </Show>

            <div class={{ [Css.runs]: true, [Css.stale]: props.scope.running }}>
                <For each={props.scope.runs}>{(run) => <RunCard scope={run} />}</For>
            </div>

            <Show when={props.scope.source.length > 0}>
                <section class={Css.source}>
                    <h3>The code that ran</h3>
                    <For each={props.scope.source}>{(region) => <Source scope={region} />}</For>
                </section>
            </Show>
        </div>
    )
}

// :: Inputs

function Input(props: { scope: InputScope }): JSX.Element {
    const onEnter = (event: KeyboardEvent) => {
        if (event.key === 'Enter') {
            event.preventDefault()
            props.scope.onChange((event.currentTarget as HTMLInputElement).value)
            void props.scope.onCommit()
        }
    }
    return (
        <label class={{ [Css.input]: true, [Css.inputWide]: props.scope.kind === 'json' }}>
            <span class={Css.inputLabel}>{props.scope.label}</span>
            <Switch>
                <Match when={props.scope.kind === 'select'}>
                    <select
                        value={props.scope.value}
                        onChange={(event) => {
                            props.scope.onChange(event.currentTarget.value)
                            void props.scope.onCommit()
                        }}
                    >
                        <For each={props.scope.options}>
                            {(option) => <option value={option}>{option === '' ? '(any)' : option}</option>}
                        </For>
                    </select>
                </Match>
                <Match when={props.scope.kind === 'json'}>
                    <div class={Css.presets}>
                        <For each={props.scope.presets}>
                            {(preset, index) => (
                                <button type="button" class={Css.preset} onClick={() => props.scope.onPreset(index())}>
                                    {preset}
                                </button>
                            )}
                        </For>
                    </div>
                    <textarea
                        class={Css.json}
                        spellcheck={false}
                        rows={Math.min(16, Math.max(4, props.scope.value.split('\n').length))}
                        value={props.scope.value}
                        onInput={(event) => props.scope.onChange(event.currentTarget.value)}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault()
                                void props.scope.onCommit()
                            }
                        }}
                    />
                    <span class={Css.hint}>⌘/Ctrl + Enter runs it</span>
                </Match>
                <Match when={true}>
                    <input
                        type={props.scope.kind === 'int' ? 'number' : 'text'}
                        value={props.scope.value}
                        onInput={(event) => props.scope.onChange(event.currentTarget.value)}
                        onKeyDown={onEnter}
                    />
                </Match>
            </Switch>
            <Show when={props.scope.invalid}>
                <span class={Css.invalid}>{props.scope.invalid}</span>
            </Show>
        </label>
    )
}

// :: The answer

const PARITY: Record<string, { text: string; class: string }> = {
    same: { text: 'SQL and memory answered the same.', class: Css.paritySame },
    different: { text: 'SQL and memory answered differently.', class: Css.parityDifferent },
    single: { text: 'One backend ran.', class: Css.paritySingle }
}

function Parity(props: { parity: string }): JSX.Element {
    const parity = () => PARITY[props.parity] ?? PARITY.single!
    return <p class={[Css.parity, parity().class]}>{parity().text}</p>
}

function RunCard(props: { scope: BackendRunScope }): JSX.Element {
    const name = () => (props.scope.backend === 'sql' ? 'SQL' : 'Memory')
    return (
        <article class={[Css.runCard, props.scope.backend === 'sql' ? Css.sql : Css.memory]}>
            <header class={Css.runHead}>
                <span class={Css.backend}>{name()}</span>
                <Switch>
                    <Match when={props.scope.skipped}>
                        <span class={[Css.status, Css.statusSkipped]}>skipped</span>
                    </Match>
                    <Match when={props.scope.ok}>
                        <span class={[Css.status, Css.statusOk]}>answered</span>
                    </Match>
                    <Match when={true}>
                        <span class={[Css.status, Css.statusError]}>{props.scope.errorType}</span>
                    </Match>
                </Switch>
                <span class={Css.figures}>
                    {props.scope.statements.length} statement{props.scope.statements.length === 1 ? '' : 's'} ·{' '}
                    {props.scope.ms} ms
                </span>
            </header>

            <Show when={props.scope.skipped}>
                <p class={Css.skipped}>{props.scope.skipped}</p>
            </Show>

            <Show when={!props.scope.ok && !props.scope.skipped}>
                <p class={Css.errorBox}>
                    <strong>{props.scope.errorType}</strong>: {props.scope.errorMessage}
                </p>
            </Show>

            <Show when={props.scope.events.length > 0}>
                <ol class={Css.events}>
                    <For each={props.scope.events}>{(event) => <li>{event}</li>}</For>
                </ol>
            </Show>

            <Show when={props.scope.result}>
                <details class={Css.block} open>
                    <summary>Answer</summary>
                    <pre class={Css.code}>{props.scope.result}</pre>
                </details>
            </Show>

            <Show
                when={props.scope.statements.length > 0}
                fallback={
                    <Show when={props.scope.backend === 'memory' && !props.scope.skipped}>
                        <p class={Css.note}>Memory sends no statements: it reads and writes its own tables.</p>
                    </Show>
                }
            >
                <details class={Css.block} open>
                    <summary>Statements</summary>
                    <ol class={Css.statements}>
                        <For each={props.scope.statements}>{(statement) => <Statement scope={statement} />}</For>
                    </ol>
                </details>
            </Show>
        </article>
    )
}

function Statement(props: { scope: StatementScope }): JSX.Element {
    return (
        <li class={{ [Css.statement]: true, [Css.control]: props.scope.control }}>
            <div class={Css.statementHead}>
                <span>connection {props.scope.connection}</span>
                <Show when={!props.scope.control}>
                    <span>
                        {props.scope.rows} row{props.scope.rows === 1 ? '' : 's'}
                    </span>
                </Show>
                <span>{props.scope.ms} ms</span>
            </div>
            <pre class={Css.code}>{props.scope.control ? props.scope.sql : formatSql(props.scope.sql)}</pre>
            <Show when={props.scope.params}>
                <div class={Css.params}>
                    <span>params</span> <code>{props.scope.params}</code>
                </div>
            </Show>
            <Show when={props.scope.error}>
                <div class={Css.statementError}>{props.scope.error}</div>
            </Show>
        </li>
    )
}

function Source(props: { scope: SourceScope }): JSX.Element {
    return (
        <details class={Css.block} open>
            <summary>
                <code>{props.scope.name}</code>{' '}
                <span class={Css.file}>
                    {props.scope.file}:{props.scope.line}
                </span>
            </summary>
            <pre class={Css.code}>{props.scope.code}</pre>
        </details>
    )
}

// :: Text with `code`

function Rich(props: { text: string; inline?: boolean }): JSX.Element {
    const parts = () => props.text.split(/(`[^`]+`)/g)
    const content = (
        <For each={parts()}>
            {(part) => (part.startsWith('`') && part.endsWith('`') ? <code>{part.slice(1, -1)}</code> : part)}
        </For>
    )
    return props.inline ? <>{content}</> : <p>{content}</p>
}
