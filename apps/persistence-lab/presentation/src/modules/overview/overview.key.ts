import type { RootPresenter } from '../root.presenter'
import { RootKeys } from '../root.key'

/** The first page: what the lab is, the tables it runs on, and the chapters. Takes no parameters of its own. */
export class OverviewKeys extends RootKeys {
    static readonly place = RootKeys.place.child('overview', async (app: RootPresenter) => {
        const { OverviewPresenter } = await import('./overview.presenter')
        return new OverviewPresenter(app)
    })
}
