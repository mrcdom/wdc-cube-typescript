/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Collects the bound values of a statement while it is rendered: each value becomes a positional parameter
 * (`$1`, `$2`, …) in the order it is met, so a subquery anywhere in the tree keeps its values at the right position.
 */
export class RenderContext {
    readonly params: unknown[] = []

    /** Binds a value, returning its placeholder. */
    bind(value: unknown): string {
        this.params.push(value)
        return `$${this.params.length}`
    }
}

/** A piece of SQL: renders itself, binding its values into the context. */
export interface SqlNode {
    render(ctx: RenderContext): string
}

/** A statement rendered to text, with the values for its placeholders. */
export interface RenderedSql {
    readonly sql: string
    readonly params: readonly unknown[]
}

/** Quotes an identifier (`"EN_USER"`), doubling the quotes inside it. */
export function quoteName(name: string): string {
    return '"' + name.replaceAll('"', '""') + '"'
}

/** Quotes a text literal (`'abc'`), doubling the apostrophes inside it. */
export function quoteText(text: string): string {
    return "'" + text.replaceAll("'", "''") + "'"
}

/** Renders any node to text and parameters. */
export function renderSql(node: SqlNode): RenderedSql {
    const ctx = new RenderContext()
    const sql = node.render(ctx)
    return { sql, params: ctx.params }
}

export function isSqlNode(value: unknown): value is SqlNode {
    return typeof value === 'object' && value !== null && typeof (value as SqlNode).render === 'function'
}

/** Raw SQL text, inlined as is. Never build one from user input. */
export class RawSql implements SqlNode {
    constructor(readonly text: string) {}

    render(): string {
        return this.text
    }
}

/** A bound value. */
export class Param implements SqlNode {
    constructor(readonly value: unknown) {}

    render(ctx: RenderContext): string {
        return ctx.bind(this.value)
    }
}

/**
 * A template of SQL text and parts: strings are inlined, {@link SqlNode}s render in place, and any other value is
 * bound as a parameter.
 */
export class SqlTemplate implements SqlNode {
    readonly #strings: readonly string[]
    readonly #parts: readonly unknown[]

    constructor(strings: readonly string[], parts: readonly unknown[]) {
        this.#strings = strings
        this.#parts = parts
    }

    render(ctx: RenderContext): string {
        let out = this.#strings[0] ?? ''
        for (let i = 0; i < this.#parts.length; i++) {
            const part = this.#parts[i]
            out += isSqlNode(part) ? part.render(ctx) : ctx.bind(part)
            out += this.#strings[i + 1] ?? ''
        }
        return out
    }
}

/** Joins nodes with a separator. */
export class SqlList implements SqlNode {
    constructor(
        readonly nodes: readonly SqlNode[],
        readonly separator = ', '
    ) {}

    render(ctx: RenderContext): string {
        return this.nodes.map((n) => n.render(ctx)).join(this.separator)
    }
}
