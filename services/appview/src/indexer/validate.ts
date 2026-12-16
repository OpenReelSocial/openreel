import { jsonToLex } from '@atproto/lexicon'
import { lexicons } from '@openreel/lexicons'

/**
 * Validates a record against its Lexicon, or returns `undefined`. Jetstream
 * delivers records in their JSON form (`$link`, `$bytes`), which is converted
 * to the in-memory form the validator expects.
 */
export function validRecord<T>(nsid: string, json: Record<string, unknown>): T | undefined {
  try {
    return lexicons.assertValidRecord(nsid, jsonToLex(json)) as T
  } catch {
    return undefined
  }
}

export function parseDate(value: string): Date | undefined {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}
