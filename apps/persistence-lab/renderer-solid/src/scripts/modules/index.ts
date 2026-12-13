import { ViewFactory } from 'wdc-cube-solid'
import { AlertScope, RootScope } from 'wdc-persistence-lab-presentation/root'

import { AlertView } from './v-alert'
import { RootView } from './v-root'

export { RootView } from './v-root'

export function registerViews(rv = ViewFactory.register) {
    rv(RootScope, RootView)
    rv(AlertScope, AlertView)
}
