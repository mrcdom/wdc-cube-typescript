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
import { Application } from './Application.js'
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

/** The key of the internal marks below; no application writes it. */
const MARK: unique symbol = Symbol('wdc-cube:history-mark')

/**
 * What the internal marks say about an update: a turn no gesture started, the end of
 * a flip the application asked for, of one that followed the browser, of one that
 * followed it into a redirect.
 */
type HistoryMark = 'background' | 'flip' | 'follow' | 'redirect'

function mark(kind: HistoryMark): HistoryUpdateOptions {
    return Object.freeze({ [MARK]: kind }) as HistoryUpdateOptions
}

function markOf(options?: HistoryUpdateOptions): HistoryMark | undefined {
    return (options as { [MARK]?: HistoryMark } | undefined)?.[MARK]
}

/**
 * How the framework publishes after a turn no gesture started: the `apply` of a
 * `deliver`, a part of `loadInSteps` after a step, the flip that follows the browser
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

export class HistoryManager {
    public static NOOP = new HistoryManager()

    private __changeListenerMap = new Map<number, HistoryChangeListener>()

    private __listenerIdGen = 0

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
        return kind === 'flip' || kind === 'follow' || kind === 'redirect'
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
