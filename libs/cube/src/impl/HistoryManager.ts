/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/* oxlint-disable typescript/no-unused-vars */

import { Logger } from './utils/Logger.js'
import { Place } from './Place.js'
import { Application, placeNamed } from './Application.js'
import type { HistoryCodec } from './HistoryCodec.js'

const LOG = Logger.get('HistoryManager')

export type HistoryChangeListener = (sender: HistoryManager) => void

/** How an address is published. */
export interface HistoryUpdateOptions {
    /**
     * Writes over the current history entry instead of adding one.
     *
     * For an address that completes the one already on screen rather than
     * moving away from it: a presenter that fills in a value it only learned
     * after opening, say. Pushed, that leaves behind an entry with the
     * incomplete address, and Back lands on it — a state the presenter does not
     * open again, because nothing changed for it.
     */
    readonly replace?: boolean
}

/**
 * A history entry as it travels: the place's name, and the query - an envelope when
 * there is a codec - without its `?`.
 */
export interface HistoryEntry {
    readonly path: string
    readonly query: string
}

/** The updates {@link HistoryManager.foldUpdate} folded, waiting to be published. */
interface HistoryWindow {
    app: Application
    place: Place
    /** The address as the last update left it: place, plain query and both as `path?query`. */
    path: string
    query: string
    state: string
    /** One of them asked to replace the entry. */
    replace: boolean
    /** One came from a turn no gesture started. */
    background: boolean
    /** One was a flip that followed the browser into a redirect. */
    redirect: boolean
    /** One was an ordinary update that moved the address. */
    moved: boolean
    /** One ended a top-level flip. */
    flip: boolean
    /** One was a flip that replaces the place it left. */
    supersede: boolean
    /** The place it replaces, with everything under it, when it said one. */
    scope?: Place
}

/** The key of the internal marks below; no application writes it. */
const MARK: unique symbol = Symbol('wdc-cube:history-mark')

/**
 * What the internal marks say about an update: a turn no gesture started, the end of
 * a flip the application asked for, of one that followed the browser, of one that
 * followed it into a redirect, of one that replaces the place it left.
 */
type HistoryMark = 'background' | 'flip' | 'follow' | 'redirect' | 'supersede'

function mark(kind: HistoryMark): HistoryUpdateOptions {
    return Object.freeze({ [MARK]: kind }) as HistoryUpdateOptions
}

function markOf(options?: HistoryUpdateOptions): HistoryMark | undefined {
    return (options as { [MARK]?: HistoryMark } | undefined)?.[MARK]
}

/**
 * How the framework publishes after a turn no gesture started: the `apply` of a
 * `deliver`, the flip that follows the browser
 * to an entry it is already on (Back, Forward, an address typed or opened). Internal
 * to the package: a presenter never chooses it, and a history manager reads it with
 * {@link HistoryManager.isBackgroundUpdate}.
 */
export const BACKGROUND_UPDATE = mark('background')

/**
 * How the framework publishes the end of a flip the application asked for: an
 * ordinary update - it adds an entry when it moved the address - that the debounce
 * publishes on its own, before an ordinary update right after it that moves the
 * address again. Internal to the package; a history manager reads it with
 * {@link HistoryManager.isFlipUpdate}.
 */
export const FLIP_UPDATE = mark('flip')

/**
 * How the framework publishes a flip that followed the browser to an entry it is
 * already on: a background update ({@link BACKGROUND_UPDATE}) that is also the end of a
 * flip ({@link FLIP_UPDATE}). Internal to the package.
 */
export const FOLLOW_UPDATE = mark('follow')

/**
 * How the framework publishes a flip that followed the browser and ended in a
 * redirect: one asked for from inside an `applyParameters` - a root or a concept that
 * sends the reader to its default screen, a screen without permission, the sign-in.
 * The entry the browser is on was never a state one can visit, so this writes over
 * it even when the place changes. A background update as well. Internal to the
 * package; a history manager reads it with {@link HistoryManager.isRedirectUpdate}.
 */
export const REDIRECT_UPDATE = mark('redirect')

/**
 * How the framework publishes the end of a flip that replaces the place it left - one
 * whose intent asks for it (`FlipIntent.replace`): a form that, once saved, goes to
 * the list it was opened from, or to the record it created. When the entry before the
 * one on screen is already the place it landed on, the history steps back to it and
 * writes the address over it if it differs; otherwise the address is written over the
 * entry on screen. Either way the place left is not a stop for Back. The end of a flip
 * as well. Internal to the package; a history manager reads it with
 * {@link HistoryManager.isSupersedeUpdate}.
 */
export const SUPERSEDE_UPDATE = mark('supersede')

/** The key of the place a flip that replaces its place replaces. */
const SCOPE: unique symbol = Symbol('wdc-cube:history-scope')

/**
 * How the framework publishes the end of a flip that replaces `scope` - the place it
 * leaves, or the one its intent named - with everything under it: as
 * {@link SUPERSEDE_UPDATE}, stepping back over the entries of that place to the nearest
 * entry of the place landed on. Internal to the package.
 */
export function supersedeUpdate(scope: Place | undefined): HistoryUpdateOptions {
    return scope ? (Object.freeze({ [MARK]: 'supersede', [SCOPE]: scope }) as HistoryUpdateOptions) : SUPERSEDE_UPDATE
}

function scopeOf(options?: HistoryUpdateOptions): Place | undefined {
    return (options as { [SCOPE]?: Place } | undefined)?.[SCOPE]
}

/** How many places of the entries before it each entry keeps, nearest first. */
export const PLACES_BEFORE = 32

/**
 * What the opening of the application waits for, for `manager`: see
 * {@link HistoryManager.settling}. Internal to the package.
 */
export function historySettling(manager: HistoryManager): Promise<void> | undefined {
    return (manager as unknown as { settling(): Promise<void> | undefined }).settling()
}

/**
 * Where the application's address goes: the browser's history (`PageHistoryManager`),
 * a test's (`TestHistoryManager`, in wdc-cube-test), or nowhere (`NOOP`).
 *
 * A history manager of one's own overrides `update` and `location`, and calls
 * `notifyChanges` when the address moves. The protected methods that publish entries
 * by the rule the framework's managers share - `foldUpdate`, `publishFolded`, the
 * `is…Update` questions, `addressOf`, `entryOnScreen`, `writeEntry`, `placesBefore`,
 * `isNewestEntry`, `returnTo`, `settleReturn`, `settling` - and `PLACES_BEFORE` are
 * there for such a manager to keep that rule too, without a compatibility guarantee:
 * they may change in a minor version, as the rule does. One that overrides only
 * `update` does not depend on them.
 */
export class HistoryManager {
    public static NOOP = new HistoryManager()

    private __changeListenerMap = new Map<number, HistoryChangeListener>()

    private __listenerIdGen = 0

    /** The updates waiting to be published: see {@link foldUpdate}. */
    private __window?: HistoryWindow

    /**
     * What transforms the query on its way to the address bar, if anything.
     *
     * Absent by default, and absent means nothing changes: every helper below
     * hands the string straight back. An application can also swap it at
     * runtime — signing in and out are the obvious moments — and then ask for
     * the address to be written again.
     */
    public codec?: HistoryCodec

    /**
     * The address as the framework reads it: always plain text.
     *
     * This is the point the whole seam turns on. Four places read this — two in
     * the framework and two in the applications — and one of them decides
     * "did the address change?" by comparing strings. A codec is allowed to be
     * non-deterministic, so ciphertext here would compare unequal to itself and
     * put the application in a navigation loop.
     */
    public get location() {
        return ''
    }

    /**
     * The query as it should travel, given the codec.
     *
     * Returns the input untouched when there is no codec, and when the codec
     * declines. Otherwise the whole query becomes a single named parameter, so
     * that anything reparsing the URL still finds valid syntax and so that
     * "is this encoded?" is answered by the presence of one name.
     */
    protected encodeQuery(queryString: string): string {
        if (!this.codec || !queryString) {
            return queryString
        }

        const payload = this.codec.encode(queryString)
        return payload === undefined ? queryString : `${this.codec.envelope}=${payload}`
    }

    /**
     * Whether this query is already an envelope.
     *
     * Asked instead of comparing one envelope with another, which is the thing
     * the whole seam avoids: a codec may seal the same state differently every
     * time, so envelope-against-envelope always says "it changed". Whether
     * there *is* one is stable either way.
     */
    protected isEnvelope(queryString: string): boolean {
        return this.codec !== undefined && readEnvelope(queryString, this.codec.envelope) !== undefined
    }

    /**
     * The inverse, and the reason a plain address keeps working.
     *
     * A query without the envelope parameter is handed back as it came: that is
     * what lets a bookmark saved before the codec existed still open, and what
     * makes adopting one an address-at-a-time affair rather than a migration.
     *
     * A failure to decode is reported and the parameters are discarded: the
     * place opens in its default state, which is the least surprising thing for
     * a link that has aged past its key.
     *
     * Reported rather than handed to the application, and without a reason.
     * `decode` answers `undefined` whether the key was wrong, the address was
     * altered, or the version is one this build no longer reads — and the
     * envelope's format is deliberately opaque here, so the framework could not
     * tell them apart even if it wanted to. The codec knows; the log is where
     * an operator finds out.
     */
    protected decodeQuery(queryString: string): string {
        if (!this.codec || !queryString) {
            return queryString
        }

        const payload = readEnvelope(queryString, this.codec.envelope)
        if (payload === undefined) {
            return queryString
        }

        const decoded = this.codec.decode(payload)
        if (decoded === undefined) {
            LOG.error(`Could not read the address; its parameters were discarded. envelope=${payload}`)
            return ''
        }

        return decoded
    }

    /**
     * Whether `options` come from a turn no gesture started - the answer a `deliver`
     * applied, the flip that followed the browser - rather than from the application.
     * Such an update writes over the current entry while the place stays the same,
     * so the states a screen passes through on its way in are one stop for Back; but
     * it gives way to an ordinary update folded into the same publish that moved the
     * address, a gesture's or a flip's, which keeps its entry; one that moved nothing
     * does not count. For a history manager of one's own.
     */
    protected isBackgroundUpdate(options?: HistoryUpdateOptions): boolean {
        const kind = markOf(options)
        return kind === 'background' || kind === 'follow' || kind === 'redirect'
    }

    /**
     * Whether `options` end a top-level flip: one the application asked for, one that
     * followed the browser, one redirected on the way. The flip waiting out a debounce
     * is published on its own before an ordinary update that moves the address again
     * - a gesture right after the screen opened is a step of its own for Back - while
     * one that moves nothing still does not count. For a history manager of one's own.
     */
    protected isFlipUpdate(options?: HistoryUpdateOptions): boolean {
        const kind = markOf(options)
        return kind === 'flip' || kind === 'follow' || kind === 'redirect' || kind === 'supersede'
    }

    /**
     * Whether `options` end a flip that replaces the place it left (`FlipIntent.replace`):
     * published by stepping back to the entry before the one on screen when that entry
     * is already the place landed on, and over the entry on screen otherwise. The end
     * of a flip too ({@link isFlipUpdate}). For a history manager of one's own.
     */
    protected isSupersedeUpdate(options?: HistoryUpdateOptions): boolean {
        return markOf(options) === 'supersede'
    }

    /**
     * Whether `options` come from a flip that followed the browser and ended in a
     * redirect - one asked for from inside an `applyParameters`. Such an update writes
     * over the entry the browser is on even when the place changes: that entry was
     * never a state one can visit. It is a background update and the end of a flip
     * too ({@link isBackgroundUpdate}, {@link isFlipUpdate}). For a history manager of
     * one's own.
     */
    protected isRedirectUpdate(options?: HistoryUpdateOptions): boolean {
        return markOf(options) === 'redirect'
    }

    /**
     * Folds an update into the window waiting to be published, for a history manager
     * that keeps entries: what {@link publishFolded} decides with. `PageHistoryManager`
     * folds the updates of 16 ms into one publish; a manager may as well publish each
     * one at once.
     *
     * A requested replace is sticky until it is published: the ordinary update every
     * action ends with would otherwise turn it back into a push. An ordinary update
     * counts as a move only if it moved the address: the one every action ends with
     * changes nothing there when the action did not, and a callback of the view - a
     * map telling it has mounted - is no move at all; folded with a background
     * update, it would otherwise turn the entry the background one completes into a
     * second one.
     *
     * A flip waiting in the window is published on its own, as it stood, before an
     * ordinary update that moves the address again: a gesture right after a screen
     * opened - a filter clicked on its first frame - is a step of its own for Back,
     * not part of the flip's entry. One that moves nothing does not count here either.
     */
    protected foldUpdate(app: Application, place: Place, options?: HistoryUpdateOptions): void {
        const { path, query } = this.addressOf(app, place)
        const state = `${path}?${query}`

        const ordinary = !options?.replace && !this.isBackgroundUpdate(options)
        let window = this.__window
        if (window?.flip && ordinary && state !== window.state) {
            this.__window = undefined
            this.publishWindow(window, { path: window.path, query: window.query })
            window = undefined
        }

        const before = window?.state ?? this.stateOnScreen()
        window ??= this.__window = {
            app,
            place,
            path,
            query,
            state,
            replace: false,
            background: false,
            redirect: false,
            moved: false,
            flip: false,
            supersede: false
        }
        window.app = app
        window.place = place
        window.path = path
        window.query = query
        window.state = state
        window.flip ||= this.isFlipUpdate(options)
        if (this.isSupersedeUpdate(options)) {
            window.supersede = true
            window.scope = scopeOf(options) ?? window.scope
        }
        if (options?.replace) {
            window.replace = true
        } else if (this.isBackgroundUpdate(options)) {
            window.background = true
            window.redirect ||= this.isRedirectUpdate(options)
        } else if (state !== before) {
            window.moved = true
        }
    }

    /**
     * Publishes the window {@link foldUpdate} filled, with the address as the state
     * says now: pushed as a new entry, written over the entry on screen, or nothing at
     * all when neither the state nor its form moved. The rule every history manager
     * that keeps entries shares, so that they cannot diverge:
     *
     * - a new state is pushed;
     * - only the form changed - the same state, now sealed or now plain: written over,
     *   a new entry would make Back stop at the same place twice;
     * - a requested replace, or background updates with no ordinary one that moved the
     *   address: written over while the place on screen stays the same. Folded with a
     *   move elsewhere, either way round, the move is still pushed, or it would take
     *   the previous place out of Back;
     * - a flip that followed the browser into a redirect, with no ordinary update that
     *   moved the address: written over wherever it landed - the entry it leaves was
     *   never a state, and the previous place is the entry before it; when that entry is
     *   the newest ({@link isNewestEntry}: an address typed) and the one before it is
     *   already the place landed on, the history steps back to it instead, as for a flip
     *   that replaces its place, so the same screen is not two stops for Back;
     * - a flip that replaces a place - the one it leaves, or the one its intent named -
     *   landed on another place ({@link isSupersedeUpdate}): walking back over the
     *   entries before the one on screen ({@link placesBefore}) while they are that
     *   place or under it, when the next one is the place landed on, the history steps
     *   back to it ({@link returnTo}), leaving the entries it steps over marked, and the
     *   address is written over it if it differs; otherwise the address is written over
     *   the entry on screen. Landed on the same place, it is written over the entry on
     *   screen.
     */
    protected publishFolded(): void {
        const window = this.__window
        this.__window = undefined
        if (window) {
            this.publishWindow(window, this.addressOf(window.app, window.place))
        }
    }

    /**
     * The address `place` would publish now: its place and its query, in plain text.
     * For a history manager that keeps entries; the default reads the intent's query.
     */
    protected addressOf(app: Application, place: Place): HistoryEntry {
        return { path: place.name, query: app.newFlipIntent(place).getQueryString() }
    }

    /**
     * The entry on screen as it travels: its place, and its query, an envelope when
     * there is a codec. For a history manager that keeps entries.
     */
    protected entryOnScreen(): HistoryEntry {
        const location = this.location
        const cut = location.indexOf('?')
        return cut < 0
            ? { path: location, query: '' }
            : { path: location.slice(0, cut), query: location.slice(cut + 1) }
    }

    /**
     * Writes `entry` - its query already as it travels - as a new entry after the one
     * on screen, or over it when `replace`. For a history manager that keeps entries.
     */
    protected writeEntry(entry: HistoryEntry, replace: boolean): void {
        // NOOP
    }

    /**
     * The places of the entries before the one on screen, nearest first - as many as are
     * known, up to {@link PLACES_BEFORE} - or `undefined` when nothing is. Places only,
     * never a query. For a history manager that keeps entries; the default knows
     * nothing, so a flip that replaces the place it left writes over the entry on screen.
     */
    protected placesBefore(): readonly string[] | undefined {
        return undefined
    }

    /**
     * Whether the entry on screen is known to be the last one - one the browser has just
     * added for an address typed or a link followed, or one this manager pushed - so that
     * stepping back from it hides nothing Forward had. For a history manager that keeps
     * entries; the default knows nothing, and a redirect writes over the entry.
     */
    protected isNewestEntry(): boolean {
        return false
    }

    /**
     * Steps back `steps` entries, to one that is already the place of `entry` - the
     * query as it travels - and leaves each entry it steps back from marked, so that
     * Forward does not reopen them: reached again, by Forward or any other way, the
     * manager steps back over them and tells the application only of the entry it lands
     * on. Once back, {@link settleReturn}. For a history manager that keeps entries; the
     * default writes `entry` over the one on screen.
     */
    protected returnTo(entry: HistoryEntry, steps: number): void {
        this.writeEntry(entry, true)
    }

    /**
     * What the opening of the application waits for before it reads the address, if
     * anything: a step back the manager takes while the page loads - over an entry a
     * flip that replaced its place left behind - so that place is never opened. For a
     * history manager that keeps entries; the default has nothing to wait for.
     */
    protected settling(): Promise<void> | undefined {
        return undefined
    }

    /**
     * Ends {@link returnTo} on the entry it stepped back to: `entry` is written over it
     * if the state or its form differ, and pushed after it if it turned out to be
     * another place - what was known of it was stale - so that Back still reaches it.
     */
    protected settleReturn(entry: HistoryEntry): void {
        const onScreen = this.entryOnScreen()
        if (onScreen.path !== entry.path) {
            this.writeEntry(entry, false)
            return
        }

        const stateChanged = this.decodeQuery(entry.query) !== this.decodeQuery(onScreen.query)
        const formChanged = this.isEnvelope(onScreen.query) !== this.isEnvelope(entry.query)
        if (stateChanged || formChanged) {
            this.writeEntry(entry, true)
        }
    }

    /**
     * How many entries back the nearest entry of `destination` is, when every entry in
     * between is `scope` or a place under it; `0` when there is none, or nothing is known.
     */
    private stepsBackTo(destination: string, app: Application, scope: Place | undefined): number {
        const before = this.placesBefore() ?? []
        for (let i = 0; i < before.length; i++) {
            if (before[i] === destination) {
                return i + 1
            }
            const place = placeNamed(app, before[i])
            // `place.contains(scope)`: the place is the scope, or under it
            if (!scope || !place || !place.contains(scope)) {
                return 0
            }
        }
        return 0
    }

    /** The state on screen, in plain text, in the form `path?query`. */
    private stateOnScreen(): string {
        const entry = this.entryOnScreen()
        return `${entry.path}?${this.decodeQuery(entry.query)}`
    }

    private publishWindow(window: HistoryWindow, address: HistoryEntry): void {
        // A background update writes over the entry only when nothing else was
        // folded into it: an ordinary update is a gesture's, or a flip's, and
        // keeps the entry it would have had.
        const replaceAsked = window.replace || (window.background && !window.moved)
        const redirectAsked = window.redirect && !window.moved

        const onScreen = this.entryOnScreen()
        const encoded = this.encodeQuery(address.query)

        // Compared as plain text on both sides, and that is not a detail: a codec may
        // legitimately produce a different envelope for the same state, and comparing
        // envelope with envelope would push a history entry on every scope update,
        // forever. One decode costs microseconds.
        const wasQuery = this.decodeQuery(onScreen.query)

        // The state, and separately the form it is in. An application may install or
        // drop a codec while running — signing in and out are the obvious moments —
        // and then the state is the same while what should travel is not. Asking
        // *whether* there is an envelope stays stable for a codec that never repeats
        // one; asking which envelope would not.
        const samePlace = address.path === onScreen.path
        const stateChanged = !samePlace || address.query !== wasQuery
        const formChanged = this.isEnvelope(onScreen.query) !== this.isEnvelope(encoded)

        // A flip that replaces a place, over the entries of that place; and a redirect on
        // an entry the browser has just added - an address typed, a link followed - with
        // nothing after it to lose, to the entry right before it
        if (!samePlace && (window.supersede || (redirectAsked && this.isNewestEntry()))) {
            const steps = this.stepsBackTo(address.path, window.app, window.supersede ? window.scope : undefined)
            if (steps > 0) {
                this.returnTo({ path: address.path, query: encoded }, steps)
                return
            }
        }

        if (stateChanged || formChanged) {
            const replace = !stateChanged || (replaceAsked && samePlace) || redirectAsked || window.supersede
            this.writeEntry({ path: address.path, query: encoded }, replace)
        }
    }

    public update(app: Application, place: Place, options?: HistoryUpdateOptions): void {
        // NOOP
    }

    public addChangeListener(listener: HistoryChangeListener) {
        const listenerId = this.__listenerIdGen++
        this.__changeListenerMap.set(listenerId, listener)
        return () => {
            this.__changeListenerMap.delete(listenerId)
        }
    }

    /**
     * Whether anything listens for the moves of the history - an application that is
     * not released. A manager left with none, its application gone, has no one to act for.
     */
    protected get hasChangeListeners(): boolean {
        return this.__changeListenerMap.size > 0
    }

    public notifyChanges() {
        if (this.__changeListenerMap.size > 0) {
            for (const listener of this.__changeListenerMap.values()) {
                listener(this)
            }
        }
    }
}

/**
 * The envelope's payload, if this query is one.
 *
 * An envelope is the whole query and nothing else — one parameter, the codec's
 * own. Anything else is plain text that happens to be next to it, and treating
 * it as an envelope would be guessing.
 */
function readEnvelope(queryString: string, envelope: string): string | undefined {
    const prefix = `${envelope}=`
    if (!queryString.startsWith(prefix) || queryString.includes('&')) {
        return undefined
    }
    return queryString.slice(prefix.length)
}
