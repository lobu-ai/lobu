/**
 * Content invalidations must reach every replica's SSE stream, not only the
 * process that wrote the event. A browser's invalidation stream lives on one
 * replica; the event can be written by any other (a connector run, an
 * Automation, save_memory on a different pod). Delivery goes through Postgres
 * LISTEN/NOTIFY, so these tests write from a SEPARATE Node process sharing the
 * test database and read the stream in this one.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../../index";
import { executeTool, type AuthContext } from "../../../tools/execute";
import { insertEvent } from "../../../utils/insert-event";
import { initWorkspaceProvider } from "../../../workspace";
import { MAX_NAMED_EVENTS } from "../../../events/emitter";
import { streamInvalidationEvents } from "../../../events/sse";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestOrganization,
	createTestUser,
} from "../../setup/test-fixtures";

interface OpenStream {
	frames: string[];
	waitFor: (predicate: (frame: string) => boolean, timeoutMs?: number, from?: number) => Promise<string | null>;
	close: () => void;
}

/** Open the real SSE handler and resolve once its `connected` frame arrived. */
async function openStream(organizationId: string): Promise<OpenStream> {
	const ctrl = new AbortController();
	const ctx = {
		req: { raw: { signal: ctrl.signal } },
		header: () => {},
		body: (stream: ReadableStream) => new Response(stream),
	};
	const response = streamInvalidationEvents(
		ctx as unknown as Parameters<typeof streamInvalidationEvents>[0],
		organizationId,
	);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	const frames: string[] = [];
	const waiters = new Set<() => void>();
	let buffer = "";
	void (async () => {
		for (;;) {
			const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
			if (chunk.done) return;
			buffer += decoder.decode(chunk.value, { stream: true });
			let end = buffer.indexOf("\n\n");
			while (end >= 0) {
				frames.push(buffer.slice(0, end));
				buffer = buffer.slice(end + 2);
				end = buffer.indexOf("\n\n");
			}
			for (const wake of waiters) wake();
		}
	})();

	const waitFor = (predicate: (frame: string) => boolean, timeoutMs = 5_000, from = 0) =>
		new Promise<string | null>((resolve) => {
			let seen = from;
			const check = () => {
				for (; seen < frames.length; seen++) {
					if (predicate(frames[seen])) {
						cleanup();
						resolve(frames[seen]);
						return;
					}
				}
			};
			const timer = setTimeout(() => {
				cleanup();
				resolve(null);
			}, timeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				waiters.delete(check);
			};
			waiters.add(check);
			check();
		});

	const connected = await waitFor((frame) => frame.startsWith("event: connected"));
	expect(connected).not.toBeNull();
	return { frames, waitFor, close: () => ctrl.abort() };
}

const isContentInvalidation = (frame: string) =>
	frame.startsWith("event: invalidate") && frame.includes('"contents-filtered"');

const frameKeys = (frame: string | null): string[] =>
	frame ? (JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as { keys: string[] }).keys : [];

const namedEvents = (frame: string | null) => frameKeys(frame).filter((key) => key.startsWith("event:"));

const note = (organizationId: string, originId: string, supersedesEventId?: number) => ({
	entityIds: [],
	organizationId,
	originId,
	semanticType: "note",
	title: originId,
	content: originId,
	supersedesEventId,
});

/**
 * The stream heard nothing before this write: an earlier leaked invalidation
 * would arrive in an earlier frame, or in the same batch beside the marker.
 */
async function expectFirstInvalidationIsMarker(stream: OpenStream, organizationId: string) {
	const marker = await insertEvent(note(organizationId, "marker"));
	expect(namedEvents(await stream.waitFor(isContentInvalidation))).toEqual([`event:${marker.id}`]);
}

/** Write one event from a separate Node process through the canonical insert path. */
async function insertEventInOtherProcess(organizationId: string, originId: string) {
	const script = `
import { insertEvent } from './src/utils/insert-event.ts';
import { closeDbSingleton } from './src/db/client.ts';
const input = JSON.parse(process.env.INVALIDATION_TEST_INPUT);
const row = await insertEvent({ entityIds: [], organizationId: input.organizationId, originId: input.originId, semanticType: 'note', title: 'cross-process write', content: 'x' });
console.log('INSERTED=' + row.id);
await closeDbSingleton();
process.exit(0);`;
	const { stdout } = await promisify(execFile)(
		process.execPath,
		["--import", "tsx", "--input-type=module", "--eval", script],
		{
			cwd: process.cwd(),
			env: { ...process.env, INVALIDATION_TEST_INPUT: JSON.stringify({ organizationId, originId }) },
			timeout: 30_000,
		},
	);
	expect(stdout).toContain("INSERTED=");
}

describe("cross-replica content invalidation", () => {
	beforeAll(async () => {
		await getTestDb()`SELECT 1`;
		await initWorkspaceProvider();
	});
	beforeEach(async () => {
		await cleanupTestDatabase();
	});

	it("delivers an event written in another process to this process's stream, scoped by org", async () => {
		const org = await createTestOrganization({ name: "Invalidation Org" });
		const other = await createTestOrganization({ name: "Invalidation Other Org" });
		const stream = await openStream(org.id);
		const otherStream = await openStream(other.id);
		try {
			await insertEventInOtherProcess(org.id, `cross-process-${Date.now()}`);
			expect(await stream.waitFor(isContentInvalidation)).not.toBeNull();
			// Tenant isolation: the other org's stream never hears about it.
			await expectFirstInvalidationIsMarker(otherStream, other.id);
		} finally {
			stream.close();
			otherStream.close();
		}
	}, 60_000);

	it("publishes on commit and drops the notification when the write rolls back", async () => {
		const org = await createTestOrganization({ name: "Invalidation Tx Org" });
		const stream = await openStream(org.id);
		try {
			await getTestDb()
				.begin(async (tx) => {
					await insertEvent(
						{ entityIds: [], organizationId: org.id, originId: "rolled-back", semanticType: "note", title: "rolled back" },
						{ sql: tx as never },
					);
					throw new Error("rollback");
				})
				.catch(() => undefined);

			// The committed write is the first the stream hears of.
			const committed = await getTestDb().begin((tx) =>
				insertEvent(note(org.id, "committed"), { sql: tx as never }));
			expect(namedEvents(await stream.waitFor(isContentInvalidation))).toEqual([`event:${committed.id}`]);
		} finally {
			stream.close();
		}
	}, 30_000);

	it("names the stored event and the version it supersedes", async () => {
		const org = await createTestOrganization({ name: "Invalidation Named Org" });
		const stream = await openStream(org.id);
		try {
			const first = await insertEvent(note(org.id, "named-first"));
			expect(namedEvents(await stream.waitFor(isContentInvalidation))).toEqual([`event:${first.id}`]);

			const from = stream.frames.length;
			const next = await insertEvent(note(org.id, "named-next", Number(first.id)));
			const frame = await stream.waitFor(isContentInvalidation, 5_000, from);
			expect(new Set(frameKeys(frame))).toEqual(
				new Set(["contents-filtered", `event:${next.id}`, `event:${first.id}`]),
			);
		} finally {
			stream.close();
		}
	}, 30_000);

	it("never narrows a batch to named events when it cannot name every change", async () => {
		const org = await createTestOrganization({ name: "Invalidation Unnamed Org" });
		const stream = await openStream(org.id);
		try {
			// A peer's content change that names no event commits with a named write.
			await getTestDb().begin(async (tx) => {
				await insertEvent(note(org.id, "named-with-peer"), { sql: tx as never });
				await tx`SELECT pg_notify('workspace_invalidation', ${JSON.stringify({ org: org.id, keys: ["contents-filtered"] })})`;
			});
			const peer = await stream.waitFor(isContentInvalidation);
			expect(peer).not.toBeNull();
			expect(namedEvents(peer)).toEqual([]);

			// More writes in one batch than a frame names.
			const from = stream.frames.length;
			await getTestDb().begin(async (tx) => {
				for (let i = 0; i <= MAX_NAMED_EVENTS; i++) {
					await insertEvent(note(org.id, `named-bulk-${i}`), { sql: tx as never });
				}
			});
			const bulk = await stream.waitFor(isContentInvalidation, 5_000, from);
			expect(bulk).not.toBeNull();
			expect(namedEvents(bulk)).toEqual([]);
		} finally {
			stream.close();
		}
	}, 60_000);

	it("tells connected clients to refetch after the listener connection drops", async () => {
		const org = await createTestOrganization({ name: "Invalidation Gap Org" });
		const stream = await openStream(org.id);
		try {
			const before = stream.frames.length;
			// Kill this process's LISTEN backend: NOTIFYs sent before it
			// re-subscribes are lost, so clients must re-read durable state. Every
			// channel shares it, so its last statement may be another's UNLISTEN.
			const killed = await getTestDb()`
				SELECT pg_terminate_backend(pid)
				FROM pg_stat_activity
				WHERE datname = current_database()
				  AND pid <> pg_backend_pid()
				  AND query ~* '^(un)?listen'
			`;
			expect(killed.length).toBeGreaterThan(0);
			const resync = await stream.waitFor((frame) => frame.startsWith("event: connected"), 10_000, before);
			expect(resync).not.toBeNull();

			// And delivery works again over the re-established subscription.
			await insertEventInOtherProcess(org.id, `after-gap-${Date.now()}`);
			expect(await stream.waitFor(isContentInvalidation)).not.toBeNull();
		} finally {
			stream.close();
		}
	}, 60_000);

	it("does not invalidate content for the audit row a read writes, so a refetch cannot loop", async () => {
		// Every tool call, reads included, appends a tool-invocation audit event.
		// If that row invalidated content, each refetch would trigger the next.
		const org = await createTestOrganization({ name: "Invalidation Read Org" });
		const user = await createTestUser({ email: "invalidation-read@test.com" });
		await addUserToOrganization(user.id, org.id, "owner");
		const ctx: AuthContext = {
			organizationId: org.id,
			tokenOrganizationId: org.id,
			userId: user.id,
			memberRole: "owner",
			agentId: null,
			requestedAgentId: null,
			isAuthenticated: true,
			clientId: null,
			scopes: ["mcp:read", "mcp:write", "mcp:admin"],
			tokenType: "oauth",
			requestUrl: `http://localhost/api/${org.id}`,
			baseUrl: "",
			scopedToOrg: true,
			allowCrossOrg: false,
		};
		const env = { ENVIRONMENT: "test", DATABASE_URL: process.env.DATABASE_URL } as Env;
		const stream = await openStream(org.id);
		try {
			await executeTool("read_knowledge", { limit: 5 }, env, ctx);
			const audits = await getTestDb()`
				SELECT id FROM events
				WHERE organization_id = ${org.id} AND origin_type = 'tool_invocation'
			`;
			expect(audits.length).toBeGreaterThan(0);
			await expectFirstInvalidationIsMarker(stream, org.id);
		} finally {
			stream.close();
		}
	}, 30_000);
});
