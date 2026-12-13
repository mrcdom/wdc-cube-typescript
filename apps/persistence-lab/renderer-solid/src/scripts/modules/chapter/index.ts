import { ViewFactory } from 'wdc-cube-solid'
import { ChapterScope } from 'wdc-persistence-lab-presentation/chapter'

import { ChapterView } from './v-chapter'

export function registerViews(rv = ViewFactory.register) {
    rv(ChapterScope, ChapterView)
}
