import { getTestDb } from './test-db';

/**
 * Run `checkIn` while another session holds a device connector's autowire lock,
 * and fail as soon as it queues behind that lock. A check-in with nothing to
 * write must finish: every device of one user shares the key, so a needless
 * wait here is what makes a whole fleet poll in single file.
 */
export async function withoutWaitingForAutowireLock<T>(
  userId: string,
  connectorKey: string,
  checkIn: () => Promise<T>
): Promise<T> {
  const sql = getTestDb();
  const lockKey = `${userId}:${connectorKey}`;
  let running: Promise<T> | undefined;
  try {
    return await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('lobu:autowire'), hashtext(${lockKey}))`;
      let settled = false;
      running = checkIn().finally(() => {
        settled = true;
      });
      running.catch(() => undefined);
      while (!settled) {
        const [row] = (await sql`
          SELECT count(*)::int AS waiting
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND NOT granted
            AND objsubid = 2
            AND classid::bigint = (hashtext('lobu:autowire')::bigint & 4294967295)
            AND objid::bigint = (hashtext(${lockKey})::bigint & 4294967295)
        `) as unknown as Array<{ waiting: number }>;
        if (Number(row.waiting) > 0) {
          throw new Error(`check-in queued behind the autowire lock for ${connectorKey}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return running;
    });
  } finally {
    // The lock is released by now; let a queued check-in finish before the next test.
    await running?.catch(() => undefined);
  }
}
