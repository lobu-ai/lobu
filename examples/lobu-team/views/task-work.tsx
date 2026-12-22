import {
  defineView,
  mintInteractionId,
  tool,
  useAction,
  useQuery,
  useScope,
} from "@lobu/views";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
} from "@lobu/views/components";
import { useState } from "react";

export const view = defineView({
  key: "task-work",
  name: "Task work",
  description:
    "Read the work assistants built on a task, then accept it, ask for changes, or stop.",
  attach: [{ record: "task" }],
  actions: {
    accept: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
    revise: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
    stop: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
    finish: { updates: { entityType: "task", fields: ["status"] } },
  },
});

type WorkPhase =
  | "working"
  | "ready"
  | "needs_decision"
  | "accepted"
  | "paused"
  | "stopped";

interface WorkVersion {
  id: number;
  number: number;
  author: string;
  contributors: string[];
  kind: "analysis" | "research" | "draft";
  summary: string;
  pass: number;
  revise: number;
  reviewers: string[];
  could_not_check: string[];
}

interface TaskWork {
  phase: WorkPhase;
  deadline_at: string | null;
  versions: WorkVersion[];
  steer: string | null;
  ready_event_id: number | null;
  accepted_event_id: number | null;
  accepted_summary: string | null;
  decision_prompt: string | null;
  acted_decision_id: string | null;
}

type DecisionAction = "accept" | "revise" | "stop";

interface TaskWorkDecision {
  id: string;
  action: DecisionAction;
  target_event_id: number | null;
  note: string | null;
}

interface TaskRecordResponse {
  entity?: {
    metadata?: {
      status?: string;
      work?: TaskWork | null;
      work_decision?: TaskWorkDecision | null;
    };
  };
}

interface VersionEvent {
  id: number;
  semantic_type: string;
  payload_text?: string | null;
  client_name?: string | null;
  metadata?: { summary?: string; changes?: string } | null;
}

const PHASE: Record<
  WorkPhase,
  {
    label: string;
    variant: "default" | "secondary" | "destructive" | "outline";
  }
> = {
  working: { label: "In progress", variant: "secondary" },
  ready: { label: "Ready for you", variant: "default" },
  needs_decision: { label: "Needs your decision", variant: "destructive" },
  accepted: { label: "Accepted", variant: "default" },
  paused: { label: "Paused", variant: "outline" },
  stopped: { label: "Stopped", variant: "outline" },
};

const DECISION_LABEL: Record<DecisionAction, string> = {
  accept: "Accept",
  revise: "Ask for changes",
  stop: "Stop",
};

const MUTED = { fontSize: 12, color: "var(--muted-foreground, #6b7280)" };
const BORDER = "1px solid var(--border, #e5e7eb)";

function parseTaskId(entity: number | string | undefined): number | null {
  const id = Number(entity);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The full text, and the versions it was built from. */
function VersionText({ id }: { id: number }) {
  const read = useQuery<{ content: VersionEvent[] }>(
    tool("read_knowledge", { content_ids: [id], limit: 200 })
  );
  if (read.error) {
    return <ErrorState message={read.error} onRetry={read.refetch} />;
  }
  if (!read.data) return <LoadingState />;
  const versions = read.data.content.filter(
    (event) => event.semantic_type === "work.version" && event.id <= id
  );
  const body = versions.find((event) => event.id === id)?.payload_text;
  return (
    <div style={{ marginTop: 10, fontSize: 13 }}>
      <div style={{ whiteSpace: "pre-wrap" }}>
        {body ?? "This version's text is no longer available."}
      </div>
      {versions.length > 1 ? (
        <div style={{ marginTop: 10, paddingTop: 8, borderTop: BORDER }}>
          <div style={{ fontWeight: 500, marginBottom: 4 }}>
            How it got here
          </div>
          {versions.map((event, index) => (
            <div key={event.id} style={{ marginTop: 2 }}>
              <span style={MUTED}>
                {index + 1}. {event.client_name ?? "Unidentified assistant"}:
              </span>{" "}
              {event.metadata?.changes ?? event.metadata?.summary}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function describeAuthors(version: WorkVersion): string {
  const others = version.contributors.filter((name) => name !== version.author);
  return others.length > 0
    ? `${version.author}, building on ${others.join(", ")}`
    : version.author;
}

function describeReviews(version: WorkVersion): string {
  if (version.reviewers.length === 0) {
    return version.could_not_check.length > 0
      ? `Not checked yet: ${version.could_not_check.join(", ")} could not open its sources`
      : "Not checked by anyone else yet";
  }
  const names = version.reviewers.join(", ");
  return version.revise > 0
    ? `Checked by ${names}: changes needed`
    : `Checked by ${names}`;
}

export default function TaskWorkView() {
  const { entity } = useScope();
  const taskId = parseTaskId(entity);
  const taskQuery = useQuery<TaskRecordResponse>(
    taskId !== null
      ? tool("manage_entity", {
          action: "get",
          entity_id: taskId,
          entity_type: "task",
        })
      : null
  );

  const runners = {
    accept: useAction("accept"),
    revise: useAction("revise"),
    stop: useAction("stop"),
  };
  const finishTask = useAction("finish");

  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);

  if (taskId === null) {
    return (
      <Card title="Task work">
        <EmptyState
          title="No task selected"
          hint="Open a task to see what assistants have done on it."
        />
      </Card>
    );
  }
  if (taskQuery.error) {
    return (
      <Card title="Task work">
        <ErrorState message={taskQuery.error} onRetry={taskQuery.refetch} />
      </Card>
    );
  }
  if (!taskQuery.data) {
    return (
      <Card title="Task work">
        <LoadingState />
      </Card>
    );
  }

  const metadata = taskQuery.data.entity?.metadata;
  const work = metadata?.work ?? null;
  const versions = work?.versions ?? [];
  const currentDecision = metadata?.work_decision ?? null;
  const pendingDecision =
    currentDecision && currentDecision.id !== work?.acted_decision_id
      ? currentDecision
      : null;

  const decide = async (
    action: DecisionAction,
    targetEventId: number | null = null
  ) => {
    setBusy(true);
    setFeedback(null);
    const res = await runners[action](
      {
        entity_id: taskId,
        set: {
          work_decision: {
            id: mintInteractionId(),
            action,
            target_event_id: targetEventId,
            note: note.trim() || null,
          },
        },
      },
      {
        expected: {
          work_decision: currentDecision,
          status: metadata?.status ?? "open",
        },
      }
    );
    setBusy(false);
    if (!res.ok) {
      setFeedback(res.error ?? "Your choice could not be saved.");
      return;
    }
    setNote("");
    setFeedback("Saved. It takes effect in a moment.");
    taskQuery.refetch();
  };

  const finish = async () => {
    setBusy(true);
    setFeedback(null);
    const res = await finishTask(
      { entity_id: taskId, set: { status: "done" } },
      { expected: { status: metadata?.status ?? "open" } }
    );
    setBusy(false);
    setFeedback(
      res.ok ? null : (res.error ?? "The task could not be marked done.")
    );
    taskQuery.refetch();
  };

  return (
    <Card
      title="Task work"
      description={
        work?.decision_prompt ??
        "Assistants improve this together, one version at a time."
      }
      actions={
        <Badge variant={work ? PHASE[work.phase].variant : "outline"}>
          {work ? PHASE[work.phase].label : "Not started"}
        </Badge>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {work?.steer ? (
          <div style={{ fontSize: 13 }}>
            <strong>You asked:</strong> {work.steer}
          </div>
        ) : null}
        {work?.accepted_summary ? (
          <div style={{ fontSize: 13 }}>
            <strong>Accepted:</strong> {work.accepted_summary}
            {metadata?.status === "done" ? null : (
              <div
                style={{
                  display: "flex",
                  gap: 12,
                  alignItems: "center",
                  marginTop: 6,
                }}
              >
                <span style={{ ...MUTED, flex: 1 }}>
                  You approved the work. The task itself is still open.
                </span>
                <Button size="sm" disabled={busy} onClick={finish}>
                  Mark task done
                </Button>
              </div>
            )}
          </div>
        ) : null}
        {pendingDecision ? (
          <div style={MUTED}>
            Waiting to apply: {DECISION_LABEL[pendingDecision.action]}. Only
            choices made on the Lobu website count.
          </div>
        ) : null}

        {versions.length === 0 ? (
          <EmptyState
            title="No work yet"
            hint="When an assistant works on this task, its latest version shows up here."
          />
        ) : (
          versions.map((version) => (
            <div
              key={version.id}
              style={{ padding: "10px 12px", borderRadius: 6, border: BORDER }}
            >
              <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>{version.summary}</div>
                  <div style={{ ...MUTED, marginTop: 2 }}>
                    Version {version.number} · {describeAuthors(version)}
                  </div>
                  <div style={MUTED}>{describeReviews(version)}</div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setOpenId(openId === version.id ? null : version.id)
                  }
                >
                  {openId === version.id ? "Hide" : "Read"}
                </Button>
                {work?.accepted_event_id === version.id ? null : (
                  <Button
                    size="sm"
                    variant={
                      work?.ready_event_id === version.id
                        ? "default"
                        : "outline"
                    }
                    disabled={busy}
                    onClick={() => decide("accept", version.id)}
                  >
                    Accept
                  </Button>
                )}
              </div>
              {openId === version.id ? <VersionText id={version.id} /> : null}
            </div>
          ))
        )}

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            type="text"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What should change?"
            aria-label="What should change?"
            maxLength={600}
            style={{
              flex: "1 1 200px",
              minWidth: 0,
              padding: "6px 10px",
              borderRadius: 6,
              border: BORDER,
              background: "transparent",
              color: "inherit",
              font: "inherit",
              fontSize: 13,
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || note.trim() === ""}
            onClick={() => decide("revise")}
          >
            Ask for changes
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || work?.phase === "stopped"}
            onClick={() => decide("stop")}
          >
            Stop
          </Button>
        </div>
        {feedback ? <div style={MUTED}>{feedback}</div> : null}
      </div>
    </Card>
  );
}
