/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** A task scheduled for after the commit. It may be async; it is awaited before the next task starts. */
export type AfterCommitTask = () => void | Promise<void>

/**
 * The queue of `TransactionService.afterCommit` tasks of a physical transaction, and the common way to run them.
 *
 * Implementations keep one queue per physical transaction, call {@link AfterCommitTasks.add} while it is open and,
 * after the commit (with the connection returned and outside the transaction), {@link AfterCommitTasks.run}. If the
 * transaction is rolled back, they just discard the queue.
 *
 * It is not safe for concurrent flows, and does not need to be: a transaction is used by one flow at a time.
 */
export class AfterCommitTasks {
    /**
     * Where a failed task is reported. Defaults to `console.error` (present in browsers, workers and Node); replace it
     * to route the failure to the application's logger.
     */
    static onTaskError: (error: unknown) => void = (error) => {
        // `console` exists in every runtime this targets; the package compiles without DOM/Node typings.
        const host = globalThis as { console?: { error(...args: unknown[]): void } }
        host.console?.error('A task scheduled for after the commit failed', error)
    }

    private readonly tasks: AfterCommitTask[] = []

    /** Appends a task to the end of the queue. */
    add(task: AfterCommitTask): void {
        this.tasks.push(task)
    }

    /** Empties the queue and returns what was there, in scheduling order. */
    drain(): AfterCommitTask[] {
        return this.tasks.splice(0, this.tasks.length)
    }

    /** Empties the queue and runs what was there (see {@link AfterCommitTasks.runAll}). */
    run(): Promise<void> {
        return AfterCommitTasks.runAll(this.drain())
    }

    /**
     * Runs the tasks in order, one after the other. A failure — a throw or a rejected promise — goes to
     * {@link AfterCommitTasks.onTaskError} and does not stop the following ones: the commit has already happened, and
     * rethrowing would make the caller think the write failed. The returned promise never rejects.
     */
    static async runAll(tasks: Iterable<AfterCommitTask>): Promise<void> {
        for (const task of tasks) {
            try {
                await task()
            } catch (caught) {
                try {
                    AfterCommitTasks.onTaskError(caught)
                } catch {
                    // The reporter itself failed; rethrowing would still misreport the commit.
                }
            }
        }
    }
}
