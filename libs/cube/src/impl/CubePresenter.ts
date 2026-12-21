/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Logger } from './utils/Logger.js'
import { NOOP_VOID } from './utils/EmptyFunctions.js'
import { Application } from './Application.js'
import { Place } from './Place.js'
import { FlipIntent, ValidParamTypes } from './FlipIntent.js'
import { Scope } from './Scope.js'
import { ScopeUpdateManager } from './Presenter.js'
import { ChildPresenters } from './ChildPresenter.js'

import type { HistoryUpdateOptions } from './HistoryManager.js'
import {
    type ICubePresenter,
    type IDisposable,
    type IUpdateManager,
    type AlertSeverity,
    mkAction,
    deliverAnswer,
    dropDelivery,
    runLoad,
    type LoadBody,
    type DeliverAnswer
} from './IPresenter.js'

const LOG = Logger.get('CubePresenter')

export type PresenterContructor<A extends Application> = { new (app: A): ICubePresenter }

export const CubePresenterInternals = {
    uninitialized: true,
    release: NOOP_VOID as (this: ICubePresenter) => void
}

export class CubePresenter<A extends Application, S extends Scope> implements ICubePresenter {
    // :: Private Fields

    private readonly __app: A

    private readonly __scope: S

    private readonly __updateManager: IUpdateManager

    private readonly __beforeScopeUpdateListener: () => void

    private readonly __children = new ChildPresenters()

    private __updateCount = 0

    private __releasePhase = 0

    public constructor(app: A, scope: S) {
        if (CubePresenterInternals.uninitialized) {
            CubePresenterInternals.release = this.internalRelease
            CubePresenterInternals.uninitialized = false
        }

        this.__app = app
        this.__scope = scope

        this.__beforeScopeUpdateListener = () => {
            try {
                this.onBeforeScopeUpdate()
            } finally {
                this.__updateCount = 0
            }
        }

        this.__updateManager = new ScopeUpdateManager(scope)

        this.__updateManager.addOnBeforeScopeUpdateListener(this.__beforeScopeUpdateListener)
        this.__updateManager.update(scope)

        this.__scope.update = this.update
    }

    // :: IDisposable API

    private internalRelease(): void {
        try {
            this.release()
        } finally {
            this.__releasePhase = 2
        }
    }

    public release(): void {
        this.__releasePhase = 1
        this.__children.release()
        this.__scope.update = NOOP_VOID
        this.__scope.forceUpdate = NOOP_VOID
        this.__updateManager.release()
        this.__releasePhase = 2
    }

    // :: IPresenter API

    public get isReleasing(): boolean {
        return this.__releasePhase === 1
    }

    public get isReleased(): boolean {
        return this.__releasePhase > 0
    }

    public get scope(): S {
        return this.__scope
    }

    public get app(): A {
        return this.__app
    }

    public get updateManager(): IUpdateManager {
        return this.__updateManager
    }

    public unexpected(message: string, error: unknown): void {
        this.__app.unexpected(message, error)
    }

    public alert(severity: AlertSeverity, title: string, message: string, onClose?: () => Promise<void>) {
        this.__app.alert(severity, title, message, onClose)
    }

    public readonly update = this.doUpdate.bind(this)

    /**
     * Guards `fn` as an action of this presenter, bound to it: one turn at a time with
     * the rest of the application, its errors reported through `unexpected`, the scope
     * redrawn and the address refreshed after it, and dropped once this presenter is
     * released. `name` labels it in error reports - for a lambda, which has none.
     */
    // oxlint-disable-next-line typescript/no-explicit-any
    public action<T extends (...args: any[]) => any>(fn: T, name?: string): T {
        return mkAction(this, fn.bind(this) as T, name)
    }

    /**
     * Applies a service's answer as an action: once it arrives, in its own turn, after
     * any flip in progress, and not at all if this presenter was released meanwhile.
     * For a request nothing in the flip waits for; one the flip awaits writes directly.
     *
     * `answer` is the request already made, or a function that makes it. A function
     * runs outside the turns, so it may await one request after another - the next
     * depending on what the last returned - and return everything `apply` writes:
     * what goes to the server stays out, what writes to the scope goes in `apply`.
     * Under a `key`, only the last one asked for is applied; an older answer, or its
     * failure, is dropped.
     *
     *     this.deliver('page', async () => {
     *         const months = await service.months(year)
     *         const month = months.includes(this.scope.month) ? this.scope.month : 'ALL'
     *         return { months, month, summary: await service.summary(year, month) }
     *     }, ({ months, month, summary }) => {
     *         this.scope.months = months
     *         this.scope.month = month
     *         this.scope.summary = summary
     *     })
     */
    public deliver<T>(
        answer: DeliverAnswer<T>,
        apply: (value: T) => unknown,
        fail?: (caught: unknown) => unknown
    ): Promise<void>
    public deliver<T>(
        key: string,
        answer: DeliverAnswer<T>,
        apply: (value: T) => unknown,
        fail?: (caught: unknown) => unknown
    ): Promise<void>
    public deliver<T>(
        keyOrAnswer: string | DeliverAnswer<T>,
        answerOrApply: DeliverAnswer<T> | ((value: T) => unknown),
        applyOrFail?: ((value: T) => unknown) | ((caught: unknown) => unknown),
        fail?: (caught: unknown) => unknown
    ): Promise<void> {
        return typeof keyOrAnswer === 'string'
            ? deliverAnswer(
                  this,
                  keyOrAnswer,
                  answerOrApply as DeliverAnswer<T>,
                  applyOrFail as (value: T) => unknown,
                  fail
              )
            : deliverAnswer(
                  this,
                  undefined,
                  keyOrAnswer,
                  answerOrApply as (value: T) => unknown,
                  applyOrFail as ((caught: unknown) => unknown) | undefined
              )
    }

    /**
     * Drops the `deliver` in flight under `key`: its answer, or its failure, is not
     * applied when it arrives - a search cleared, a selection taken away, a load for an
     * address the screen has left. It opens no turn and publishes nothing, so it can be
     * called from anywhere, inside an action or not; with nothing in flight under the
     * key, it does nothing. A `deliver` asked for under the key afterwards runs as usual.
     */
    public dropDelivery(key: string): void {
        dropDelivery(this, key)
    }

    /**
     * Runs a load in several steps without holding the turn while it waits. The body
     * runs up to its first `step` in the turn of whoever called; `await step(request)`
     * lets go of the turn until the answer arrives, and what follows runs in a turn of
     * its own, as the `apply` of a `deliver`, redrawn at its end. It stops at its next
     * step once this presenter is released or a newer load under the same `key` has
     * started, so an old answer never writes over a new one; an error, in any part, is
     * reported as an action's. One step at a time: requests in flight together go in
     * one step (`step(Promise.all([a, b]))`).
     *
     * Do not await it from inside a turn. The promise is for tests and for code outside
     * any turn: it settles when the load has ended or stopped.
     *
     *     this.loadInSteps('page', async (step) => {
     *         this.scope.months = await step(service.months(year))
     *         this.scope.summary = await step(service.summary(year, this.scope.month))
     *     })
     *
     * @deprecated Since 1.8.0: give `deliver` a function that makes the requests one after
     * another and returns what `apply` writes, under a key for the last one to win. A load
     * that stops - its presenter released, a newer load under the key - leaves the step it
     * stopped at unsettled for good, so a `finally` in its body never runs: release what it
     * holds elsewhere (`release()`), not there.
     */
    public loadInSteps(body: LoadBody): Promise<void>
    public loadInSteps(key: string, body: LoadBody): Promise<void>
    public loadInSteps(keyOrBody: string | LoadBody, body?: LoadBody): Promise<void> {
        return typeof keyOrBody === 'string' ? runLoad(this, keyOrBody, body!) : runLoad(this, undefined, keyOrBody)
    }

    private doUpdate(optionalScope?: Scope) {
        this.__updateManager.update(optionalScope ?? this.scope)
        this.__updateCount++
    }

    public updateIfNotDirty(scope: Scope) {
        if (this.__updateCount === 0) {
            this.doUpdate(scope)
        }
    }

    public onBeforeScopeUpdate(): void {
        // NOOP
    }

    // :: ICubePresenter Api

    public async applyParameters(intent: FlipIntent, initialization: boolean, last: boolean): Promise<boolean> {
        LOG.debug(`applyParameters(intent=${intent}, initialization=${initialization}, last=${last}`)
        return true
    }

    // oxlint-disable-next-line typescript/no-unused-vars
    public publishParameters(intent: FlipIntent): void {
        // NOOP
    }

    public updateHistory(options?: HistoryUpdateOptions): void {
        this.__app.updateHistory(options)
    }

    /**
     * Releases `child` - a `ChildPresenter`, which adopts itself - along with this
     * presenter. Hands back what unties them, for a child released first.
     */
    public adopt(child: IDisposable): () => void {
        return this.__children.adopt(child)
    }

    /**
     * Runs `effect` once the flip in progress is committed, or at once when none is
     * running: see `Application.afterCommit`. What `applyParameters` starts and a
     * failed flip could not take back — a timer, a subscription, a request it does
     * not wait for — goes through here.
     *
     * It belongs to this presenter: if the flip commits without it - a redirect took
     * the trip elsewhere, a level it opened is not part of the place reached - it is
     * released, and the effect is dropped without running, so a request it would make
     * is never sent.
     */
    public afterCommit(effect: () => unknown): void {
        this.__app.afterCommit(() => (this.isReleased ? undefined : effect()))
    }

    public async flip(
        place: Place,
        args?: { params?: Record<string, ValidParamTypes>; attrs?: Record<string, unknown>; replace?: boolean }
    ): Promise<void> {
        // Returned, not just called: without it the caller's `await` resolved before
        // the navigation did, and a failure became an unhandled rejection instead of
        // reaching the caller's try/catch.
        return this.__app.flip(place, args)
    }

    public async flipToIntent(intent: FlipIntent): Promise<void> {
        return this.__app.flipToIntent(intent)
    }

    public async flipToIntentString(sIntent: string): Promise<void> {
        return this.__app.flipToIntentString(sIntent)
    }
}
