import { CubePresenter, FlipIntent, Logger } from 'wdc-cube'

import { LIBRARIES, TRACKS, chaptersOf, type TrackId } from '../../catalog'
import { LabService } from '../../services'
import { ChapterKeys } from '../chapter/chapter.key'
import type { RootPresenter } from '../root.presenter'
import { OverviewKeys } from './overview.key'
import { ChapterCardScope, OverviewScope, OverviewTrackScope, TableRowScope } from './overview.scope'

const LOG = Logger.get('Lab.OverviewPresenter')

// @Inject
const service = LabService.INSTANCE

/** What each table of the lab is there to show. Not a system: every column earns its place by a feature. */
const PURPOSES: Readonly<Record<string, string>> = {
    category:
        'A tree (parent_id points to the same table) with a translated name; one category has no translation, to ' +
        'show the fallback.',
    tag: 'A unique name, and the far side of a many-to-many link.',
    product:
        'One column of every kind: bigint, text, an enum, NUMERIC, double, boolean, dates, timestamps with and ' +
        'without a zone, bytes, JSON; a nullable foreign key and a key with no foreign key at all.',
    product_tag: 'A link table whose primary key is composite: read as a Set of tags and as a list of tag ids.',
    product_note: 'An owned list ordered by position, with a text column per language.',
    stock_move: 'Enough rows to cross the row cap, to sum into a stock and to group by month.'
}

/** What each index of the search track is there to show. */
const INDEXES: Readonly<Record<string, string>> = {
    products:
        'One document per product, written from the rows: the category’s and the tags’ names copied in, both ' +
        'languages side by side, the notes as a nested list.',
    stock: 'The goods and their stock moves as parents and children of one index, each move in its product’s shard.',
    ledger: 'The stock moves as the facts of a dashboard, and the categories as a catalog in the same index.',
    stock_summary: 'A summary per product, keyed by the document’s id alone: a cache, with a validity.'
}

export class OverviewPresenter extends CubePresenter<RootPresenter, OverviewScope> {
    /** Which request is still allowed to speak. Never put back by a failed flip. */
    private pending = 0

    public constructor(app: RootPresenter) {
        super(app, new OverviewScope())
    }

    public override async applyParameters(intent: FlipIntent, initialization: boolean): Promise<boolean> {
        const keys = new OverviewKeys(this.app, intent)

        if (initialization) {
            this.scope.onRefresh = this.action(this.load)
            this.scope.tracks = TRACKS.map((track) => {
                const scope = new OverviewTrackScope()
                scope.title = track.title
                scope.summary = track.summary
                scope.libraries = track.libraries.map((library) => LIBRARIES[library])
                scope.chapters = chaptersOf(track.id).map((chapter) => {
                    const card = new ChapterCardScope()
                    card.identity = chapter.id
                    card.title = chapter.title
                    card.summary = chapter.summary
                    card.icon = chapter.icon
                    card.libraries = chapter.libraries.map((library) => LIBRARIES[library])
                    card.scenarios = chapter.scenarios.length
                    card.onOpen = this.action(async () => {
                        const target = new ChapterKeys(this.app)
                        target.chapter = chapter.id
                        target.scenario = undefined
                        await target.flip()
                    })
                    card.update = this.update
                    return card
                })
                scope.update = this.update
                return scope
            })
            LOG.info('Initialized')
        }

        this.app.markCurrent('overview')
        keys.parentSlot(this.scope)

        if (initialization) {
            await this.load()
        }
        return true
    }

    private async load() {
        const token = ++this.pending
        this.scope.loading = true
        this.scope.error = undefined
        try {
            const info = await service.fetchInfo()
            if (token !== this.pending) return
            this.scope.database = info.database
            this.scope.version = info.version
            this.scope.searchEngine = info.search.engine
            this.scope.searchVersion = info.search.version
            const row = (name: string, rows: number | undefined, purpose: string) => {
                const scope = new TableRowScope()
                scope.identity = name
                scope.name = name
                scope.rows = rows
                scope.purpose = purpose
                scope.update = this.update
                return scope
            }
            const counted = new Map(info.search.indexes.map((index) => [index.name, index.rows]))
            const rows: Record<TrackId, TableRowScope[]> = {
                sql: info.tables.map((table) => row(table.name, table.rows, PURPOSES[table.name] ?? '')),
                search: Object.entries(INDEXES).map(([name, purpose]) => row(name, counted.get(name), purpose))
            }
            // The scopes were built from TRACKS, in its order.
            TRACKS.forEach((spec, t) => {
                const track = this.scope.tracks[t]
                if (track) track.tables = rows[spec.id]
            })
        } catch (caught) {
            this.scope.error = caught instanceof Error ? caught.message : 'Could not reach the lab’s back end.'
        } finally {
            if (token === this.pending) this.scope.loading = false
        }
    }
}
