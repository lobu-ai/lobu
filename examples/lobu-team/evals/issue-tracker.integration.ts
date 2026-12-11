import type { ReactionClient } from "@lobu/connector-sdk";
import { beforeEach, expect, it } from "vitest";
import {
  cleanupTestDatabase,
  getTestDb,
} from "../../../packages/server/src/__tests__/setup/test-db";
import {
  createTestAgent,
  createAutomationResultRun,
  seedOwnerContext,
} from "../../../packages/server/src/__tests__/setup/test-fixtures";
import type { Env } from "../../../packages/server/src/index";
import { buildClientSDK } from "../../../packages/server/src/sandbox/client-sdk";
import trackIssues, {
  healthSnapshotSql,
  RULES,
  readHealthSnapshot,
  runIssueTracker,
} from "../issue-tracker.reaction";
import config from "../lobu.config";
import { configureIssueRepair } from "../scripts/configure-issue-repair";

beforeEach(cleanupTestDatabase);

/**
 * The production health source is an allowlist role: whole tables for
 * organization, member and runs, and column grants that leave out secrets and
 * script bodies (automations.execution_config, connections.credentials,
 * feeds.config). Reading as a superuser hid a snapshot that needed an
 * ungranted column, so every health read here goes through the same grants.
 * A new snapshot column needs a production grant and an entry here.
 */
async function healthSourceReader(sql: ReturnType<typeof getTestDb>) {
  const role = "synthetic_health_reader";
  await sql.unsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}')
    THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
  for (const grant of [
    "USAGE ON SCHEMA public",
    "SELECT ON organization, member, runs",
    "SELECT (id, organization_id, name, status, triggers, tags, schedule_auto_paused_at, consecutive_scheduled_failures, next_run_at, last_run_completed_at, managed_agent_id, device_worker_id, created_by) ON automations",
    "SELECT (id, organization_id, status) ON auth_profiles",
    "SELECT (id, organization_id, connection_id, display_name, feed_key, status, schedule, consecutive_failures, next_run_at, last_sync_status, last_sync_at, deleted_at) ON feeds",
    "SELECT (id, organization_id, slug, display_name, status, visibility, created_by, auth_profile_id, deleted_at) ON connections",
  ])
    await sql.unsafe(`GRANT ${grant} TO ${role}`);
  return (text: string) =>
    sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      return tx.unsafe(text);
    });
}

const FINGERPRINT = "0123456789abcdef0123456789abcdef";

/** The ClickHouse read is the only stubbed edge: its SQL is ClickHouse's. */
function occurrenceRow(
  lastSeen: string,
  releases = ["rel-a"],
  fingerprint = FINGERPRINT
) {
  return {
    fingerprint,
    kind: "system",
    issue_title: "Error: Invalid encrypted format",
    issue_culprit: "log worker-auth",
    message: "Invalid encrypted format",
    first_seen_at: "2026-11-04T09:00:00.000Z",
    last_seen_at: lastSeen,
    seen_2h: "4",
    seen_24h: "4",
    seen_14d: "4",
    max_orgs: "1",
    // Pageable reach: the regression below must clear the alert threshold.
    max_users: String(RULES.highMinUsers),
    releases_2h: releases,
    last_release: releases.at(-1),
    sample_trace_id: "synthetic-trace",
  };
}

it("creates, refreshes and regresses one issue per fingerprint without touching triage", async () => {
  const { ctx, org } = await seedOwnerContext();
  const sdk = buildClientSDK(ctx, {} as Env);
  const issueType = config.entities?.find((type) => type.key === "issue");
  if (!issueType) throw new Error("issue type missing from lobu.config");
  await sdk.entitySchema.createType({
    slug: issueType.key,
    name: issueType.name ?? "Issue",
    metadata_schema: { type: "object", properties: issueType.properties },
  });

  let clickhouse = [occurrenceRow(new Date().toISOString())];
  let failNextAlert = false;
  const client = {
    ...sdk,
    notifications: {
      ...sdk.notifications,
      send: (input: Parameters<typeof sdk.notifications.send>[0]) => {
        if (!failNextAlert) return sdk.notifications.send(input);
        failNextAlert = false;
        return Promise.reject(new Error("delivery unavailable"));
      },
    },
    query: (sql: string, options?: { connection?: string }) =>
      options?.connection === "lobu-analytics"
        ? Promise.resolve(clickhouse)
        : sdk.query(sql, options),
  } as unknown as ReactionClient;
  const run = (dryRun: boolean) =>
    runIssueTracker(
      {
        window: {
          run_id: 1,
          automation_id: 1,
          window_start: new Date().toISOString(),
          window_end: new Date().toISOString(),
        },
      } as Parameters<typeof runIssueTracker>[0],
      client,
      dryRun
    );
  const sql = getTestDb();
  const issues = () =>
    sql`SELECT e.id, e.slug, e.name, e.metadata FROM entities e
        JOIN entity_types t ON t.id = e.entity_type_id
        WHERE e.organization_id = ${org.id} AND t.slug = 'issue' AND e.deleted_at IS NULL`;

  // Dry run plans the create and writes nothing.
  expect(await run(true)).toMatchObject({ dry_run: true, created: 1 });
  expect(await issues()).toHaveLength(0);

  expect(await run(false)).toMatchObject({ created: 1, updated: 0 });
  const [created] = await issues();
  expect(created).toMatchObject({
    slug: `issue-${FINGERPRINT}`,
    name: "Error: Invalid encrypted format",
    metadata: {
      fingerprint: FINGERPRINT,
      status: "new",
      kind: "system",
      seen_24h: 4,
    },
  });
  // Every status write is stamped in the same write, alerted or not.
  expect(
    Date.parse(created.metadata.status_changed_at as string)
  ).toBeGreaterThan(Date.parse(created.metadata.first_seen as string));

  // An agent triages and a person resolves it; the next run only refreshes.
  const resolvedAt = new Date(Date.now() - 60_000).toISOString();
  await sdk.entities.update({
    entity_id: created.id,
    metadata: {
      triage_summary: "Worker secret rotated",
      status: "resolved",
      resolved_at: resolvedAt,
    },
  });
  clickhouse = [occurrenceRow(new Date(Date.now() - 120_000).toISOString())];
  expect(await run(false)).toMatchObject({ created: 0, updated: 1, alerts: 0 });

  // Seen again after the resolution. A failed alert leaves the status alone,
  // so the retry still alerts; then: regressed, triage kept, one record.
  clickhouse = [occurrenceRow(new Date().toISOString(), ["rel-a", "rel-b"])];
  failNextAlert = true;
  await expect(run(false)).rejects.toThrow(/delivery unavailable/);
  expect((await issues())[0].metadata.status).toBe("resolved");
  expect(await run(false)).toMatchObject({ created: 0, updated: 1, alerts: 1 });
  // Delivered once: the rejected send stored nothing, the retry one alert.
  const delivered = await sql`SELECT id FROM events
      WHERE organization_id = ${org.id}
        AND metadata->>'_lobu_idempotency_key' = ${`issue:${FINGERPRINT}:regressed:${resolvedAt}`}`;
  expect(delivered).toHaveLength(1);
  const after = await issues();
  expect(after).toHaveLength(1);
  expect(after[0].metadata).toMatchObject({
    status: "regressed",
    triage_summary: "Worker secret rotated",
    resolved_at: resolvedAt,
    last_release: "rel-b",
  });
  expect(after[0].metadata.status_changed_at).toBe(
    after[0].metadata.regressed_at
  );

  // Moved back to resolved on the board: only status changes. The run stamps
  // the resolution instead of re-alerting off the stale resolved_at.
  await sdk.entities.update({
    entity_id: created.id,
    metadata: { status: "resolved" },
  });
  expect(await run(false)).toMatchObject({ created: 0, updated: 1, alerts: 0 });
  const [reResolved] = await issues();
  expect(reResolved.metadata.status).toBe("resolved");
  // The board's move is observed by this run, which stamps when it saw it.
  expect(reResolved.metadata.status_changed_at).toBe(
    reResolved.metadata.resolved_at
  );
  expect(Date.parse(reResolved.metadata.resolved_at as string)).toBeGreaterThan(
    Date.parse(reResolved.metadata.regressed_at as string)
  );

  // A deleted issue keeps its slug: the fingerprint stays suppressed instead
  // of failing every run on a duplicate create.
  await sql`UPDATE entities SET deleted_at = NOW() WHERE id = ${created.id}`;
  clickhouse = [occurrenceRow(new Date().toISOString(), ["rel-b"])];
  expect(await run(false)).toMatchObject({
    issues: 0,
    created: 0,
    updated: 0,
  });

  // One failed write must not hold back the rest of the run. Another record
  // already holds the second fingerprint's slug, so only its create fails.
  const blocked = "1".repeat(32);
  const fresh = "2".repeat(32);
  await sdk.entitySchema.createType({
    slug: "note",
    name: "Note",
    metadata_schema: { type: "object", properties: {} },
  });
  await sdk.entities.create({
    entity_type: "note",
    name: "Squatter",
    slug: `issue-${blocked}`,
  });
  clickhouse = [
    occurrenceRow(new Date().toISOString(), ["rel-b"], blocked),
    occurrenceRow(new Date().toISOString(), ["rel-b"], fresh),
  ];
  await expect(run(false)).rejects.toThrow(
    /^1 of 2 issue changes failed: create 1{32}/
  );
  expect((await issues()).map((row) => row.slug)).toEqual([`issue-${fresh}`]);

  const broad = "3".repeat(32);
  clickhouse = [
    {
      ...occurrenceRow(new Date().toISOString(), ["rel-b"], broad),
      max_orgs: "10",
    },
  ];
  failNextAlert = true;
  await expect(run(false)).rejects.toThrow(/delivery unavailable/);
  expect(
    (await issues()).find((r) => r.slug === `issue-${broad}`)?.metadata.priority
  ).toBe("critical");
});

it("persists deferrals across sweeps and admits critical issues during a full hour", async () => {
  const { ctx, org } = await seedOwnerContext();
  const sdk = buildClientSDK(ctx, {} as Env);
  const tracker = await sdk.automations.create({
    slug: "tracker",
    name: "Tracker",
    prompt: "Synthetic tracker run",
  });
  if (!("automation_id" in tracker)) throw new Error("Unexpected approval");
  const type = config.entities!.find((t) => t.key === "issue")!;
  await sdk.entitySchema.createType({
    slug: type.key,
    name: "Issue",
    metadata_schema: { type: "object", properties: type.properties },
  });
  const now = new Date();
  const fp = (n: number) => n.toString(16).padStart(32, "0");
  const row = (n: number) => ({
    ...occurrenceRow(now.toISOString(), ["rel"], fp(n)),
    possible_orgs: "1",
  });
  let rows = Array.from({ length: 7 }, (_, i) => row(i + 1));
  let reachUnavailable = false;
  const client = {
    ...sdk,
    query: async (sql: string, options?: { connection?: string }) => {
      if (!options?.connection) return sdk.query(sql, options);
      if (!sql.includes("observability.issue_events(")) return rows;
      if (reachUnavailable)
        throw new Error("ClickHouse reach lookup unavailable");
      return [{ orgs_max: 10, users_max: 3 }];
    },
  } as unknown as ReactionClient;
  const run = async () => {
    const runId = await createAutomationResultRun({
      automationId: Number(tracker.automation_id),
      organizationId: org.id,
      windowStart: now,
      windowEnd: now,
    });
    const sql = getTestDb();
    await sql`UPDATE runs SET status='running' WHERE id=${runId}`;
    const result = await runIssueTracker(
      {
        window: { automation_id: Number(tracker.automation_id), run_id: runId },
      } as never,
      client,
      false
    );
    await createAutomationResultRun({
      automationId: Number(tracker.automation_id),
      organizationId: org.id,
      windowStart: now,
      windowEnd: now,
      runId,
      extractedData: result,
    });
    return result;
  };
  expect(await run()).toMatchObject({ created: 5, deferred: 2 });
  rows = [
    row(6),
    row(7),
    { ...row(8), seen_24h: "120" },
    { ...row(9), max_orgs: "6", possible_orgs: "12" },
  ];
  expect(await run()).toMatchObject({ created: 1, deferred: 3 });
  const sql = getTestDb();
  const [critical] =
    await sql`SELECT metadata FROM entities WHERE organization_id = ${org.id} AND slug = ${`issue-${fp(9)}`}`;
  expect(critical.metadata.priority).toBe("critical");
  // Two creations leave the trailing hour. One routine slot is now free.
  await sql`UPDATE entities SET created_at=now()-interval '2 hours' WHERE organization_id=${org.id} AND slug IN (${`issue-${fp(1)}`},${`issue-${fp(2)}`})`;
  expect(await run()).toMatchObject({ created: 1, deferred: 2 });
  const [admitted] =
    await sql`SELECT slug FROM entities WHERE organization_id = ${org.id} AND slug = ${`issue-${fp(6)}`}`;
  expect(admitted?.slug).toBe(`issue-${fp(6)}`);

  rows = [
    { ...row(7), max_orgs: "6", possible_orgs: "12" },
    { ...row(11), max_orgs: "12", possible_orgs: "12" },
  ];
  reachUnavailable = true;
  expect(await run()).toMatchObject({
    created: 1,
    deferred_fingerprints: [fp(7)],
    reach_lookup_failures: [fp(7)],
  });
  const tracked = () =>
    sql`SELECT slug, metadata->>'priority' AS priority FROM entities
        WHERE organization_id = ${org.id} AND slug IN (${`issue-${fp(7)}`}, ${`issue-${fp(11)}`})
        ORDER BY slug`;
  expect(await tracked()).toEqual([
    { slug: `issue-${fp(11)}`, priority: "critical" },
  ]);

  reachUnavailable = false;
  expect(await run()).toMatchObject({ created: 1, reach_lookup_failures: [] });
  expect(await tracked()).toEqual([
    { slug: `issue-${fp(7)}`, priority: "critical" },
    { slug: `issue-${fp(11)}`, priority: "critical" },
  ]);
});

it("files silent overdue work in owned scope and requires successful recovery", async () => {
  const { ctx, org, user } = await seedOwnerContext();
  const sdk = buildClientSDK(ctx, {} as Env);
  const sql = getTestDb();
  const healthRead = await healthSourceReader(sql);
  const issueType = config.entities!.find((type) => type.key === "issue")!;
  await sdk.entitySchema.createType({
    slug: "issue",
    name: "Issue",
    metadata_schema: { type: "object", properties: issueType.properties },
  });
  const created = await sdk.automations.create({
    slug: "silent-external",
    name: "Silent external work",
    prompt: "Process due work",
    triggers: [
      {
        kind: "schedule",
        cron: "0 * * * *",
        timezone: "UTC",
        skip_if_unchanged: false,
      },
    ],
  });
  if (!("automation_id" in created)) throw new Error("Unexpected approval");
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '2 hours' WHERE id = ${Number(created.automation_id)}`;
  const client = {
    ...sdk,
    query: async (text: string, options?: { connection?: string }) =>
      options?.connection === "lobu-analytics"
        ? []
        : options?.connection === "health-source"
          ? healthRead(text)
          : sdk.query(text, options),
  } as unknown as ReactionClient;
  const context = {
    organization_id: org.id,
    window: { automation_id: Number(created.automation_id), run_id: 1 },
  } as Parameters<typeof trackIssues>[0];
  const health = { workspaces: [org.slug], connection: "health-source" };
  const run = (dryRun = false) =>
    dryRun
      ? runIssueTracker(context, client, true, {
          ...health,
          ownerUserId: user.id,
        })
      : trackIssues(context, client, { health });
  const issues = () => sdk.entities.list({ entity_type: "issue" });
  await run(true);
  expect((await issues()).entities).toHaveLength(0);
  await run();
  let items = (await issues()).entities;
  expect(items).toHaveLength(1);
  expect(items[0].metadata).toMatchObject({ status: "new", kind: "system" });
  expect(items[0].name).toContain("Silent external work");
  await run();
  expect((await issues()).entities).toHaveLength(1);
  // Merely moving the due time is not evidence that the work ran.
  await sql`UPDATE automations SET next_run_at = NOW() + INTERVAL '1 hour' WHERE id = ${Number(created.automation_id)}`;
  await run();
  expect((await issues()).entities[0]!.metadata!.status).not.toBe("resolved");
  await sql`UPDATE automations SET last_run_completed_at = NOW() WHERE id = ${Number(created.automation_id)}`;
  await run();
  expect((await issues()).entities[0]!.metadata!.status).toBe("resolved");
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '2 hours' WHERE id = ${Number(created.automation_id)}`;
  await run();
  items = (await issues()).entities;
  expect(items).toHaveLength(1);
  expect(items[0]!.metadata!.status).toBe("regressed");
  // Retry claims can change last_sync_status to pending; the failure streak
  // must keep the issue visible until an actual successful sync.
  const [connection] =
    await sql`INSERT INTO connections (organization_id,connector_key,slug,display_name,status,created_by,visibility)
    VALUES (${org.id},'synthetic.source','synthetic-source','Synthetic source','active',${user.id},'org') RETURNING id`;
  const [feed] =
    await sql`INSERT INTO feeds (organization_id,connection_id,feed_key,status,consecutive_failures,last_sync_status)
    VALUES (${org.id},${connection.id},'items','active',3,'pending') RETURNING id`;
  await run();
  items = (await issues()).entities;
  expect(items).toHaveLength(2);
  const feedIssue = items.find((i) =>
    String(i.metadata?.culprit).endsWith(`:feed:${feed.id}`)
  )!;
  await sdk.entities.update({
    entity_id: Number(feedIssue.id),
    metadata: { triage_summary: "Keep this investigation" },
  });
  await sql`UPDATE feeds SET consecutive_failures=0,last_sync_status='success',last_sync_at=NOW() WHERE id=${feed.id}`;
  await run();
  const recovered = (await issues()).entities.find(
    (i) => i.id === feedIssue.id
  )!;
  expect(recovered.metadata).toMatchObject({
    status: "resolved",
    triage_summary: "Keep this investigation",
  });
  // Auth propagation pauses feeds before they necessarily fail. A healthy
  // connection with a manually paused feed stays quiet, but unavailable
  // connections must still reach the repair queue with zero failures.
  await sql`UPDATE feeds SET status='paused',next_run_at=NULL WHERE id=${feed.id}`;
  await run();
  expect((await issues()).entities).toHaveLength(2);
  for (const status of ["pending_auth", "revoked", "error"]) {
    await sql`UPDATE connections SET status=${status} WHERE id=${connection.id}`;
    await run();
    items = (await issues()).entities;
    expect(items).toHaveLength(3);
    const connectionIssue = items.find((i) =>
      String(i.metadata?.culprit).endsWith(`:connection:${connection.id}`)
    )!;
    expect(connectionIssue.metadata).toMatchObject({ status: "new" });
    expect(JSON.parse(String(connectionIssue.metadata?.message))).toMatchObject(
      {
        problem: "connection_unavailable",
        status,
      }
    );
  }
  // Losing ownership must fail closed: the now-invisible outage must stay
  // open, but the health failure must not abort occurrence ingestion.
  await sql`UPDATE member SET role = 'member' WHERE "organizationId" = ${org.id} AND "userId" = ${user.id}`;
  const demoted = (await run()) as { health_error: string | null };
  expect(demoted.health_error).toMatch(/ownership|scope/i);
  items = (await issues()).entities;
  expect(items).toHaveLength(3);
  const stranded = items.find((i) =>
    String(i.metadata?.culprit).endsWith(`:connection:${connection.id}`)
  )!;
  expect(stranded.metadata?.status).toBe("new");
});

it("pages once when recently claimed external Automations stop being claimed", async () => {
  const { ctx, org, user } = await seedOwnerContext();
  const sdk = buildClientSDK(ctx, {
    JWT_SECRET: "synthetic-external-lane-test-signing-key",
  } as Env);
  const sql = getTestDb();
  const healthRead = await healthSourceReader(sql);
  const issueType = config.entities!.find((type) => type.key === "issue")!;
  await sdk.entitySchema.createType({
    slug: "issue",
    name: "Issue",
    metadata_schema: { type: "object", properties: issueType.properties },
  });
  const ids: number[] = [];
  for (const n of [1, 2, 3]) {
    const created = await sdk.automations.create({
      slug: `external-${n}`,
      name: `External work ${n}`,
      prompt: "Process due work",
      triggers: [
        {
          kind: "schedule",
          cron: "0 * * * *",
          timezone: "UTC",
          skip_if_unchanged: false,
        },
      ],
    });
    if (!("automation_id" in created)) throw new Error("Unexpected approval");
    ids.push(Number(created.automation_id));
  }
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '50 minutes',
    last_run_completed_at = NOW() - INTERVAL '3 hours' WHERE id IN ${sql(ids)}`;
  const client = {
    ...sdk,
    query: async (text: string, options?: { connection?: string }) =>
      options?.connection === "lobu-analytics"
        ? []
        : options?.connection === "health-source"
          ? healthRead(text)
          : sdk.query(text, options),
  } as unknown as ReactionClient;
  const context = {
    organization_id: org.id,
    window: { automation_id: ids[0]!, run_id: 1 },
  } as Parameters<typeof trackIssues>[0];
  const health = { workspaces: [org.slug], connection: "health-source" };
  const lane = async () =>
    (await sdk.entities.list({ entity_type: "issue" })).entities.find(
      (i) => i.metadata?.fingerprint === "66639378994d08c81fbc81875f4e58d7"
    );
  const pages = () =>
    sql`SELECT id FROM events WHERE organization_id = ${org.id}
      AND metadata->>'_lobu_idempotency_key' LIKE ${"issue-new:66639378994d08c81fbc81875f4e58d7:%"}`;
  // Schedule cursors stay overdue while clients hold valid execution leases.
  const runIds: number[] = [];
  for (const id of ids) {
    const claim = await sdk.automations.claimNextWindow({
      automation_id: String(id),
      lease_seconds: 3600,
    });
    if (!("run_id" in claim)) throw new Error("Expected an external claim");
    runIds.push(Number(claim.run_id));
  }
  // An agent-owned Automation stays on the lane while external clients claim it.
  const agent = await createTestAgent({
    organizationId: org.id,
    ownerUserId: user.id,
  });
  await sql`UPDATE automations SET managed_agent_id = ${agent.agentId}
    WHERE id = ${ids[0]!}`;
  await trackIssues(context, client, { health });
  expect(await lane()).toBeUndefined();
  expect(await pages()).toHaveLength(0);
  // Expired claims no longer prove that a client is processing due work.
  await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 minute'
    WHERE id IN ${sql(runIds)}`;
  await trackIssues(context, client, { health });
  expect((await lane())?.metadata).toMatchObject({
    status: "new",
    priority: "critical",
    culprit: "workspace-health:external-lane",
  });
  expect(await pages()).toHaveLength(1);
  // Still stalled: refreshed, not paged again.
  await trackIssues(context, client, { health });
  expect(await pages()).toHaveLength(1);
  // The admission window can expire while the same jobs are still overdue.
  const healthy = await sdk.automations.create({
    slug: "healthy-external",
    name: "Healthy external work",
    prompt: "Process independent work",
  });
  if (!("automation_id" in healthy)) throw new Error("Unexpected approval");
  await sql`UPDATE automations SET next_run_at = NOW() + INTERVAL '1 hour',
    last_run_completed_at = NOW() WHERE id = ${Number(healthy.automation_id)}`;
  // Two days into the episode, these jobs' last successes age past a week.
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await sql`UPDATE entities
    SET metadata = jsonb_set(metadata, '{first_seen}', to_jsonb(${twoDaysAgo}::text))
    WHERE organization_id = ${org.id}
      AND metadata->>'fingerprint' = '66639378994d08c81fbc81875f4e58d7'`;
  await sql`UPDATE automations SET last_run_completed_at = NOW() - INTERVAL '8 days'
    WHERE id IN ${sql(ids)}`;
  await trackIssues(context, client, { health });
  expect((await lane())?.metadata?.status).toBe("new");
  // Clients claim again: due times move and runs complete.
  await sql`UPDATE automations SET next_run_at = NOW() + INTERVAL '1 hour',
    last_run_completed_at = NOW() WHERE id IN ${sql(ids)}`;
  // A healthy observed subset cannot prove recovery for an unobserved workspace.
  await trackIssues(context, client, {
    health: { ...health, workspaces: [org.slug, "synthetic-unobserved"] },
  });
  expect((await lane())?.metadata?.status).toBe("new");
  await trackIssues(context, client, { health });
  expect((await lane())?.metadata?.status).toBe("resolved");
});

it("keeps foreign work out and exposes the issue repair queue to external claims", async () => {
  const { ctx, org, user } = await seedOwnerContext();
  const sql = getTestDb();
  const sdk = buildClientSDK(ctx, {
    JWT_SECRET: "synthetic-issue-repair-test-signing-key",
  } as Env);
  const foreignOwner = await seedOwnerContext({ orgName: "Synthetic foreign" });
  const foreign = foreignOwner.org;
  const agent = await createTestAgent({
    organizationId: org.id,
    ownerUserId: user.id,
  });
  const tracker = await sdk.automations.create({
    slug: "issue-tracker",
    name: "Issue tracker",
    managed_agent_id: agent.agentId,
    reaction_script: "export default async () => ({});",
  });
  if (!("automation_id" in tracker)) throw new Error("Unexpected approval");
  const scope = {
    ownerUserId: user.id,
    workspaces: [org.slug],
    connection: "health-source",
  };
  const foreignSdk = buildClientSDK(foreignOwner.ctx, {} as Env);
  await foreignSdk.automations.create({
    slug: "foreign-work",
    name: "Foreign work",
    prompt: "Synthetic work",
  });
  const [privateConnection] =
    await sql`INSERT INTO connections (organization_id,connector_key,slug,display_name,status,created_by,visibility)
    VALUES (${org.id},'synthetic.source','private-source','Private source','active',${foreignOwner.user.id},'private') RETURNING id`;
  await sql`INSERT INTO feeds (organization_id,connection_id,feed_key,status,consecutive_failures)
    VALUES (${org.id},${privateConnection.id},'private-items','active',3)`;
  const healthRead = await healthSourceReader(sql);
  const rows = await healthRead(healthSnapshotSql(scope));
  expect(rows.every((r) => r.workspace === org.slug)).toBe(true);
  expect(rows.some((r) => r.kind === "feed" || r.kind === "connection")).toBe(
    false
  );
  // A listed workspace the owner does not own is reported, never swept.
  const partial = await readHealthSnapshot(
    {
      query: healthRead,
    } as unknown as ReactionClient,
    { ...scope, workspaces: [org.slug, foreign.slug] }
  );
  expect(partial.error).toMatch(/ownership|scope/);
  expect(partial.error).toContain(foreign.slug);
  expect(partial.resources.every((r) => r.workspace === org.slug)).toBe(true);
  // The managed-agent tracker is not on the external lane.
  expect(
    partial.resources.find(
      (r) => r.resource_id === String(tracker.automation_id)
    )?.state
  ).toMatchObject({ unassigned: false });
  const issueType = config.entities!.find((t) => t.key === "issue")!;
  await sdk.entitySchema.createType({
    slug: "issue",
    name: "Issue",
    metadata_schema: { type: "object", properties: issueType.properties },
  });
  const issue = await sdk.entities.create({
    entity_type: "issue",
    name: "Synthetic broken feed",
    metadata: { fingerprint: "a".repeat(32), status: "new", kind: "system" },
  });
  const configured = await configureIssueRepair(
    sdk,
    String(tracker.automation_id),
    1,
    {
      reaction: "export default async () => ({});",
      prompt:
        "Inspect the issue, record evidence, then complete with extracted_data: {}.",
    }
  );
  if (!("automation_id" in configured.repair))
    throw new Error("Unexpected approval");
  const id = String(configured.repair.automation_id);
  const repeated = await configureIssueRepair(
    sdk,
    String(tracker.automation_id),
    1,
    {
      reaction: "export default async () => ({});",
      prompt:
        "Inspect the issue, record evidence, then complete with extracted_data: {}.",
    }
  );
  expect(repeated.repair.automation_id).toBe(id);
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(id)}`;
  const claim = await sdk.automations.claimNextWindow({ automation_id: id });
  expect(claim).toHaveProperty("context.window_token");
  const context = (claim as any).context;
  expect(
    context.sources.issues.some(
      (r: any) => Number(r.id) === Number((issue as any).entity.id)
    )
  ).toBe(true);
  await sdk.automations.completeWindow({
    automation_id: id,
    run_id: (claim as any).run_id,
    window_token: context.window_token,
    extracted_data: {},
  });
  const [run] =
    await sql`SELECT status FROM runs WHERE id = ${(claim as any).run_id}`;
  expect(run.status).toBe("completed");
});
