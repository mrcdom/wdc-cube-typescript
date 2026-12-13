import { ViewFactory } from 'wdc-cube-solid'

import { registerViews as registerChapterViews } from './chapter'
import { registerViews as registerRootViews } from './index'
import { registerViews as registerOverviewViews } from './overview'

export function registerAllViews() {
    const rv = ViewFactory.register

    registerRootViews(rv)
    registerOverviewViews(rv)
    registerChapterViews(rv)
}
