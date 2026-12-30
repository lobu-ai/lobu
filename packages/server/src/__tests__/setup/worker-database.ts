/** Point this worker at its own copy of the migrated database (see global-setup). */
import { inject } from 'vitest';
import { workerDatabaseUrl } from './test-db';

const databaseUrl = inject('databaseUrl');
if (databaseUrl) {
  process.env.DATABASE_URL = workerDatabaseUrl(databaseUrl, Number(process.env.VITEST_POOL_ID));
}
