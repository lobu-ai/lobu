#!/usr/bin/env bun
/**
 * Adds words without accents to the search column of existing events. See
 * packages/server/src/events/backfill-folded-search-words.ts.
 *
 *   DATABASE_URL=... bun scripts/backfill-folded-search-words.ts            # count only
 *   DATABASE_URL=... bun scripts/backfill-folded-search-words.ts --execute  # write
 *
 * Options: --batch <rows>, --sleep <ms>, --max-batches <n>, --after <event id>.
 */

import { parseArgs } from "node:util";
import { getDb } from "../packages/server/src/db/client";
import { backfillFoldedSearchWords } from "../packages/server/src/events/backfill-folded-search-words";

const { values } = parseArgs({
  options: {
    execute: { type: "boolean", default: false },
    batch: { type: "string" },
    sleep: { type: "string" },
    "max-batches": { type: "string" },
    after: { type: "string" },
  },
});
const number = (value?: string) =>
  value === undefined ? undefined : Number(value);

const db = getDb();
try {
  const report = await backfillFoldedSearchWords({
    db,
    execute: values.execute,
    batchSize: number(values.batch),
    sleepMs: number(values.sleep),
    maxBatches: number(values["max-batches"]),
    afterId: values.after,
    log: console.log,
  });
  console.log(JSON.stringify({ execute: values.execute, ...report }));
} finally {
  await db.end();
}
