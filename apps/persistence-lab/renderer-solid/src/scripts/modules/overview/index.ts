import { ViewFactory } from 'wdc-cube-solid'
import { OverviewScope } from 'wdc-persistence-lab-presentation/overview'

import { OverviewView } from './v-overview'

export function registerViews(rv = ViewFactory.register) {
    rv(OverviewScope, OverviewView)
}
