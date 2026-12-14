// The official client the tests talk to Elasticsearch with: the 9.x client, or the 8.19 one with WDC_ES_CLIENT=8
// (the library takes both as its peer dependency). Both expose what the tests use under the same names.
import { Client } from '@elastic/elasticsearch'
import { Client as Client8 } from 'elasticsearch-client-8'

/** The major version of the client the tests use: 9 by default, 8 with WDC_ES_CLIENT=8. */
export const ES_CLIENT_MAJOR = process.env.WDC_ES_CLIENT === '8' ? 8 : 9

/** A client of the chosen version, typed as the 9.x client the tests are written against. */
export function esTestClient(node: string): Client {
    return ES_CLIENT_MAJOR === 8 ? (new Client8({ node }) as unknown as Client) : new Client({ node })
}
