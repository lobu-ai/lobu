import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import { TASK_RUNNER, TASK_RUNNER_URL } from "./task-runner.ts";

// Automation liveness watchdog (code-only, hourly).
// Flags active Automations that cannot make progress yet still look healthy:
// - no trigger and not tagged "manual": it never becomes due;
// - schedule auto-paused: the scheduler stopped it after failures;
// - schedule overdue: next_run_at passed and nothing ran it. An external
//   Automation whose MCP client stopped claiming windows looks exactly like this;
// - repeated scheduled failures;
// - any other active Automation the server marks health=degraded and no check
//   here already reported (failed run, recent failure pattern, stale run);
// - a run still running after 3h: a client claimed a window and keeps renewing
//   the lease without finishing it (one sat like this for two days);
// - an always-on device that stopped polling: its scheduled feeds are held, so
//   nothing fails and nothing else reports it.
// - work skipped by the client that claimed it: windows keep completing, so every
//   check above passes, but nothing was decided (see WORK_CHECKS).
// The notification's idempotency key names the stuck states and the UTC day, so an
// unchanged outage is re-reported once a day, and any new or recovered Automation
// reports again immediately.

interface AutomationWindow {
  run_id: number;
  version_id?: number | string;
  client_id?: string | null;
  window_end: string;
  extracted_data?: Record<string, unknown> | null;
  extracted_data_omitted?: unknown;
  reactions?: Array<{ tool_result?: { result?: { untriaged?: number } } }>;
}

interface WatchedAutomation {
  automation_id: string;
  slug: string;
  name: string;
  status: string;
  triggers?: unknown[];
  tags?: string[] | null;
  schedule_auto_paused_at?: string | null;
  last_scheduling_error?: string | null;
  next_run_at?: string | null;
  consecutive_scheduled_failures?: number;
  automation_run_error?: string | null;
  automation_run_status?: string | null;
  automation_run_created_at?: string | null;
  current_version_id?: number | string;
  run_id?: number | null;
  health?: string;
  health_reasons?: string[];
}

interface WatchedConnection {
  id: number;
  connector_key: string;
  display_name?: string | null;
  status: string;
  attention?: string;
  unhealthy_alerted_at?: string | null;
  error_message?: string | null;
}

interface WatchedFeed {
  schedule?: string | null;
  connection_status?: string;
  device_worker_id?: string | null;
  device_label?: string | null;
  device_online?: boolean | null;
  device_last_seen_at?: string | null;
  created_at: string;
}

/** The reads this module makes; the published reaction client leaves them untyped. */
type WatchdogClient = Pick<
  ReactionClient,
  "query" | "notifications" | "operations"
> & {
  automations: {
    list(input: object): Promise<{ automations?: WatchedAutomation[] }>;
    get(input: {
      automation_id: string;
      page?: number;
      page_size: number;
    }): Promise<{ windows?: AutomationWindow[] }>;
  };
  connections: {
    list(input: {
      limit: number;
      offset: number;
    }): Promise<{ connections?: WatchedConnection[] }>;
  };
  feeds: {
    list(input: {
      status: string;
      limit: number;
      offset: number;
    }): Promise<{ feeds?: WatchedFeed[]; has_more?: boolean }>;
  };
};

interface Problem {
  kind?: "connection" | "device";
  id: string | number;
  name: string;
  state: string;
  line: string;
}

const OVERDUE_GRACE_MS = 45 * 60e3;
const FAILURE_STREAK = 3;

function findProblems(
  automations: WatchedAutomation[],
  now: number,
  skipHealthIds: Set<string>
): Problem[] {
  const problems: Problem[] = [];
  for (const a of automations.filter((x) => x.status === "active")) {
    const triggers = a.triggers || [];
    if (triggers.length === 0) {
      if (!(a.tags || []).includes("manual")) {
        problems.push({
          id: a.automation_id,
          name: a.name,
          state: "no-trigger",
          line: "no trigger and not tagged manual; it never becomes due",
        });
      }
      continue;
    }
    if (a.schedule_auto_paused_at) {
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `paused:${a.schedule_auto_paused_at}`,
        line:
          "schedule auto-paused since " +
          a.schedule_auto_paused_at +
          (a.last_scheduling_error ? ` (${a.last_scheduling_error})` : ""),
      });
      continue;
    }
    const due = a.next_run_at ? Date.parse(a.next_run_at) : NaN;
    if (Number.isFinite(due) && now - due > OVERDUE_GRACE_MS) {
      const mins = Math.round((now - due) / 60e3);
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `overdue:${a.next_run_at}`,
        line:
          "due " +
          a.next_run_at +
          " and still not run (" +
          mins +
          " min overdue)" +
          (a.last_scheduling_error
            ? `; last error: ${a.last_scheduling_error}`
            : ""),
      });
      continue;
    }
    let reported = false;
    if ((a.consecutive_scheduled_failures || 0) >= FAILURE_STREAK) {
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `failing:${a.consecutive_scheduled_failures}`,
        line:
          a.consecutive_scheduled_failures +
          " scheduled runs failed in a row" +
          (a.automation_run_error
            ? `; latest: ${String(a.automation_run_error).slice(0, 160)}`
            : ""),
      });
      reported = true;
    }
    if (
      a.health === "degraded" &&
      !reported &&
      !skipHealthIds.has(String(a.automation_id))
    ) {
      const reasons = Array.isArray(a.health_reasons) ? a.health_reasons : [];
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `degraded:${hash(reasons.join("|"))}`,
        line:
          reasons.length > 0
            ? reasons.join("; ").slice(0, 300)
            : "server reported health=degraded without a reason",
      });
    }
  }
  return problems;
}
const HELD_RUN_MS = 3 * 60 * 60e3;

async function findLongHeldRuns(
  client: WatchdogClient,
  automations: WatchedAutomation[],
  now: number
): Promise<Problem[]> {
  const names = new Map(
    automations.map((a) => [String(a.automation_id), a.name])
  );
  const list: Array<{
    id: number;
    run_type: string;
    automation_id: number;
    created_at: string;
  }> = [];
  for (let offset = 0; ; offset += 100) {
    const page = await client.operations.listRuns({
      status: "running",
      limit: 100,
      offset,
    });
    const runs = page.runs || [];
    list.push(...(runs as typeof list));
    if (!page.has_more || runs.length === 0) break;
  }
  return list
    .filter(
      (r) =>
        r.run_type === "automation" &&
        now - Date.parse(r.created_at) > HELD_RUN_MS
    )
    .map((r) => {
      const hours = Math.round((now - Date.parse(r.created_at)) / 36e5);
      return {
        id: r.automation_id,
        name: names.get(String(r.automation_id)) || "Automation",
        state: `held:${r.id}`,
        line:
          "run " +
          r.id +
          " has been running for " +
          hours +
          "h since " +
          r.created_at +
          "; its client holds the window without completing it",
      };
    });
}

// Connections the platform says are broken: one that needs sign-in again, or a
// degraded one for which connector health has already opened an unhealthy episode
// (it applies its own grace, so a single failed sync does not page). Setup shapes
// (no feeds, no schedule) and paused or revoked rows are intent, not outages.
async function findConnectionProblems(
  client: WatchdogClient
): Promise<Problem[]> {
  const connections: WatchedConnection[] = [];
  for (let offset = 0; ; offset += 50) {
    const page = await client.connections.list({ limit: 50, offset });
    const rows = page.connections || [];
    connections.push(...rows);
    if (rows.length < 50) break;
  }
  return connections
    .filter(
      (c) =>
        c.status === "active" &&
        (c.attention === "needs_auth" ||
          (c.attention === "degraded" && c.unhealthy_alerted_at))
    )
    .map((c) => ({
      kind: "connection" as const,
      id: c.id,
      name: c.display_name || c.connector_key,
      state: `connection:${c.attention}`,
      line:
        c.attention === "needs_auth"
          ? "needs signing in again"
          : "keeps failing to collect since " +
            c.unhealthy_alerted_at +
            (c.error_message
              ? ` (${String(c.error_message).slice(0, 120)})`
              : ""),
    }));
}

// Devices that are meant to stay up. The platform holds the scheduled feeds of a
// device that stops polling (no failure streak, no unhealthy episode) and calls it
// offline only after 48h, so that a sleeping laptop never pages. For the machines
// labelled here 45 minutes without a poll is already an outage. Laptops stay off
// this list on purpose.
const ALWAYS_ON_DEVICES = new Set(["lobu-desktop"]);

async function findOfflineDevices(
  client: WatchdogClient,
  now: number
): Promise<Problem[]> {
  const byDevice = new Map<
    string,
    { label: string; seen: number; feeds: number }
  >();
  for (let offset = 0; ; offset += 100) {
    const page = await client.feeds.list({
      status: "active",
      limit: 100,
      offset,
    });
    const feeds = page?.feeds || [];
    for (const f of feeds) {
      if (
        !f.schedule ||
        f.connection_status !== "active" ||
        !f.device_worker_id ||
        !ALWAYS_ON_DEVICES.has(f.device_label ?? "") ||
        f.device_online !== false
      )
        continue;
      const seen = Date.parse(f.device_last_seen_at || f.created_at);
      if (!Number.isFinite(seen) || now - seen < OVERDUE_GRACE_MS) continue;
      const d = byDevice.get(f.device_worker_id) || {
        label: f.device_label ?? "",
        seen,
        feeds: 0,
      };
      d.feeds += 1;
      byDevice.set(f.device_worker_id, d);
    }
    if (!page.has_more || feeds.length === 0) break;
  }
  return [...byDevice.entries()].map(([id, d]) => {
    const since = new Date(d.seen).toISOString();
    return {
      kind: "device" as const,
      id,
      name: d.label,
      state: `offline:${since}`,
      line:
        "offline since " +
        since +
        "; " +
        d.feeds +
        " scheduled feed(s) are held until it is back",
    };
  });
}

// Automations whose claimed windows must show real work. A client can complete a
// window with empty lists, which moves the arrival mark on without anything being
// decided. For each Automation listed here:
// - reports that came back without a decision are named once a day while recent;
// - no finished window with work in it for `hours` is reported as an outage.
// `worked` reads structure only. A completed review that found nothing lists the
// ids it checked (no_match_ids), so it counts as work; a skipped one does not.
const hasContent = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.length > 0
    : v && typeof v === "object"
      ? Object.values(v).some(hasContent)
      : false;
/** By slug. */
const WORK_CHECKS: Record<
  string,
  { hours: number; worked: (data: unknown) => boolean }
> = {
  "product-issue-triage": { hours: 12, worked: hasContent }, // every 15 minutes
};
const UNDECIDED_MS = 24 * 36e5;

async function findSkippedWork(
  client: WatchdogClient,
  automations: WatchedAutomation[],
  now: number
): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const a of automations.filter((x) => x.status === "active")) {
    const check = WORK_CHECKS[a.slug];
    if (!check) continue;
    const { hours, worked } = check;
    let undecided = 0;
    let undecidedRun: number | null = null;
    let empty = 0;
    let since: string | null = null;
    let lastWork: string | null = null;
    let more = true;
    for (let page = 1; more && page <= 6; page++) {
      const res = await client.automations.get({
        automation_id: String(a.automation_id),
        page,
        page_size: 50,
      });
      const windows = res.windows || [];
      for (const w of windows) {
        const age = now - Date.parse(w.window_end);
        for (const r of w.reactions || []) {
          const count = r.tool_result?.result?.untriaged ?? 0;
          if (count > 0 && age < UNDECIDED_MS) {
            undecided += count;
            undecidedRun = undecidedRun || w.run_id;
          }
        }
        // Windows with nothing in them complete on their own, without a client.
        if (lastWork || !w.client_id) continue;
        if (w.extracted_data_omitted || worked(w.extracted_data))
          lastWork = w.window_end;
        else {
          empty += 1;
          since = w.window_end;
        }
      }
      const last = windows[windows.length - 1];
      const oldest = last ? now - Date.parse(last.window_end) : 0;
      more = windows.length === 50 && (!lastWork || oldest < UNDECIDED_MS);
    }
    if (undecided > 0) {
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `undecided:${undecidedRun}`,
        line:
          undecided +
          " report(s) in the last 24h were skipped by the client that claimed them; each has a fallback task to review",
      });
    }
    const start = lastWork || since;
    if (start && empty > 1 && now - Date.parse(start) > hours * 36e5) {
      const idle = Math.round((now - Date.parse(start)) / 36e5);
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: `no-work:${lastWork || "none"}`,
        line:
          empty +
          " runs in a row finished without a result, " +
          (lastWork ? "" : "at least ") +
          (idle >= 72 ? `${Math.round(idle / 24)} days` : `${idle}h`) +
          "; its client may be completing them without doing the work",
      });
    }
  }
  return problems;
}

/** The daily social reviews, by slug. Pending page visits are intentionally excluded. */
const SOCIAL_REVIEWS = new Set([
  "daily-reddit-post",
  "daily-x-replies",
  "daily-linkedin-comments",
]);

function socialGap(
  a: WatchedAutomation,
  w: AutomationWindow | undefined,
  now: number
): [string, string] | null {
  const status = a.automation_run_status;
  const age = now - Date.parse(a.automation_run_created_at ?? "");
  if (status === "pending" && age > 45 * 60000)
    return [
      "unclaimed",
      `waiting over 45 minutes for Grok to pick up run ${a.run_id}`,
    ];
  if ((status === "running" || status === "claimed") && age > 30 * 60000)
    return [
      "unfinished",
      "Grok has not finished run " +
        a.run_id +
        " within 30 minutes of creation",
    ];
  if (status === "timeout" || status === "failed")
    return [
      "failed-window",
      "review run " +
        a.run_id +
        " ended with " +
        status +
        ". Check the processor and its lease.",
    ];
  if (
    status !== "completed" ||
    !w ||
    String(w.run_id) !== String(a.run_id) ||
    String(w.version_id) !== String(a.current_version_id)
  )
    return null;
  const r = w.extracted_data?.review as Record<string, unknown> | undefined;
  const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
  if (
    !r ||
    r.feedback_read !== true ||
    r.history_read !== true ||
    r.outcomes_reviewed !== true ||
    (a.slug === "daily-reddit-post" &&
      (r.results_read !== true || r.lessons_read !== true)) ||
    !["complete", "partial"].includes(String(r.coverage)) ||
    !String(r.decision ?? "").trim() ||
    !count(r.qualified) ||
    !count(r.queued) ||
    (r.queued as number) > Math.min(1, r.qualified as number)
  )
    return [
      "review-incomplete",
      "run " +
        a.run_id +
        " lacks a usable feedback and outcomes review. Check the stored result before relying on suggestions.",
    ];
  return null;
}
async function findSocialProblems(
  client: WatchdogClient,
  active: WatchedAutomation[],
  now: number
): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const a of active.filter(
    (x) => SOCIAL_REVIEWS.has(x.slug) && !x.schedule_auto_paused_at
  )) {
    let w: AutomationWindow | undefined;
    if (a.automation_run_status === "completed") {
      const d = await client.automations.get({
        automation_id: String(a.automation_id),
        page_size: 1,
      });
      w = d.windows?.[0];
    }
    const gap = socialGap(a, w, now);
    if (gap)
      problems.push({
        id: a.automation_id,
        name: a.name,
        state: gap[0],
        line: gap[1],
      });
  }
  return problems;
}

// The task runner is a Claude project that checks for offered tasks every hour at
// about :20, so an outage there is visible here only as tasks that do not move:
// - one that is ready has waited over two hours (two missed checks) while no other
//   task of this runner is running;
// - a running one has not been updated for three hours.
// The readiness rules match the ones the runner uses to choose its next task.
const RUNNER_WAIT_MS = 2 * 60 * 60e3;
const RUNNER_SILENT_MS = 3 * 60 * 60e3;

interface OfferedTask {
  id: number;
  name: string;
  updated_at: string;
  status: string;
  claim?: string | null;
  feedback?: string | null;
  due_at?: string | null;
  phase?: string | null;
  has_result?: boolean;
  has_step?: boolean;
}
type StuckTask = OfferedTask & { state: "waiting" | "silent"; ms: number };

function findRunnerOutage(tasks: OfferedTask[], now: number): StuckTask[] {
  const idle = (t: OfferedTask) => now - Date.parse(t.updated_at);
  const running = tasks.filter((t) => t.status === "in_progress" && t.claim);
  const silent = running
    .filter((t) => idle(t) > RUNNER_SILENT_MS)
    .map((t): StuckTask => ({ ...t, state: "silent", ms: idle(t) }));
  const waiting =
    running.length > silent.length
      ? []
      : tasks
          .filter(
            (t) =>
              !t.claim &&
              t.has_step &&
              t.feedback !== "not_relevant" &&
              !["accepted", "stopped", "needs_decision"].includes(t.phase ?? "")
          )
          .map((t): StuckTask | null => {
            const later =
              t.status === "blocked" &&
              t.feedback === "later" &&
              t.due_at &&
              t.has_result;
            if (!later && (t.status !== "open" || t.feedback === "later"))
              return null;
            return {
              ...t,
              state: "waiting",
              ms: Math.min(
                idle(t),
                later ? now - Date.parse(t.due_at ?? "") : Infinity
              ),
            };
          })
          .filter((t): t is StuckTask => t !== null && t.ms > RUNNER_WAIT_MS);
  return [...silent, ...waiting].sort((a, b) => b.ms - a.ms);
}

async function warnIfRunnerIsDown(
  client: WatchdogClient,
  ctx: ReactionContext,
  now: number
) {
  const offered =
    "SELECT id, left(name,120) AS name, updated_at, metadata->>'status' AS status, metadata->>'home_claimed_by' AS claim, metadata->>'home_feedback' AS feedback, metadata->>'due_at' AS due_at, metadata->'work'->>'phase' AS phase, coalesce(metadata->>'home_result','') ~ '[^[:space:]]' AS has_result, concat_ws('',metadata->>'next_action',metadata->>'home_brief') ~ '[^[:space:]]' AS has_step FROM entities WHERE entity_type='task' AND deleted_at IS NULL AND metadata->>'home_target'='" +
    TASK_RUNNER +
    "'";
  const waitBefore = new Date(now - RUNNER_WAIT_MS).toISOString();
  const [oldest, latestClaimed] = (await Promise.all([
    // Apply readiness before the bound so blocked work and future retries
    // cannot hide a task that has waited through two runner checks.
    client.query(
      `SELECT * FROM (${offered}) offered
      WHERE coalesce(claim,'')='' AND has_step
        AND feedback IS DISTINCT FROM 'not_relevant'
        AND coalesce(phase,'') NOT IN ('accepted','stopped','needs_decision')
        AND updated_at < '${waitBefore}'::timestamptz
        AND ((status='open' AND feedback IS DISTINCT FROM 'later')
          OR (status='blocked' AND feedback='later' AND has_result
            AND jsonb_path_exists_tz(jsonb_build_object('due',due_at,'cutoff','${waitBefore}'),
              '$ ? (@.due.datetime() < @.cutoff.datetime())', '{}'::jsonb, true)))
      ORDER BY updated_at LIMIT 200`
    ),
    // The newest claimed task proves activity even when older tasks fill the
    // bounded queue read. If it is silent, all older claimed work is silent too.
    client.query(
      offered +
        " AND metadata->>'status'='in_progress' AND coalesce(metadata->>'home_claimed_by','')<>'' ORDER BY updated_at DESC LIMIT 1"
    ),
  ])) as OfferedTask[][];
  const tasks = new Map([...oldest, ...latestClaimed].map((t) => [t.id, t]));
  const stuck = findRunnerOutage([...tasks.values()], now);
  const [first] = stuck;
  if (!first) return [];
  const time =
    first.ms < 2 * 36e5
      ? `${Math.round(first.ms / 60e3)} minutes`
      : `${Math.round(first.ms / 36e5)} hours`;
  await client.notifications.send({
    title:
      first.state === "waiting"
        ? "Claude isn't starting your tasks"
        : "A Claude task has gone quiet",
    body:
      '"' +
      first.name +
      '" ' +
      (first.state === "waiting"
        ? "has been ready for " +
          time +
          " and the Claude project hasn't started it."
        : `has had no update for ${time}.`) +
      (stuck.length > 1
        ? ` ${stuck.length - 1} more task(s) are affected.`
        : "") +
      "\n\nCheck the hourly task check in the Claude project: " +
      TASK_RUNNER_URL +
      " Tasks stay in the queue until it runs again.",
    recipients: "admins",
    // Once a day per outage: later tasks joining the queue do not warn again.
    idempotency_key:
      "task-runner-outage:" +
      ctx.window.automation_id +
      ":" +
      first.state +
      ":" +
      first.id +
      ":" +
      new Date(now).toISOString().slice(0, 10),
    automation_source: {
      automation_id: ctx.window.automation_id,
      run_id: ctx.window.run_id,
    },
  });
  return stuck.map((t) => ({ id: t.id, state: `runner-${t.state}` }));
}

function label(p: Problem) {
  if (p.kind === "connection") return `Connection ${p.id} ${p.name}`;
  if (p.kind === "device") return `Device ${p.name}`;
  return `#${p.id} ${p.name}`;
}

// djb2: a short, stable key for the set of stuck states.
function hash(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++)
    h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export default async function watchAutomations(
  ctx: ReactionContext,
  reactionClient: ReactionClient
) {
  const client = reactionClient as unknown as WatchdogClient;
  const now = Date.now();
  const automations = (await client.automations.list({})).automations ?? [];
  const active = automations.filter((a) => a.status === "active");
  const heldRuns = await findLongHeldRuns(client, automations, now);
  const skipHealthIds = new Set(heldRuns.map((p) => String(p.id)));
  const problems = findProblems(automations, now, skipHealthIds);
  problems.push(...heldRuns);
  problems.push(...(await findConnectionProblems(client)));
  try {
    problems.push(...(await findOfflineDevices(client, now)));
  } catch {
    problems.push({
      id: ctx.window.automation_id,
      name: "Device check",
      state: "device-check-failed",
      line: "could not read the devices of the scheduled feeds",
    });
  }
  try {
    // First, so a long list never cuts it off.
    problems.unshift(
      ...(await findSkippedWork(client, automations, Date.now()))
    );
  } catch {
    problems.push({
      id: ctx.window.automation_id,
      name: "Skipped-work check",
      state: "work-check-failed",
      line: "could not read recent Automation windows",
    });
  }
  try {
    for (const issue of await findSocialProblems(client, active, now)) {
      const prior = problems.findIndex(
        (p) => !p.kind && String(p.id) === String(issue.id)
      );
      if (prior >= 0) problems[prior] = issue;
      else problems.push(issue);
    }
  } catch {
    problems.push({
      id: ctx.window.automation_id,
      name: "Social review check",
      state: "review-read-failed",
      line: "could not read the social review receipts",
    });
  }
  let runner: Array<{ id: number; state: string }> = [];
  try {
    runner = await warnIfRunnerIsDown(client, ctx, Date.now());
  } catch {
    problems.push({
      id: ctx.window.automation_id,
      name: "Task runner check",
      state: "runner-check-failed",
      line: "could not read the tasks waiting for the Claude project",
    });
  }
  const summary = {
    active: active.length,
    problems: problems.map((p) => ({ id: p.id, state: p.state })),
    runner,
  };
  if (problems.length === 0) return summary;
  const states = problems
    .map((p) => `${(p.kind ? p.kind[0] : "") + p.id}=${p.state}`)
    .sort()
    .join("|");
  await client.notifications.send({
    title:
      problems.length +
      (problems.some((p) => p.kind)
        ? " Automation(s) or connection(s) need attention"
        : " Automation(s) are stuck"),
    body: (
      problems.map((p) => `${label(p)}: ${p.line}`).join("\n") +
      "\n\nOverdue external Automations need an MCP client to read automations.listDue and complete each claimed window. Paused or triggerless ones need their schedule restored, or pause/archive them. A connection that needs signing in or keeps failing needs reconnecting or its failing feed fixed. An offline device needs waking or its browser profile reopened."
    ).slice(0, 1000),
    recipients: "admins",
    idempotency_key:
      "automation-watchdog:" +
      ctx.window.automation_id +
      ":" +
      hash(states) +
      ":" +
      new Date().toISOString().slice(0, 10),
    automation_source: {
      automation_id: ctx.window.automation_id,
      run_id: ctx.window.run_id,
    },
  });
  return summary;
}
