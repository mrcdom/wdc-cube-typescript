/**
 * Hands SolidJS the instrumentation of every scope, before any scope exists: `@Observable` installs a class's
 * accessors the first time one of its instances is built, so whoever decides what they do has to say so before then.
 */
import { useSolidScopes } from 'wdc-cube-solid'

useSolidScopes()
