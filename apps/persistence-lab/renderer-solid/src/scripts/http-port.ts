import type { LabCall, LabReply } from 'wdc-persistence-lab-model'
import type { LabPort } from 'wdc-persistence-lab-presentation'

/**
 * The lab's back end over HTTP, for the Docker mode: each call is a `POST <base>/<operation>` with its body, and the
 * answer comes back as the worker's would — a `LabReply` of the same id.
 */
export class HttpPort implements LabPort {
    private readonly listeners: ((event: { data: LabReply }) => void)[] = []

    constructor(private readonly path: string) {}

    postMessage(call: LabCall): void {
        const reply = (data: LabReply) => this.listeners.forEach((listener) => listener({ data }))
        fetch(`${import.meta.env.BASE_URL}${this.path}/${call.operation}`, { method: 'POST', body: call.body }).then(
            async (response) => {
                const text = await response.text()
                if (response.ok) reply({ id: call.id, ok: true, body: text })
                else reply({ id: call.id, ok: false, message: (JSON.parse(text) as { message: string }).message })
            },
            (caught: unknown) => reply({ id: call.id, ok: false, message: String(caught) })
        )
    }

    addEventListener(_type: 'message', listener: (event: { data: LabReply }) => void): void {
        this.listeners.push(listener)
    }
}
