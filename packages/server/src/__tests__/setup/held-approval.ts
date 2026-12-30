import { expect } from "vitest";
import { getTestDb } from "./test-db";

async function heldRecords(organizationId: string) {
	const [counts] = await getTestDb()`
		SELECT
			(SELECT count(*)::int FROM runs
				WHERE organization_id = ${organizationId} AND run_type = 'internal') AS runs,
			(SELECT count(*)::int FROM events
				WHERE organization_id = ${organizationId} AND interaction_type = 'approval') AS cards,
			(SELECT count(*)::int FROM events e JOIN notification_targets t ON t.event_id = e.id
				WHERE e.organization_id = ${organizationId}
					AND e.metadata->>'notification_type' = 'action_approval_needed') AS inbox_rows,
			(SELECT count(*)::int FROM runs
				WHERE organization_id = ${organizationId} AND action_key = 'deliver-notification') AS delivery_tasks
	`;
	return counts as { runs: number; cards: number; inbox_rows: number; delivery_tasks: number };
}

/**
 * A change held for approval exists only together with the notice that asks for
 * the decision. While the inbox write fails the proposal must fail and leave
 * nothing behind; the same proposal then holds one run, one card, one inbox row
 * (the workspace's one admin) and one delivery task by the time it returns.
 */
export async function expectHeldWithItsNotification(
	organizationId: string,
	propose: () => Promise<unknown>,
): Promise<void> {
	const sql = getTestDb();
	const before = await heldRecords(organizationId);
	await sql.unsafe(`
		CREATE FUNCTION test_reject_inbox_row() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'synthetic inbox failure'; END $$;
		CREATE TRIGGER test_reject_inbox_row BEFORE INSERT ON notification_targets
			FOR EACH ROW EXECUTE FUNCTION test_reject_inbox_row();
	`);
	try {
		await expect(propose()).rejects.toThrow("synthetic inbox failure");
	} finally {
		await sql.unsafe(`
			DROP TRIGGER test_reject_inbox_row ON notification_targets;
			DROP FUNCTION test_reject_inbox_row();
		`);
	}
	expect(await heldRecords(organizationId)).toEqual(before);

	expect(await propose()).toMatchObject({ status: "pending_approval" });
	expect(await heldRecords(organizationId)).toEqual({
		runs: before.runs + 1,
		cards: before.cards + 1,
		inbox_rows: before.inbox_rows + 1,
		delivery_tasks: before.delivery_tasks + 1,
	});
}
