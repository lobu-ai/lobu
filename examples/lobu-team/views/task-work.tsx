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
    "Review candidate work rounds on a task and accept, retry with steering, or stop.",
  attach: [{ record: "task" }],
  actions: {
    accept: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
    retry: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
    stop: {
      updates: { entityType: "task", fields: ["work_decision"] },
      emits: "work.decision",
    },
  },
});

type WorkPhase =
  | "collecting"
  | "reviewing"
  | "ready"
  | "needs_decision"
  | "accepted"
  | "paused"
  | "stopped";

interface WorkCandidate {
  id: number;
  actor: string;
  actor_name: string;
  kind: "analysis" | "research" | "draft";
  summary: string;
  pass: number;
  revise: number;
  reviewers: string[];
}

interface TaskWork {
  v: 2;
  round: number;
  auto_revise_used: boolean;
  phase: WorkPhase;
  phase_at: string;
  deadline_at: string | null;
  task_fp: string;
  steer?: string | null;
  pinned_candidate_ids?: number[];
  winner_event_id?: number | null;
  accepted_event_id?: number | null;
  accepted_summary?: string | null;
  decision_prompt?: string | null;
  acted_decision_id?: string | null;
  last_decision_event_id?: number;
  notified_round?: number;
  candidates: WorkCandidate[];
}

interface TaskWorkDecision {
  id: string;
  action: "accept" | "retry" | "stop";
  target_event_id?: number | null;
  expected_round?: number | null;
  note?: string | null;
}

interface TaskRecordResponse {
  entity?: {
    id: number;
    name: string;
    metadata?: {
      status?: string;
      work?: TaskWork | null;
      work_decision?: TaskWorkDecision | null;
    };
  };
}

const PHASE_LABEL: Record<WorkPhase, string> = {
  collecting: "Collecting",
  reviewing: "Reviewing",
  ready: "Ready",
  needs_decision: "Needs decision",
  accepted: "Accepted",
  paused: "Paused",
  stopped: "Stopped",
};

const PHASE_VARIANT: Record<
  WorkPhase,
  "default" | "secondary" | "destructive" | "outline"
> = {
  collecting: "secondary",
  reviewing: "secondary",
  ready: "default",
  needs_decision: "destructive",
  accepted: "default",
  paused: "outline",
  stopped: "outline",
};

function parseTaskId(entity: number | string | undefined): number | null {
  if (
    typeof entity === "number" &&
    Number.isSafeInteger(entity) &&
    entity > 0
  ) {
    return entity;
  }
  if (typeof entity === "string" && /^\d+$/.test(entity)) {
    const parsed = Number(entity);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** The work itself, so nobody has to accept from a one-line summary. */
function CandidateBody({ id }: { id: number }) {
  const read = useQuery<{
    content: Array<{ id: number; payload_text?: string | null }>;
  }>(tool("read_knowledge", { content_ids: [id] }));
  if (read.error) {
    return <ErrorState message={read.error} onRetry={read.refetch} />;
  }
  if (!read.data) return <LoadingState />;
  const body = read.data.content.find((row) => row.id === id)?.payload_text;
  return (
    <div style={{ marginTop: 8, fontSize: 13, whiteSpace: "pre-wrap" }}>
      {body ?? "This candidate's text is no longer available."}
    </div>
  );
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

  const acceptAction = useAction("accept");
  const retryAction = useAction("retry");
  const stopAction = useAction("stop");

  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);

  if (taskId === null) {
    return (
      <Card title="Task work">
        <EmptyState
          title="No task selected"
          hint="Open a task record to review candidates and submit decisions."
        />
      </Card>
    );
  }

  if (taskQuery.loading && !taskQuery.data) {
    return (
      <Card title="Task work">
        <LoadingState />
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

  const record = taskQuery.data?.entity;
  const work = record?.metadata?.work ?? null;
  const currentDecision = record?.metadata?.work_decision ?? null;
  const candidates = work?.candidates ?? [];
  const pendingDecision =
    currentDecision && currentDecision.id !== work?.acted_decision_id
      ? currentDecision
      : null;

  const submitDecision = async (
    kind: "accept" | "retry" | "stop",
    targetEventId: number | null = null
  ) => {
    setBusy(kind);
    setFeedback(null);
    const trimmed = note.trim();
    const decision: TaskWorkDecision = {
      id: mintInteractionId(),
      action: kind,
      target_event_id: targetEventId,
      expected_round: work?.round ?? null,
      note: trimmed.length > 0 ? trimmed.slice(0, 600) : null,
    };
    const runner =
      kind === "accept"
        ? acceptAction
        : kind === "retry"
          ? retryAction
          : stopAction;
    const res = await runner(
      {
        entity_id: taskId,
        set: { work_decision: decision },
      },
      {
        expected: {
          work_decision: currentDecision ?? null,
          status: record?.metadata?.status ?? "open",
        },
      }
    );
    setBusy(null);
    if (!res.ok) {
      setFeedback(res.error ?? "Failed to record decision.");
      return;
    }
    if (kind === "retry") setNote("");
    setFeedback(`Your ${kind} was recorded and will apply in a moment.`);
    taskQuery.refetch();
  };

  return (
    <Card
      title="Task work"
      description={
        work
          ? `Round ${work.round}${work.deadline_at ? ` · closes ${new Date(work.deadline_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : ""}`
          : "No work round started yet."
      }
      actions={
        work ? (
          <Badge variant={PHASE_VARIANT[work.phase]}>
            {PHASE_LABEL[work.phase]}
          </Badge>
        ) : (
          <Badge variant="outline">Idle</Badge>
        )
      }
    >
      {work?.decision_prompt ? (
        <div
          style={{
            marginBottom: 12,
            padding: "8px 10px",
            borderRadius: 6,
            border: "1px solid var(--border, #e5e7eb)",
            fontSize: 13,
          }}
        >
          <strong>Decision needed:</strong> {work.decision_prompt}
        </div>
      ) : null}

      {work?.steer ? (
        <div
          style={{
            marginBottom: 12,
            fontSize: 13,
            color: "var(--muted-foreground, #6b7280)",
          }}
        >
          <strong>Steering:</strong> {work.steer}
        </div>
      ) : null}

      {work?.accepted_summary ? (
        <div
          style={{
            marginBottom: 12,
            fontSize: 13,
          }}
        >
          <strong>Accepted (#{work.accepted_event_id}):</strong>{" "}
          {work.accepted_summary}
        </div>
      ) : null}

      {pendingDecision ? (
        <div
          style={{
            marginBottom: 12,
            fontSize: 12,
            color: "var(--muted-foreground, #6b7280)",
          }}
        >
          Waiting to apply: {pendingDecision.action}
        </div>
      ) : null}

      {candidates.length === 0 ? (
        <EmptyState
          title="No candidates in this round"
          hint="Work that assistants submit on this task shows up here."
        />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {candidates.map((candidate) => {
            const isWinner = work?.winner_event_id === candidate.id;
            const isAccepted = work?.accepted_event_id === candidate.id;
            return (
              <div
                key={candidate.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 12px",
                  borderRadius: 6,
                  border: "1px solid var(--border, #e5e7eb)",
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                      marginBottom: 4,
                    }}
                  >
                    <span style={{ fontWeight: 500 }}>
                      {candidate.actor_name}
                    </span>
                    <Badge variant="outline">{candidate.kind}</Badge>
                    <Badge variant="secondary">Pass: {candidate.pass}</Badge>
                    <Badge
                      variant={candidate.revise > 0 ? "destructive" : "outline"}
                    >
                      Revise: {candidate.revise}
                    </Badge>
                    {isAccepted ? (
                      <Badge variant="default">Accepted</Badge>
                    ) : isWinner ? (
                      <Badge variant="default">Recommended</Badge>
                    ) : null}
                  </div>
                  <div style={{ fontSize: 13 }}>{candidate.summary}</div>
                  {openId === candidate.id ? (
                    <CandidateBody id={candidate.id} />
                  ) : null}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setOpenId(openId === candidate.id ? null : candidate.id)
                  }
                >
                  {openId === candidate.id ? "Hide" : "Read"}
                </Button>
                <Button
                  size="sm"
                  variant={isWinner ? "default" : "outline"}
                  disabled={busy !== null || work?.phase === "accepted"}
                  onClick={() => submitDecision("accept", candidate.id)}
                >
                  Accept
                </Button>
              </div>
            );
          })}
        </div>
      )}

      <div
        style={{
          marginTop: 14,
          paddingTop: 12,
          borderTop: "1px solid var(--border, #e5e7eb)",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Optional steering note for retry or decision…"
          maxLength={600}
          style={{
            width: "100%",
            padding: "6px 10px",
            borderRadius: 6,
            border: "1px solid var(--border, #e5e7eb)",
            background: "transparent",
            color: "inherit",
            font: "inherit",
            fontSize: 13,
          }}
        />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {work?.winner_event_id ? (
            <Button
              size="sm"
              variant="default"
              disabled={busy !== null || work.phase === "accepted"}
              onClick={() =>
                submitDecision("accept", work.winner_event_id ?? null)
              }
            >
              Accept winner
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={() => submitDecision("retry", null)}
          >
            Retry round
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy !== null || work?.phase === "stopped"}
            onClick={() => submitDecision("stop", null)}
          >
            Stop
          </Button>
        </div>
        {feedback ? (
          <div
            style={{
              fontSize: 12,
              color: "var(--muted-foreground, #6b7280)",
            }}
          >
            {feedback}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
