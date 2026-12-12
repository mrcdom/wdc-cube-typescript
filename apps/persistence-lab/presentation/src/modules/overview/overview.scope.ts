import { Observable, observe, Scope } from 'wdc-cube'

/** One table of the lab: how many rows each backend holds, and what it is there to show. */
@Observable
export class TableRowScope extends Scope {
    @observe() name = ''
    @observe() sql = 0
    @observe() memory = 0
    @observe() purpose = ''
}

@Observable
export class ChapterCardScope extends Scope {
    @observe() title = ''
    @observe() summary = ''
    @observe() icon = ''
    @observe() libraries: string[] = []
    @observe() scenarios = 0

    onOpen = Scope.ASYNC_ACTION
}

@Observable
export class OverviewScope extends Scope {
    @observe() loading = true
    @observe() error?: string
    @observe() database = ''
    @observe() version = ''
    @observe() twoSessions = false
    @observe() tables: TableRowScope[] = []
    @observe() chapters: ChapterCardScope[] = []

    onRefresh = Scope.ASYNC_ACTION
}
