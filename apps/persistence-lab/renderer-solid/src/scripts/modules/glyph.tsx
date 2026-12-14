import { type JSX } from '@solidjs/web'

/** Line icons, 24×24, drawn with the current colour. */
const GLYPHS: Record<string, string> = {
    home: 'M3 11 12 4l9 7M5 10v10h14V10',
    columns: 'M4 4h16v16H4zM9.3 4v16M14.7 4v16',
    eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    filter: 'M3 5h18l-7 8v6l-4 2v-8Z',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-4-4',
    pages: 'M7 3h10v18H7zM4 6v12M20 6v12',
    link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
    globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c2.5 2.5 3.6 5.5 3.6 9s-1.1 6.5-3.6 9c-2.5-2.5-3.6-5.5-3.6-9S9.5 5.5 12 3Z',
    merge: 'M6 3v6a6 6 0 0 0 6 6h6M6 21v-6M15 12l3 3-3 3',
    sigma: 'M18 5H6l6 7-6 7h12',
    chart: 'M4 20V11M10 20V5M16 20v-6M21 20H3',
    pencil: 'M4 20h4L19 9l-4-4L4 16ZM13.5 6.5l4 4',
    shield: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6Z',
    code: 'm8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
    play: 'M7 4v16l13-8Z',
    reset: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5',
    database:
        'M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3ZM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'
}

export function Glyph(props: { name: string; size?: number }): JSX.Element {
    return (
        <svg
            width={props.size ?? 16}
            height={props.size ?? 16}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
        >
            <path d={GLYPHS[props.name] ?? GLYPHS.code} />
        </svg>
    )
}
