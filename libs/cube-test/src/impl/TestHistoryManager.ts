/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    Application,
    HistoryManager,
    PLACES_BEFORE,
    Place,
    type HistoryEntry,
    type HistoryUpdateOptions
} from 'wdc-cube'

/** How a {@link TestHistoryManager} publishes. */
export interface TestHistoryOptions {
    /**
     * How long, in milliseconds, updates are folded into one publish, as the page's
     * history folds those of 16 ms. `0`, the default, publishes each update at once,
     * so `entries` answer right after an action; a test of what the window folds
     * gives it a time and waits it out, or calls {@link TestHistoryManager.flush}.
     */
    readonly debounce?: number
}

/**
 * A history that lives in memory and behaves as the browser's does.
 *
 * It keeps the entries a browser keeps - what Back and Forward reach - and decides
 * which entry an update pushes, writes over or leaves alone by the same rule as
 * `PageHistoryManager`, the one method they share (`HistoryManager.publishFolded`):
 * so a test that asserts the entries asserts what a reader gets.
 *
 * `location` is writable, which is what lets a test start the application
 * anywhere: an application reads it while kick-starting and flips there, so
 * setting it before boot reproduces a reload or a shared link — the case where
 * nothing has been visited yet, and the one most likely to be wrong.
 * {@link navigate} is an address typed or a link followed, {@link back} and
 * {@link forward} the browser's buttons.
 *
 * Every token the application publishes is kept as well, so a test can assert
 * what the address bar would have shown at each step rather than only at the end.
 */
export class TestHistoryManager extends HistoryManager {
    /**
     * The entries, oldest first, as each one travels - encoded, when there is a codec -
     * and whether a flip that replaced its place left it behind.
     */
    private readonly __entries: Array<{ token: string; superseded?: boolean }>

    /** The entry on screen; those after it are the ones Forward reaches. */
    private __index = 0

    private readonly __debounce: number

    private __debounceHandler?: ReturnType<typeof setTimeout>

    private readonly __tokens: string[] = []

    private readonly __encodedTokens: string[] = []

    public constructor(location = '', options?: TestHistoryOptions) {
        super()
        this.__entries = [{ token: location }]
        this.__debounce = options?.debounce ?? 0
    }

    /**
     * The address as the application reads it: plain, like the real one.
     *
     * A test may set an encoded address to reproduce a shared link, or a plain
     * one to reproduce a bookmark older than the codec. Both work, because a
     * query that carries no envelope is handed back untouched. Setting it writes
     * over the entry on screen, as editing the address before it is opened does.
     */
    public override get location(): string {
        return this.withQuery(this.__entries[this.__index].token, (query) => this.decodeQuery(query))
    }

    public set location(value: string) {
        this.__entries[this.__index] = { token: value }
    }

    /**
     * The entries Back reaches, oldest first, ending with the one on screen; in
     * plain text, as {@link token} is (a codec only changes the form).
     */
    public get entries(): readonly string[] {
        return this.__entries
            .slice(0, this.__index + 1)
            .filter((entry) => !entry.superseded)
            .map((entry) => this.plain(entry.token))
    }

    /**
     * The entries Forward reaches, nearest first, in plain text: up to one a flip that
     * replaced its place left behind, which Forward steps back from.
     */
    public get ahead(): readonly string[] {
        const after = this.__entries.slice(this.__index + 1)
        const left = after.findIndex((entry) => entry.superseded)
        return (left < 0 ? after : after.slice(0, left)).map((entry) => this.plain(entry.token))
    }

    /**
     * Every entry the browser keeps, oldest first, in plain text - those left behind by
     * a flip that replaced its place too, which neither Back nor Forward stops on.
     */
    public get allEntries(): readonly string[] {
        return this.__entries.map((entry) => this.plain(entry.token))
    }

    /**
     * The token the application published last, or `''` before the first one.
     *
     * Plain, always, so that an assertion stays readable when an application
     * turns a codec on. What travelled is {@link encodedToken}.
     */
    public get token(): string {
        return this.__tokens.length > 0 ? this.__tokens[this.__tokens.length - 1] : ''
    }

    /** Every token published so far, oldest first, in plain text. */
    public get tokens(): readonly string[] {
        return this.__tokens
    }

    /**
     * The last token in the form it would have travelled in.
     *
     * Identical to {@link token} when there is no codec. With one, this is what
     * a test asserts against to prove that something did *not* reach the address
     * bar — which is the only claim a codec makes.
     */
    public get encodedToken(): string {
        return this.__encodedTokens.length > 0 ? this.__encodedTokens[this.__encodedTokens.length - 1] : ''
    }

    /** Every token published so far, oldest first, as each one travelled. */
    public get encodedTokens(): readonly string[] {
        return this.__encodedTokens
    }

    public override update(app: Application, place: Place, options?: HistoryUpdateOptions): void {
        const token = app.newFlipIntent(place).toString()

        // Flips that do not change the address are noise in an assertion, and
        // the comparison is on the plain form: a codec is allowed to produce a
        // different envelope for the same state, and comparing envelopes would
        // record a token per flip whether or not anything moved.
        if (token !== this.token) {
            this.__tokens.push(token)
            this.__encodedTokens.push(this.withQuery(token, (query) => this.encodeQuery(query)))
        }

        this.clearDebounceHandler()
        this.foldUpdate(app, place, options)
        if (this.__debounce > 0) {
            this.__debounceHandler = setTimeout(() => this.publishFolded(), this.__debounce)
        } else {
            this.publishFolded()
        }
    }

    /** Publishes now what waits out the debounce, if anything. */
    public flush(): void {
        this.clearDebounceHandler()
        this.publishFolded()
    }

    /**
     * An address typed or a link followed: a new entry after the one on screen -
     * those Forward reached are gone - and the application told, as the browser
     * tells it.
     */
    public navigate(location: string): void {
        this.__entries.splice(this.__index + 1, this.__entries.length, { token: location })
        this.__index++
        this.notifyChanges()
    }

    /**
     * The browser's Back: the previous entry, and the application told. An entry a flip
     * that replaced its place left behind is stepped over, as the page's history does.
     */
    public back(): void {
        if (this.__index <= 0) {
            throw new Error('There is no entry to go back to')
        }
        this.__index--
        this.stepOverSuperseded()
        this.notifyChanges()
    }

    /**
     * The browser's Forward: the next entry, and the application told. Onto an entry a
     * flip that replaced its place left behind, it steps back over it, as the page's
     * history does: the reader stays where they were.
     */
    public forward(): void {
        if (this.__index >= this.__entries.length - 1) {
            throw new Error('There is no entry to go forward to')
        }
        this.__index++
        this.stepOverSuperseded()
        this.notifyChanges()
    }

    private stepOverSuperseded(): void {
        while (this.__index > 0 && this.__entries[this.__index].superseded) {
            this.__index--
        }
    }

    public clearTokens(): void {
        this.__tokens.length = 0
        this.__encodedTokens.length = 0
    }

    /** The address as the intent writes it, which is what this manager has always read. */
    protected override addressOf(app: Application, place: Place): HistoryEntry {
        const token = app.newFlipIntent(place).toString()
        const cut = token.indexOf('?')
        return cut < 0 ? { path: token, query: '' } : { path: token.slice(0, cut), query: token.slice(cut + 1) }
    }

    protected override entryOnScreen(): HistoryEntry {
        return this.entryAt(this.__index)
    }

    protected override placesBefore(): readonly string[] {
        const places: string[] = []
        for (let i = this.__index - 1; i >= 0 && places.length < PLACES_BEFORE; i--) {
            places.push(this.entryAt(i).path)
        }
        return places
    }

    protected override isNewestEntry(): boolean {
        return this.__index === this.__entries.length - 1
    }

    protected override writeEntry(entry: HistoryEntry, replace: boolean): void {
        const token = entry.query ? `${entry.path}?${entry.query}` : entry.path
        if (replace) {
            this.__entries[this.__index] = { token }
        } else {
            this.__entries.splice(this.__index + 1, this.__entries.length, { token })
            this.__index++
        }
    }

    protected override returnTo(entry: HistoryEntry, steps: number): void {
        for (let i = 0; i < steps; i++) {
            this.__entries[this.__index - i].superseded = true
        }
        this.__index -= steps
        this.settleReturn(entry)
    }

    private entryAt(index: number): HistoryEntry {
        const token = this.__entries[index].token
        const cut = token.indexOf('?')
        return cut < 0 ? { path: token, query: '' } : { path: token.slice(0, cut), query: token.slice(cut + 1) }
    }

    private clearDebounceHandler(): void {
        if (this.__debounceHandler !== undefined) {
            clearTimeout(this.__debounceHandler)
            this.__debounceHandler = undefined
        }
    }

    private plain(entry: string): string {
        return this.withQuery(entry, (query) => this.decodeQuery(query))
    }

    /**
     * Applies `transform` to the query half of an intent string.
     *
     * A token is `place?query`, not `path + search`: the codec only ever sees
     * the query, and the place has to stay legible for the same reason it does
     * in the browser.
     */
    private withQuery(token: string, transform: (query: string) => string): string {
        const cut = token.indexOf('?')
        if (cut < 0) {
            return token
        }

        const query = transform(token.slice(cut + 1))
        return query ? `${token.slice(0, cut)}?${query}` : token.slice(0, cut)
    }
}
