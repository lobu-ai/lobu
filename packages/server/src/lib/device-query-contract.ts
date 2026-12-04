/** Storage metadata written by the server for a validated native manifest. */
const DEVICE_QUERY_ACTION_OPTION = 'x-lobu-device-query-action';

/** Private run metadata controlling temporary output delivery. */
export const DEVICE_QUERY_RESULT_KEY = 'temporary_device_query_result';
export const DEVICE_QUERY_INLINE_KEY = 'inline_device_query_result';

export function deviceQueryAction(options: unknown): string | undefined {
  const value = options && typeof options === 'object'
    ? (options as Record<string, unknown>)[DEVICE_QUERY_ACTION_OPTION]
    : undefined;
  return typeof value === 'string' && value ? value : undefined;
}

export function deviceQueryOptions(
  options: Record<string, unknown> | null | undefined,
  action: string,
): Record<string, unknown> {
  return { ...options, [DEVICE_QUERY_ACTION_OPTION]: action };
}
