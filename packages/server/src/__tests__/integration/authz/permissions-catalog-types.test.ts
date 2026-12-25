import { beforeAll, describe, expect, it } from "vitest";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { createTestAgent, createTestOrganization, createTestSession, seedOwnerContext } from "../../setup/test-fixtures";
import { get } from "../../setup/test-helpers";

/** Both permission matrices offer the entity types this workspace can write to. */
describe("permission matrix entity types", () => {
	let slug: string;
	let cookie: string;

	beforeAll(async () => {
		await initWorkspaceProvider();
		await cleanupTestDatabase();
		const { org, user } = await seedOwnerContext({ orgName: "Matrix types" });
		slug = org.slug;
		cookie = (await createTestSession(user.id)).cookieHeader;
		await createTestAgent({ organizationId: org.id, ownerUserId: user.id, agentId: "matrix-agent" });
		const publicOrg = await createTestOrganization({ visibility: "public" });
		const privateOrg = await createTestOrganization();
		await getTestDb()`
      INSERT INTO entity_types (organization_id, slug, name)
      VALUES (${publicOrg.id}, 'company', 'Company'),
             (${publicOrg.id}, 'thing', 'Public Thing'),
             (${publicOrg.id}, '$member', 'Member'),
             (${privateOrg.id}, 'foreign', 'Foreign'),
             (${org.id}, 'thing', 'My Thing'),
             (${org.id}, '$internal', 'Internal'),
             (${org.id}, 'invoice', 'Invoice')
    `;
	});

	it.each(["write-permissions", "agent/matrix-agent/permissions"])(
		"%s lists own and public types once, own row first, without system or foreign types",
		async (path) => {
			const response = await get(`/api/${slug}/${path}`, { cookie });
			expect(response.status).toBe(200);
			const { entity_types } = (await response.json()) as { entity_types: Array<{ slug: string; name: string }> };
			expect(entity_types.map((type) => [type.slug, type.name])).toEqual([
				["company", "Company"],
				["invoice", "Invoice"],
				["thing", "My Thing"],
			]);
		},
	);
});
