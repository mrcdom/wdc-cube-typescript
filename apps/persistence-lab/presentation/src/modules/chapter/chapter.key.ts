import type { RootPresenter } from '../root.presenter'
import { RootKeys } from '../root.key'

/** Prefix for the names in this file - unique in the application. */
const PREFIX = 'ch'

/** Parameters: they go into the address. */
const P = {
    Chapter: `${PREFIX}-id`,
    Scenario: `${PREFIX}-run`,
    /** One per input of the scenario: `ch-in-productId`, `ch-in-criteria`… */
    input: (name: string) => `${PREFIX}-in-${name}`
} as const

/**
 * A chapter of the lab, the scenario open in it, and that scenario's inputs.
 *
 * The inputs are parameters, so the address is the experiment: a link opens the same scenario with the same inputs,
 * in the same language, on the same day — and runs it again. An input left at its initial value is absent.
 */
export class ChapterKeys extends RootKeys {
    static readonly place = RootKeys.place.child('chapter', async (app: RootPresenter) => {
        const { ChapterPresenter } = await import('./chapter.presenter')
        return new ChapterPresenter(app)
    })

    // :: chapter

    public get chapter(): string | undefined {
        return this._intent.getParameterAsString(P.Chapter)
    }

    public set chapter(value: string | undefined) {
        this._intent.setParameter(P.Chapter, value)
    }

    // :: scenario

    public get scenario(): string | undefined {
        return this._intent.getParameterAsString(P.Scenario)
    }

    public set scenario(value: string | undefined) {
        this._intent.setParameter(P.Scenario, value)
    }

    // :: inputs

    public input(name: string): string | undefined {
        return this._intent.getParameterAsString(P.input(name))
    }

    public setInput(name: string, value: string | undefined): void {
        this._intent.setParameter(P.input(name), value)
    }
}
