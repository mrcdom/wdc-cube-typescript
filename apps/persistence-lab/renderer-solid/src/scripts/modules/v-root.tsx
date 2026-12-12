import { Dialog } from '@kobalte/core/dialog'
import { type JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { ViewSlot, type ViewProps } from 'wdc-cube-solid'
import { NavItemScope, RootScope } from 'wdc-persistence-lab-presentation/root'

import { Glyph } from './glyph'
import Css from './root.module.scss'

/**
 * The shell: the chapters, the database the lab runs on, the ambient values, and the body.
 *
 * It knows nothing about any chapter: what the sidebar offers is a list of scopes the root presenter built from the
 * catalog.
 */
export function RootView(props: ViewProps<RootScope>): JSX.Element {
    return (
        <div class={Css.shell}>
            <nav class={Css.sidebar}>
                <div class={Css.brand}>
                    <span class={Css.brandMark}>
                        <Glyph name="database" />
                    </span>
                    <span>Persistence Lab</span>
                </div>

                <Show when={props.scope.overview}>{(item) => <NavItem scope={item()} />}</Show>

                <div class={Css.sectionLabel}>Chapters</div>
                <For each={props.scope.chapters}>{(item) => <NavItem scope={item} />}</For>

                <div class={Css.navSpacer} />

                <div class={Css.database}>
                    <span class={Css.databaseName}>
                        <Glyph name="database" size={14} />
                        {props.scope.database || 'Opening the database…'}
                    </span>
                    <span class={Css.databaseVersion}>{props.scope.version}</span>
                    <Show when={props.scope.database}>
                        <span class={{ [Css.sessions]: true, [Css.sessionsTwo]: props.scope.twoSessions }}>
                            {props.scope.twoSessions ? 'many sessions' : 'one session'}
                        </span>
                    </Show>
                    <button
                        class={Css.resetButton}
                        disabled={props.scope.resetting}
                        onClick={() => props.scope.onReset()}
                        title="Drop the tables, create them again and load the seed — on SQL and on memory"
                    >
                        <Glyph name="reset" size={14} />
                        {props.scope.resetting ? 'Restoring…' : 'Restore the seed'}
                    </button>
                </div>
            </nav>

            <div class={Css.main}>
                <header class={Css.topbar}>
                    <span class={Css.ambientLabel}>Ambient values of every query</span>
                    <label class={Css.field}>
                        Language
                        <select
                            value={props.scope.locale}
                            onChange={(event) => props.scope.onLocale(event.currentTarget.value)}
                        >
                            <For each={props.scope.locales}>{(locale) => <option value={locale}>{locale}</option>}</For>
                        </select>
                    </label>
                    <label class={Css.field}>
                        Reference day
                        <input
                            type="date"
                            value={props.scope.day}
                            onChange={(event) => props.scope.onDay(event.currentTarget.value)}
                        />
                    </label>
                </header>

                <main class={Css.body}>
                    <ViewSlot scope={props.scope.body} />
                </main>
            </div>

            <AlertLayer scope={props.scope} />
        </div>
    )
}

function NavItem(props: { scope: NavItemScope }): JSX.Element {
    return (
        <button
            class={{ [Css.navItem]: true, [Css.navItemCurrent]: props.scope.current }}
            title={props.scope.hint}
            onClick={() => props.scope.onSelect()}
        >
            <Glyph name={props.scope.icon} />
            {props.scope.label}
        </button>
    )
}

function AlertLayer(props: { scope: RootScope }): JSX.Element {
    return (
        <Dialog
            open={!!props.scope.alert}
            onOpenChange={(open) => {
                if (!open) {
                    void props.scope.alert?.onClose()
                }
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay class={[Css.overlay, Css.alertLayer]} />
                <div class={[Css.layer, Css.alertLayer]}>
                    <Dialog.Content class={Css.surface}>
                        <ViewSlot scope={props.scope.alert} />
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    )
}
