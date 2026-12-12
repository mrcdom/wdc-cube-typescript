import { DEFAULT_DAY, type ProductAttributes, type ProductKind } from 'wdc-persistence-lab-model'

/**
 * The lab's data: the same rows for both backends, generated from a fixed seed — every start, and every reset,
 * gives the same database.
 *
 * The edge cases are planted on purpose, so each feature has something to show:
 *
 * - categories without a Portuguese name (the translation falls back to English) and root categories (a null key);
 * - products with no category (a null foreign key) and replacements pointing to products that do not exist (a loose
 *   reference);
 * - products whose `validUntil` is before, near and after the reference day (`situation`);
 * - products sold out or below zero (`stock`), products without a weight, a rating or a thumbnail (nulls in the
 *   aggregates).
 */

// :: Rows — the memory backend keeps exactly these; the SQL backend inserts them

export interface CategoryRow {
    id: number
    name: string
    namePt: string | null
    parentId: number | null
}

export interface TagRow {
    id: number
    name: string
}

export interface ProductRow {
    id: number
    sku: string
    name: string
    namePt: string | null
    kind: ProductKind
    /** `NUMERIC(12, 2)` as exact text. */
    price: string
    weightKg: number | null
    rating: number | null
    active: boolean
    releasedOn: string | null
    validUntil: string | null
    createdAt: Date
    updatedAt: Date | null
    thumbnail: Uint8Array | null
    attributes: ProductAttributes | null
    categoryId: number | null
    replacementId: number | null
}

export interface ProductTagRow {
    productId: number
    tagId: number
}

export interface ProductNoteRow {
    productId: number
    pos: number
    text: string
    textPt: string | null
}

export interface StockMoveRow {
    id: number
    productId: number
    quantity: number
    movedAt: Date
    note: string | null
}

export interface LabData {
    categories: CategoryRow[]
    tags: TagRow[]
    products: ProductRow[]
    productTags: ProductTagRow[]
    notes: ProductNoteRow[]
    moves: StockMoveRow[]
}

// :: The generator

/** mulberry32: a small, fast PRNG — the same sequence for the same seed. */
function random(seed: number) {
    let a = seed >>> 0
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return {
        next,
        int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
        chance: (p: number) => next() < p,
        pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
    }
}

type Words = readonly [en: string, pt: string | null]

interface CategorySeed {
    name: Words
    parent?: number
    kind: ProductKind
    nouns: readonly Words[]
}

/** Root categories first (ids 1–5), then their children (6–10). */
const CATEGORIES: readonly CategorySeed[] = [
    {
        name: ['Office', 'Escritório'],
        kind: 'GOOD',
        nouns: [
            ['Folder', 'Pasta'],
            ['Stapler', 'Grampeador']
        ]
    },
    {
        name: ['Kitchen', 'Cozinha'],
        kind: 'GOOD',
        nouns: [
            ['Mug', 'Caneca'],
            ['Kettle', 'Chaleira']
        ]
    },
    {
        name: ['Garden', 'Jardim'],
        kind: 'GOOD',
        nouns: [
            ['Planter', 'Vaso'],
            ['Hose', 'Mangueira']
        ]
    },
    // No Portuguese name: the translated read falls back to English.
    {
        name: ['Software', null],
        kind: 'DIGITAL',
        nouns: [
            ['Editor', 'Editor'],
            ['Backup', null]
        ]
    },
    {
        name: ['Services', 'Serviços'],
        kind: 'SERVICE',
        nouns: [
            ['Repair', 'Reparo'],
            ['Setup', 'Instalação']
        ]
    },
    {
        name: ['Paper', 'Papel'],
        parent: 1,
        kind: 'GOOD',
        nouns: [
            ['Notebook', 'Caderno'],
            ['Envelope', 'Envelope']
        ]
    },
    {
        name: ['Pens', 'Canetas'],
        parent: 1,
        kind: 'GOOD',
        nouns: [
            ['Pen', 'Caneta'],
            ['Marker', 'Marcador']
        ]
    },
    {
        name: ['Cookware', 'Panelas'],
        parent: 2,
        kind: 'GOOD',
        nouns: [
            ['Pan', 'Frigideira'],
            ['Pot', 'Panela']
        ]
    },
    {
        name: ['Tools', 'Ferramentas'],
        parent: 3,
        kind: 'GOOD',
        nouns: [
            ['Shovel', 'Pá'],
            ['Rake', 'Ancinho']
        ]
    },
    {
        name: ['Licences', 'Licenças'],
        parent: 4,
        kind: 'DIGITAL',
        nouns: [
            ['Licence', 'Licença'],
            ['Plan', 'Plano']
        ]
    }
]

/** The Portuguese adjective in the noun's gender: the feminine nouns of the seed end in -a or -ção, or are “Pá”. */
function agreeing(adjective: string, noun: string): string {
    const feminine = /(a|ção|á)$/.test(noun)
    return feminine && adjective.endsWith('o') ? `${adjective.slice(0, -1)}a` : adjective
}

const ADJECTIVES: readonly (Words & { colour: string })[] = [
    Object.assign(['Blue', 'Azul'] as const, { colour: '#3b82f6' }),
    Object.assign(['Red', 'Vermelho'] as const, { colour: '#ef4444' }),
    Object.assign(['Green', 'Verde'] as const, { colour: '#22c55e' }),
    Object.assign(['Black', 'Preto'] as const, { colour: '#1f2937' }),
    Object.assign(['Golden', 'Dourado'] as const, { colour: '#eab308' }),
    Object.assign(['Compact', 'Compacto'] as const, { colour: '#8b5cf6' }),
    Object.assign(['Classic', 'Clássico'] as const, { colour: '#0d9488' }),
    Object.assign(['Large', 'Grande'] as const, { colour: '#f97316' })
]

const TAGS = ['eco', 'bestseller', 'new', 'imported', 'fragile', 'gift', 'clearance', 'premium'] as const

const NOTES: readonly Words[] = [
    ['Ships in two days', 'Enviado em dois dias'],
    ['Assembly required', 'Requer montagem'],
    ['Hand wash only', 'Lavar à mão'],
    ['Includes a carrying case', 'Inclui estojo'],
    ['Refills sold separately', 'Refis vendidos à parte'],
    ['Limited edition', null]
]

const MOVE_NOTES = ['purchase', 'sale', 'return', 'adjustment', null] as const

const PRODUCT_COUNT = 120

function isoDay(date: Date): string {
    return date.toISOString().slice(0, 10)
}

function addDays(day: string, days: number): string {
    const date = new Date(day + 'T00:00:00Z')
    date.setUTCDate(date.getUTCDate() + days)
    return isoDay(date)
}

/** A thumbnail is a tiny SVG — bytes like any other, and the page can draw them. */
function thumbnail(colour: string, letter: string): Uint8Array {
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="6" ` +
        `fill="${colour}"/><text x="16" y="21" font-size="14" font-family="sans-serif" text-anchor="middle" ` +
        `fill="#fff">${letter}</text></svg>`
    return new TextEncoder().encode(svg)
}

function price(r: ReturnType<typeof random>, kind: ProductKind): string {
    const cents = kind === 'SERVICE' ? r.int(4000, 40000) : kind === 'DIGITAL' ? r.int(900, 19900) : r.int(150, 25000)
    return (cents / 100).toFixed(2)
}

export function generateLabData(): LabData {
    const r = random(20261212)

    const categories: CategoryRow[] = CATEGORIES.map((c, i) => ({
        id: i + 1,
        name: c.name[0],
        namePt: c.name[1],
        parentId: c.parent ?? null
    }))

    const tags: TagRow[] = TAGS.map((name, i) => ({ id: i + 1, name }))

    const products: ProductRow[] = []
    const productTags: ProductTagRow[] = []
    const notes: ProductNoteRow[] = []
    const moves: StockMoveRow[] = []

    for (let id = 1; id <= PRODUCT_COUNT; id++) {
        const categoryIndex = (id - 1) % CATEGORIES.length
        const category = CATEGORIES[categoryIndex]!
        const adjective = ADJECTIVES[Math.floor((id - 1) / CATEGORIES.length) % ADJECTIVES.length]!
        const noun = category.nouns[id % 2]!
        const kind = category.kind
        const physical = kind === 'GOOD'

        const released = new Date(Date.UTC(2024, 0, 1) + r.int(0, 1000) * 86_400_000)
        const createdAt = new Date(released.getTime() - r.int(1, 60) * 86_400_000 + r.int(0, 86_399) * 1000)

        // The situation against the reference day: a few expired, a few expiring, most with no end at all.
        let validUntil: string | null = null
        if (id % 9 === 0) validUntil = addDays(DEFAULT_DAY, -r.int(1, 200))
        else if (id % 11 === 0) validUntil = addDays(DEFAULT_DAY, r.int(1, 25))
        else if (id % 7 === 0) validUntil = addDays(DEFAULT_DAY, r.int(60, 400))

        products.push({
            id,
            sku: `${category.name[0].slice(0, 3).toUpperCase()}-${String(id).padStart(4, '0')}`,
            name: `${adjective[0]} ${noun[0]}`,
            // A product whose noun has no Portuguese word keeps no Portuguese name.
            namePt: noun[1] === null ? null : `${noun[1]} ${agreeing(adjective[1]!, noun[1])}`,
            kind,
            price: price(r, kind),
            weightKg: physical ? Math.round(r.next() * 5000 + 50) / 1000 : null,
            rating: r.chance(0.8) ? r.int(1, 5) : null,
            active: id % 13 !== 0,
            releasedOn: isoDay(released),
            validUntil,
            createdAt,
            updatedAt: r.chance(0.7) ? new Date(createdAt.getTime() + r.int(1, 300) * 86_400_000) : null,
            thumbnail: id % 6 === 0 ? null : thumbnail(adjective.colour, noun[0].charAt(0)),
            attributes: physical
                ? {
                      color: adjective[0].toLowerCase(),
                      sizes: r.chance(0.5) ? ['S', 'M', 'L'].slice(0, r.int(1, 3)) : undefined,
                      warrantyMonths: r.pick([0, 6, 12, 24]),
                      dimensions: { width: r.int(5, 60), height: r.int(5, 60), depth: r.int(1, 30) }
                  }
                : kind === 'DIGITAL'
                  ? { warrantyMonths: 0 }
                  : null,
            // Every 17th product has no category: a null foreign key.
            categoryId: id % 17 === 0 ? null : categoryIndex + 1,
            replacementId: null
        })

        for (const tag of tags) {
            if (r.chance(0.18)) productTags.push({ productId: id, tagId: tag.id })
        }

        const noteCount = r.int(0, 3)
        for (let pos = 1; pos <= noteCount; pos++) {
            const note = NOTES[(id + pos) % NOTES.length]!
            notes.push({ productId: id, pos, text: note[0], textPt: note[1] })
        }

        if (physical) {
            let balance = 0
            const count = r.int(10, 26)
            for (let i = 0; i < count; i++) {
                const incoming = balance <= 0 || r.chance(0.45)
                const quantity = incoming ? r.int(5, 40) : -r.int(1, Math.max(1, balance + (id % 10 === 0 ? 30 : 0)))
                balance += quantity
                moves.push({
                    id: moves.length + 1,
                    productId: id,
                    quantity,
                    movedAt: new Date(Date.UTC(2026, 0, 1) + r.int(0, 340) * 86_400_000 + r.int(0, 86_399) * 1000),
                    note: r.pick(MOVE_NOTES)
                })
            }
        }
    }

    // Replacements: most point to a product that exists; three point to one that never did — a loose reference.
    for (const product of products) {
        if (product.id % 10 === 0) product.replacementId = product.id + 1 <= PRODUCT_COUNT ? product.id + 1 : 1
    }
    for (const id of [5, 25, 45]) products[id - 1]!.replacementId = 9000 + id

    // In time order, as a stock ledger is written: the ids follow the dates.
    moves.sort((a, b) => a.movedAt.getTime() - b.movedAt.getTime() || a.productId - b.productId)
    moves.forEach((move, i) => (move.id = i + 1))

    return { categories, tags, products, productTags, notes, moves }
}
