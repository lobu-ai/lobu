/**
 * The Watch feed records the user's question while they type. Submissions
 * are separate events. Match the producer's fields, never the field label,
 * title, site or text. This applies to existing captures too.
 */
export const capturedInputSql = `(f.semantic_type = 'watch_observation'
  AND f.origin_type = 'watch_observation'
  AND f.metadata @> '{"source":"chrome_watch","event_type":"input"}'::jsonb)`;
