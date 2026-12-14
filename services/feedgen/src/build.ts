import type { FeedDefinition } from './config.ts'
import {
  chronological,
  following,
  NO_LABEL_POLICY,
  socialDiscovery,
  weighted,
  type Feed,
  type LabelPolicy,
} from './feeds.ts'
import { personalized } from './personalized.ts'

/**
 * Builds each configured feed, keyed by ID (the generator record's rkey).
 * `policy` applies to the discovery feeds (chronological, social discovery,
 * personalized, and weighted), not Following: there the viewer chose whose
 * videos to see.
 */
export function buildFeeds(
  definitions: FeedDefinition[],
  policy: LabelPolicy = NO_LABEL_POLICY,
): Record<string, Feed> {
  return Object.fromEntries(
    definitions.map((def) => {
      switch (def.ranking.type) {
        case 'chronological':
          return [def.id, chronological(policy)]
        case 'following':
          return [def.id, following]
        case 'socialDiscovery':
          return [def.id, socialDiscovery(policy)]
        case 'contentBased':
        case 'collaborative':
        case 'hybrid':
          return [def.id, personalized(def.ranking.type, policy)]
        case 'weighted':
          return [def.id, weighted(def.ranking.weights, policy)]
      }
    }),
  )
}
