import { Observable, observe, Scope } from 'wdc-cube'

/** One table or index of the lab: how many rows it holds, and what it is there to show. */
@Observable
export class TableRowScope extends Scope {
    @observe() name = ''
    /** Undefined for an index the scenarios write the first time they need it. */
    @observe() rows?: number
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

/** A track: the kind of repository, what it runs on, and its chapters. */
@Observable
export class OverviewTrackScope extends Scope {
    @observe() title = ''
    @observe() summary = ''
    @observe() libraries: string[] = []
    /** The tables of the SQL track, the indexes of the search track. */
    @observe() tables: TableRowScope[] = []
    @observe() chapters: ChapterCardScope[] = []
}

@Observable
export class OverviewScope extends Scope {
    @observe() loading = true
    @observe() error?: string
    @observe() database = ''
    @observe() version = ''
    /** `Orama` beside PGlite, `Elasticsearch` in the Docker mode. */
    @observe() searchEngine = ''
    @observe() searchVersion = ''
    @observe() tracks: OverviewTrackScope[] = []

    onRefresh = Scope.ASYNC_ACTION
}
