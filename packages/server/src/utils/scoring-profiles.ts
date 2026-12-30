type ScoringProfile =
  | 'engagement_percentile_content_60_40'
  | 'engagement_percentile_content_70_30_shortform'
  | 'inverse_rating_content_50_50'
  | 'inverse_rating_engagement_content_30_40_30'
  | 'inverse_rating_helpful_content_30_40_30'
  | 'inverse_rating_thumbs_content_30_40_30'
  | 'inverse_rating_votesum_content_30_40_30';

const SCORING_PROFILE_SQL_MAP: Record<ScoringProfile, string> = {
  engagement_percentile_content_60_40: `
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY f.score) * 100 * 0.6 +
    LEAST(f.content_length / 20.0, 100) * 0.4
  `,
  engagement_percentile_content_70_30_shortform: `
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY f.score) * 100 * 0.7 +
    LEAST(f.content_length / 2.8, 100) * 0.3
  `,
  inverse_rating_content_50_50: `
    (5.0 - COALESCE((f.metadata->>'rating')::numeric, 3)) / 4.0 * 100 * 0.5 +
    LEAST(f.content_length / 20.0, 100) * 0.5
  `,
  inverse_rating_engagement_content_30_40_30: `
    (5.0 - COALESCE((f.metadata->>'rating')::numeric, 3)) / 4.0 * 100 * 0.3 +
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY f.score) * 100 * 0.4 +
    LEAST(f.content_length / 20.0, 100) * 0.3
  `,
  inverse_rating_helpful_content_30_40_30: `
    (5.0 - COALESCE((f.metadata->>'rating')::numeric, 3)) / 4.0 * 100 * 0.3 +
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY COALESCE((f.metadata->>'helpful_count')::numeric, 0)) * 100 * 0.4 +
    LEAST(f.content_length / 20.0, 100) * 0.3
  `,
  inverse_rating_thumbs_content_30_40_30: `
    (5.0 - COALESCE((f.metadata->>'rating')::numeric, 3)) / 4.0 * 100 * 0.3 +
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY COALESCE((f.metadata->>'thumbs_up')::numeric, 0)) * 100 * 0.4 +
    LEAST(f.content_length / 20.0, 100) * 0.3
  `,
  inverse_rating_votesum_content_30_40_30: `
    (5.0 - COALESCE((f.metadata->>'rating')::numeric, 3)) / 4.0 * 100 * 0.3 +
    PERCENT_RANK() OVER (PARTITION BY f.connection_id ORDER BY COALESCE((f.metadata->>'vote_sum')::numeric, 0)) * 100 * 0.4 +
    LEAST(f.content_length / 20.0, 100) * 0.3
  `,
};

const DEFAULT_PROFILE_BY_CONNECTOR_KEY: Record<string, ScoringProfile> = {
  capterra: 'inverse_rating_helpful_content_30_40_30',
  g2: 'inverse_rating_content_50_50',
  github: 'engagement_percentile_content_60_40',
  glassdoor: 'inverse_rating_content_50_50',
  gmaps: 'inverse_rating_content_50_50',
  google_play: 'inverse_rating_thumbs_content_30_40_30',
  hackernews: 'engagement_percentile_content_60_40',
  ios_appstore: 'inverse_rating_votesum_content_30_40_30',
  reddit: 'engagement_percentile_content_60_40',
  trustpilot: 'inverse_rating_engagement_content_30_40_30',
  x: 'engagement_percentile_content_70_30_shortform',
};

const FALLBACK_PROFILE: ScoringProfile = 'engagement_percentile_content_60_40';

export function getScoringFormulaSql(profile: ScoringProfile): string {
  return SCORING_PROFILE_SQL_MAP[profile];
}

export function getDefaultScoringProfileForConnectorKey(
  connectorKey: string | null | undefined
): ScoringProfile {
  if (!connectorKey) return FALLBACK_PROFILE;
  const normalizedType = connectorKey.toLowerCase();
  return DEFAULT_PROFILE_BY_CONNECTOR_KEY[normalizedType] ?? FALLBACK_PROFILE;
}
