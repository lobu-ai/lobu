/**
 * Views over MCP + REST: the generic loader resource, per-view shells,
 * open_view both return shapes, invoke_view_action dispatch, and the
 * structured (non-text-only) reads views depend on.
 *
 * Covers §10(b) one tool binds one stable resource, §10(c) outputSchema on
 * read tools instead of query_sql/isolated-vm, §10(d) the member-only shell
 * route plus its public-org projection, and §10(h) entity URL resolution.
 */
import { MCP_PROTOCOL_VERSION } from '@lobu/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { executeTool, type AuthContext } from '../../../tools/execute';
import { primeMemberEventKinds } from '../../../utils/event-kind-validation';
import { ensureMemberEntityType } from '../../../utils/member-entity-type';
import { __resetPublicOriginCachesForTests } from '../../../utils/public-origin';
import { LOBU_VIEWS_RESOURCE_URI, serverCompileStamp } from '../../../views/views';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { viewModule } from './view-module';
import {
	addUserToOrganization,
	createTestAccessToken,
	createTestEntity,
	createTestEnv,
	createTestEvent,
	createTestOAuthClient,
	createTestOrganization,
	createTestUser,
	ownerAuthContext,
} from '../../setup/test-fixtures';
import { get, post, mcpRequest } from '../../setup/test-helpers';

import { useViewValidator } from "../../setup/view-validator";

const TEST_ENV = createTestEnv();
const validator = useViewValidator(TEST_ENV);


const VIEW_SOURCE = 'export default function Board() { return null; }';

describe('views resources + open_view + invoke_view_action', () => {
	let org: Awaited<ReturnType<typeof createTestOrganization>>;
	let owner: Awaited<ReturnType<typeof createTestUser>>;
	let token: string;
	let readlessToken: string;
	let ownerCtx: AuthContext;
	let entityId: number;

	async function rpc(method: string, params: unknown, id: number | string = 1) {
		const sessionId = await initSession();
		const response = await post(`/mcp/${org.slug}`, {
			body: { jsonrpc: '2.0', id, method, params },
			headers: {
				'mcp-session-id': sessionId,
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			},
			token,
		});
		const json = await response.json();
		if (json.error) {
			throw new Error(`MCP Error [${json.error.code}]: ${json.error.message}`);
		}
		// Tool-level failures arrive resolved with isError (same convention
		// as the shared mcpToolsCall helper).
		if (json.result?.isError) {
			throw new Error(json.result.content?.[0]?.text ?? 'Tool execution failed');
		}
		return json.result;
	}

	async function initSession(sessionToken: string = token): Promise<string> {
		const initResponse = await post(`/mcp/${org.slug}`, {
			body: {
				jsonrpc: '2.0',
				id: '__views_init__',
				method: 'initialize',
				params: {
					protocolVersion: MCP_PROTOCOL_VERSION,
					capabilities: {},
					clientInfo: { name: 'lobu-test', version: '1.0' },
				},
			},
			token: sessionToken,
		});
		const sessionId = initResponse.headers.get('mcp-session-id');
		expect(sessionId).toBeTruthy();
		await post(`/mcp/${org.slug}`, {
			body: { jsonrpc: '2.0', method: 'notifications/initialized' },
			headers: {
				'mcp-session-id': sessionId!,
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			},
			token: sessionToken,
		});
		return sessionId!;
	}

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		org = await createTestOrganization({ name: 'Views Org', slug: 'views-org' });
		owner = await createTestUser({ email: 'views-mcp@test.com' });
		await addUserToOrganization(owner.id, org.id, 'owner');
		const client = await createTestOAuthClient();
		token = (
			await createTestAccessToken(owner.id, org.id, client.client_id, {
				scope: 'mcp:admin mcp:write mcp:read profile:read',
			})
		).token;
		readlessToken = (
			await createTestAccessToken(owner.id, org.id, client.client_id, {
				scope: 'profile:read',
			})
		).token;
		ownerCtx = ownerAuthContext(org.id, owner.id);
		await ensureMemberEntityType(org.id);
		const viewKinds = { 'test.poked': { description: 'A view action fired' } };
		const sql = getTestDb();
		await sql`
      UPDATE entity_types SET event_kinds = ${sql.json(viewKinds)}
      WHERE slug = '$member' AND organization_id = ${org.id}
    `;
		primeMemberEventKinds(org.id, viewKinds);
		const entity = await createTestEntity({
			name: 'Acme',
			entity_type: 'company',
			organization_id: org.id,
			created_by: owner.id,
		});
		entityId = entity.id;
		await executeTool(
			'manage_views',
			{
				action: 'set',
				source_code: viewModule(
					{
						key: 'board',
						name: 'Board',
						description: 'A board view',
						attach: [{ collection: 'company' }, { record: 'company' }],
						params: { by: { type: 'string', default: 'owner' } },
						actions: { retry: { emits: 'test.poked' } },
						resources: ['https://tiles.example.com'],
					},
					VIEW_SOURCE
				),
			},
			TEST_ENV,
			ownerCtx
		);
	});

	afterAll(async () => {
		await cleanupTestDatabase();
	});

	it('lists the single stable loader resource', async () => {
		const result = await rpc('resources/list', {});
		const uris = result.resources.map((r: { uri: string }) => r.uri);
		// The id is literal: hosts cache the listed id at connect time, so a
		// bump breaks already-connected users (same rule as the interaction
		// shell). Per-view bundles are NOT listed: the listed id must stay
		// stable while views come and go.
		expect(uris).toContain('ui://lobu/views');
		expect(uris).not.toContain('ui://lobu/views/board');
		const loader = result.resources.find(
			(r: { uri: string }) => r.uri === LOBU_VIEWS_RESOURCE_URI
		);
		expect(loader.mimeType).toBe('text/html;profile=mcp-app');
		expect(loader._meta.ui).toBeDefined();
	});

	it('reads the loader shell: hand-written, no guest SDK chain', async () => {
		const result = await rpc('resources/read', {
			uri: LOBU_VIEWS_RESOURCE_URI,
		});
		const html = result.contents[0].text as string;
		expect(result.contents[0].mimeType).toBe('text/html;profile=mcp-app');
		expect(html).toContain('lobu-views-loader');
		// Standard handshake + every delivery the loader accepts: the sandbox
		// push (Claude), the resource fetch for the tool-input key, and the
		// same-origin posted bundle.
		expect(html).toContain('lobu:views-bundle');
		// §10(a): the loader ships no ext-apps/React/framework bytes.
		expect(html).not.toContain('ext-apps');
		expect(html).not.toContain('react');
		// The stable shell now also owns the workspace/view picker and the full
		// theme token set, without a framework bundle or remote assets.
		expect(html.length).toBeLessThan(20480);
	});

	it('reads a per-view shell with the bundle inlined', async () => {
		const result = await rpc('resources/read', {
			uri: 'ui://lobu/views/board',
		});
		const html = result.contents[0].text as string;
		expect(html).toContain('name="lobu-view" content="board"');
		expect(html).toContain('name="lobu-view-hash"');
		expect(html).toContain('<div id="root"></div>');
		// The shell inlines the runtime (react, @lobu/views) and the view code
		// only: no server module may leak into a served shell.
		expect(html).toContain('__lobuViews');
		expect(html).not.toContain('serverCompileStamp');
		// No relative asset URLs and no <base href>: claude.ai hardcodes
		// base-uri 'self', so both would 404 there.
		expect(html).not.toMatch(/src="\.\//);
		expect(html).not.toContain('<base');
		// The host may load images from the view's declared origins, and the
		// view may connect to and frame nothing.
		const { csp } = result.contents[0]._meta.ui;
		expect(csp.resourceDomains).toContain('https://tiles.example.com');
		expect(csp.connectDomains).toEqual([]);
		expect(csp.frameDomains).toEqual([]);
	});

	it('fails closed on a removed view resource', async () => {
		await expect(
			rpc('resources/read', { uri: 'ui://lobu/views/gone' })
		).rejects.toThrow(/Unknown resource/);
	});

	it('requires read scope for per-view bundle reads', async () => {
		const sessionId = await initSession(readlessToken);
		const response = await post(`/mcp/${org.slug}`, {
			body: {
				jsonrpc: '2.0',
				id: 'readless',
				method: 'resources/read',
				params: { uri: 'ui://lobu/views/board' },
			},
			headers: {
				'mcp-session-id': sessionId,
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			},
			token: readlessToken,
		});
		const json = await response.json();
		expect(json.error?.message ?? '').toMatch(/read access/);
	});

	it('lists open_view bound to the loader with an outputSchema', async () => {
		const result = await rpc('tools/list', {});
		const openView = result.tools.find(
			(t: { name: string }) => t.name === 'open_view'
		);
		expect(openView).toBeDefined();
		// One tool binds ONE stable resource (literal: the binding is the
		// host's cache key, never a per-view uri).
		expect(openView._meta.ui.resourceUri).toBe('ui://lobu/views');
		expect(openView._meta['openai/outputTemplate']).toBe(
			LOBU_VIEWS_RESOURCE_URI
		);
		expect(openView.outputSchema).toBeDefined();
		expect(openView.inputSchema.required ?? []).not.toContain('key');
		expect(openView._meta['openai/ui'].entrypoints).toEqual([
			{ type: 'global' }, { type: 'thread' },
		]);
		// invoke_view_action stays app-only: hidden from the list, callable
		// by name from a rendered frame.
		expect(
			result.tools.some((t: { name: string }) => t.name === 'invoke_view_action')
		).toBe(false);
	});

	it('opens a workspace view picker without arguments and excludes views needing a subject', async () => {
		await executeTool('manage_views', {
			action: 'set',
			source_code: viewModule({ key: 'workspace-home', name: 'Workspace home', attach: [{ workspace: true }] }, VIEW_SOURCE),
		}, TEST_ENV, ownerCtx);
		const result = await rpc('tools/call', { name: 'open_view', arguments: {} });
		expect(result.structuredContent.resource).toBe(LOBU_VIEWS_RESOURCE_URI);
		expect(result.structuredContent.picker.organization).toBe(org.slug);
		expect(result.structuredContent.picker.workspaces).toEqual([{ slug: org.slug, name: org.name }]);
		expect(result.structuredContent.picker.views.map((v: { key: string }) => v.key)).toContain('workspace-home');
		expect(result.structuredContent.picker.views.map((v: { key: string }) => v.key)).not.toContain('board');
		expect(JSON.stringify(result.structuredContent)).not.toContain('source_code');
		await executeTool('manage_views', { action: 'remove', key: 'workspace-home' }, TEST_ENV, ownerCtx);
	});

	it('account picker only lists live granted memberships and opens an explicitly selected workspace', async () => {
		const outside = await createTestOrganization({ name: 'Other private workspace' });
		await addUserToOrganization(owner.id, outside.id, 'owner');
		const accountCtx = { ...ownerCtx, organizationId: null, tokenOrganizationId: null, memberRole: null,
			scopedToOrg: false, allowCrossOrg: true, grantedOrganizationIds: [org.id] };
		const result: any = await executeTool('open_view', {}, TEST_ENV, accountCtx);
		expect(result.picker.workspaces).toEqual([{ slug: org.slug, name: org.name }]);
		expect(result.picker.views).toEqual([]);
		const selected: any = await executeTool('open_view', { workspace: org.slug }, TEST_ENV, accountCtx);
		expect(selected.picker.organization).toBe(org.slug);
		await expect(executeTool('open_view', { workspace: outside.slug }, TEST_ENV, accountCtx))
			.rejects.toMatchObject({ httpStatus: 403 });
		const sql = getTestDb();
		await sql`DELETE FROM member WHERE "userId" = ${owner.id} AND "organizationId" = ${org.id}`;
		try {
			const revoked: any = await executeTool('open_view', {}, TEST_ENV, accountCtx);
			expect(revoked.picker.workspaces).toEqual([]);
			await expect(executeTool('open_view', { workspace: org.slug }, TEST_ENV, accountCtx))
				.rejects.toMatchObject({ httpStatus: 403 });
		} finally {
			await addUserToOrganization(owner.id, org.id, 'owner');
		}
	});

	it('rejects view params without a view key instead of silently ignoring them', async () => {
		await expect(executeTool('open_view', { params: { by: 'stage' } }, TEST_ENV, ownerCtx))
			.rejects.toMatchObject({ httpStatus: 400 });
	});

	it('revalidates explicit resource workspaces on an account MCP connection', async () => {
		const client = await createTestOAuthClient();
		const access = await createTestAccessToken(owner.id, org.id, client.client_id, { scope: 'mcp:read', grantedOrganizationIds: [org.id] });
		const sql = getTestDb();
		await sql`UPDATE oauth_tokens SET organization_id = NULL WHERE client_id = ${client.client_id}`;
		const options = { token: access.token };
		const listed = await mcpRequest('tools/list', {}, options);
		const entry = listed.result.tools.find((t: { name: string }) => t.name === 'open_view');
		expect(entry.inputSchema.required ?? []).toEqual([]);
		const opened = await mcpRequest('tools/call', { name: 'open_view', arguments: { workspace: org.slug, key: 'board', scope: { type: 'company' } } }, options);
		expect(opened.result.structuredContent.resource).toBe(`ui://lobu/views/board?organization=${org.slug}`);
		const uri = opened.result.structuredContent.resource;
		const resource = await mcpRequest('resources/read', { uri }, options);
		expect(resource.result.contents[0].text).toContain('lobu-view-hash');
		// A host that refuses that read gets the same page from open_view, only
		// when the frame asks, and never where the model reads the result.
		const openPage = (workspace: string) => mcpRequest('tools/call', {
			name: 'open_view',
			arguments: { workspace, key: 'board', scope: { type: 'company' }, _meta: { 'lobu/view-page': true } },
		}, options);
		const paged = await openPage(org.slug);
		expect(paged.result._meta['lobu/view-page']).toBe(resource.result.contents[0].text);
		expect(paged.result.structuredContent).toEqual(opened.result.structuredContent);
		expect(JSON.stringify(paged.result.content)).not.toContain('lobu-view-hash');
		expect(opened.result._meta).not.toHaveProperty('lobu/view-page');
		// ChatGPT's published schema still names the workspace `organization`.
		const retiredName = await mcpRequest('tools/call', {
			name: 'open_view',
			arguments: { organization: org.slug, key: 'board', scope: { type: 'company' }, _meta: { 'lobu/view-page': true } },
		}, options);
		expect(retiredName.result._meta['lobu/view-page']).toBe(resource.result.contents[0].text);
		const unnamed = await mcpRequest('resources/read', { uri: 'ui://lobu/views/board' }, options);
		expect(unnamed.error.message).toContain('needs its workspace');
		const outside = await createTestOrganization({ name: 'Ungrantable workspace' });
		const denied = await mcpRequest('resources/read', { uri: `ui://lobu/views/board?organization=${outside.slug}` }, options);
		expect(denied.error).toBeDefined();
		const deniedPage = await openPage(outside.slug);
		expect(deniedPage.result.isError).toBe(true);
		expect(deniedPage.result._meta ?? {}).not.toHaveProperty('lobu/view-page');
		await sql`DELETE FROM member WHERE "userId" = ${owner.id} AND "organizationId" = ${org.id}`;
		try {
			const revoked = await mcpRequest('resources/read', { uri }, options);
			expect(revoked.error).toBeDefined();
			const revokedPage = await openPage(org.slug);
			expect(revokedPage.result.isError).toBe(true);
			expect(revokedPage.result._meta ?? {}).not.toHaveProperty('lobu/view-page');
		} finally {
			await addUserToOrganization(owner.id, org.id, 'owner');
		}
	});

	it('routes frame reads and actions per request without changing the account session', async () => {
		const second = await createTestOrganization({ name: 'Second view workspace' });
		await addUserToOrganization(owner.id, second.id, 'owner');
		const other = await createTestEntity({ name: 'Second workspace record', entity_type: 'company', organization_id: second.id, created_by: owner.id });
		const client = await createTestOAuthClient();
		const access = await createTestAccessToken(owner.id, org.id, client.client_id, { scope: 'mcp:read mcp:write', grantedOrganizationIds: [org.id, second.id] });
		const sql = getTestDb();
		await sql`UPDATE oauth_tokens SET organization_id = NULL WHERE client_id = ${client.client_id}`;
		const options = { token: access.token };
		// Both carriers of the pin must route, refuse and record alike.
		const inMeta = (organization: unknown, name: string, args: object) => mcpRequest('tools/call', { name, arguments: args, _meta: { 'lobu/view-workspace': organization } }, options);
		const inArguments = (organization: unknown, name: string, args: object) => mcpRequest('tools/call', { name, arguments: { ...args, _meta: { 'lobu/view-workspace': organization } } }, options);
		const query = { sql: `SELECT id FROM entities WHERE id IN (${entityId}, ${other.id}) ORDER BY id` };
		for (const call of [inMeta, inArguments]) {
			const first = await call(org.slug, 'query_sql', query);
			expect(first.result.isError).not.toBe(true);
			expect(first.result.structuredContent.rows).toEqual([{ id: entityId }]);
			const next = await call(second.slug, 'query_sql', query);
			expect(next.result.structuredContent.rows).toEqual([{ id: other.id }]);
			const openedAction = await call(org.slug, 'invoke_view_action', { view: 'board', action: 'retry', interaction_id: `frame-routing-test-${call.name}` });
			expect(openedAction.result.structuredContent.created).toBe(true);
			const [event] = await sql`SELECT organization_id FROM events WHERE id = ${openedAction.result.structuredContent.event_id}`;
			expect(event.organization_id).toBe(org.id);
			const mismatch = await call(org.slug, 'query_sql', { ...query, workspace: second.slug });
			expect(mismatch.result.isError).toBe(true);
		}
		const both = (inMetaSlug: string, inArgumentsSlug: string) => mcpRequest('tools/call', { name: 'query_sql', arguments: { ...query, _meta: { 'lobu/view-workspace': inArgumentsSlug } }, _meta: { 'lobu/view-workspace': inMetaSlug } }, options);
		expect((await both(org.slug, org.slug)).result.structuredContent.rows).toEqual([{ id: entityId }]);
		expect((await both(org.slug, second.slug)).result.structuredContent.error).toMatchObject({ code: 'VALIDATION' });
		// Anything else under `_meta` is still an unknown argument,
		// including beside a key we read, and the page flag on another tool.
		for (const stray of [
			{ other: true },
			{ 'lobu/view-workspace': org.slug, other: true },
			{ 'lobu/view-workspace': org.slug, 'lobu/view-page': true },
		]) {
			const refused = await mcpRequest('tools/call', { name: 'query_sql', arguments: { ...query, workspace: org.slug, _meta: stray } }, options);
			expect(refused.result.isError).toBe(true);
		}
		const unscoped = await mcpRequest('tools/call', { name: 'query_sql', arguments: query }, options);
		expect(unscoped.result.isError).toBe(true);
		const pinned = await mcpRequest('tools/call', { name: 'query_sql', arguments: query, _meta: { 'lobu/view-workspace': second.slug } }, { token, orgSlug: org.slug });
		expect(pinned.result.isError).toBe(true);
		for (const invalid of ['', 42, { slug: org.slug }]) {
			expect((await inMeta(invalid, 'query_sql', query)).result.isError).toBe(true);
			expect((await inArguments(invalid, 'query_sql', query)).result.isError).toBe(true);
		}
		await sql`DELETE FROM member WHERE "userId" = ${owner.id} AND "organizationId" = ${second.id}`;
		try {
			expect((await inMeta(second.slug, 'query_sql', query)).result.isError).toBe(true);
			expect((await inArguments(second.slug, 'query_sql', query)).result.isError).toBe(true);
		} finally { await addUserToOrganization(owner.id, second.id, 'owner'); }
		const readOnly = await createTestAccessToken(owner.id, org.id, client.client_id, { scope: 'mcp:read', grantedOrganizationIds: [org.id] });
		await sql`UPDATE oauth_tokens SET organization_id = NULL WHERE client_id = ${client.client_id}`;
		const blocked = await mcpRequest('tools/call', { name: 'invoke_view_action', arguments: { view: 'board', action: 'retry' }, _meta: { 'lobu/view-workspace': org.slug } }, { token: readOnly.token });
		expect(blocked.result.isError).toBe(true);
		const ungranted = await mcpRequest('tools/call', { name: 'query_sql', arguments: query, _meta: { 'lobu/view-workspace': second.slug } }, { token: readOnly.token });
		expect(ungranted.result.isError).toBe(true);
	});

	it('open_view returns the frame shape: per-view resource + canonical params', async () => {
		const result = await rpc('tools/call', {
			name: 'open_view',
			arguments: { key: 'board', scope: { type: 'company' }, params: { by: 'stage', extra: 'ignored' } },
		});
		expect(result.structuredContent.view).toBe('board');
		expect(result.structuredContent.resource).toBe('ui://lobu/views/board');
		// Declared params validate; unknown names are ignored.
		expect(result.structuredContent.params).toEqual({ by: 'stage' });
		// The frame scope and the page named by the URL must agree. The query
		// string carries only the view's declared params, with no host key.
		expect(result.structuredContent.scope).toEqual({ type: 'company' });
		const url = new URL(result.structuredContent.url);
		expect(url.pathname).toBe('/views-org/company/-/views/board');
		expect(Object.fromEntries(url.searchParams)).toEqual({ by: 'stage' });
		// The result binds the stable loader id, not the per-view one.
		expect(result._meta['openai/outputTemplate']).toBe(
			LOBU_VIEWS_RESOURCE_URI
		);
	});

	it('roundtrips shared collection selection independently of view params', async () => {
		const collection = { search: 'Acme', filters: [{ field: 'tier', op: 'eq', value: 'large' }] };
		const result = await rpc('tools/call', {
			name: 'open_view', arguments: { key: 'board', scope: { type: 'company', collection }, params: { by: 'stage' } },
		});
		expect(result.structuredContent.scope).toEqual({ type: 'company', collection });
		expect(result.structuredContent.params).toEqual({ by: 'stage' });
		const url = new URL(result.structuredContent.url);
		expect(JSON.parse(url.searchParams.get('$collection')!)).toEqual(collection);
		for (const scope of [{ collection }, { type: 'company', entity: entityId, collection }]) {
			await expect(executeTool('open_view', { key: 'board', scope }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
		}
	});

	it('open_view fills param defaults and rejects mistyped params', async () => {
		const result = await rpc('tools/call', {
			name: 'open_view',
			arguments: { key: 'board', scope: { type: 'company' } },
		});
		expect(result.structuredContent.params).toEqual({ by: 'owner' });
		await expect(
			rpc('tools/call', {
				name: 'open_view',
				arguments: { key: 'board', scope: { type: 'company' }, params: { by: 42 } },
			})
		).rejects.toThrow(/must be a string/);
	});

	it('honors conditional collection attachments and reserves the shared query key', async () => {
		const declaration = {
			key: 'large-accounts', name: 'Large accounts', description: 'Selected accounts',
			attach: [{ collection: 'company', when: { tier: 'large' } }],
		};
		await executeTool('manage_views', { action: 'set', source_code: viewModule(declaration, VIEW_SOURCE) }, TEST_ENV, ownerCtx);
		const collection = { filters: [{ field: 'tier', op: 'eq', value: 'large' }] };
		const matching = await rpc('tools/call', {
			name: 'open_view', arguments: { key: 'large-accounts', scope: { type: 'company', collection } },
		});
		expect(matching.structuredContent.scope.collection).toEqual(collection);
		for (const scope of [{ type: 'company' }, { entity: entityId }]) {
			await expect(executeTool('open_view', { key: 'large-accounts', scope }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
		}
		await expect(executeTool('manage_views', { action: 'set', source_code: viewModule({ ...declaration, params: { '$collection': { type: 'string' } } }, VIEW_SOURCE) }, TEST_ENV, ownerCtx)).rejects.toThrow(/reserved/);
		await executeTool('manage_views', { action: 'remove', key: 'large-accounts' }, TEST_ENV, ownerCtx);
	});

	it('open_view refuses an unscoped non-workspace view instead of inferring its type', async () => {
		for (const args of [{ key: 'board' }, { key: 'board', scope: {} }]) {
			await expect(executeTool('open_view', args, TEST_ENV, ownerCtx)).rejects.toMatchObject({
				httpStatus: 400,
				message: "View 'board' has no page without a scope; pass scope.type or scope.entity (it is a tab on 'company')",
			});
		}
	});

	it('open_view resolves entity scope through entities JOIN entity_types', async () => {
		const result = await rpc('tools/call', {
			name: 'open_view',
			arguments: { key: 'board', scope: { entity: entityId } },
		});
		expect(new URL(result.structuredContent.url).pathname).toMatch(
			/^\/views-org\/company\/[^/]+\/-\/views\/board$/
		);
		await expect(
			rpc('tools/call', {
				name: 'open_view',
				arguments: { key: 'board', scope: { entity: 999999 } },
			})
		).rejects.toThrow(/not found/);
	});

	/** Views that differ from `board` only in where they attach; removed after
	 *  each case so the listing tests below still see `board` alone. */
	const attachedViews: string[] = [];
	async function setAttachedView(key: string, attach: unknown[]) {
		attachedViews.push(key);
		await executeTool(
			'manage_views',
			{
				action: 'set',
				source_code: viewModule(
					{ key, attach, params: { by: { type: 'string', default: 'owner' } } },
					VIEW_SOURCE
				),
			},
			TEST_ENV,
			ownerCtx
		);
	}
	afterEach(async () => {
		for (const key of attachedViews.splice(0)) {
			await executeTool('manage_views', { action: 'remove', key }, TEST_ENV, ownerCtx);
		}
	});

	const openPath = async (args: Record<string, unknown>) =>
		new URL(
			(await rpc('tools/call', { name: 'open_view', arguments: args }))
				.structuredContent.url
		).pathname;

	it('open_view sends an unscoped workspace view to its top-level page', async () => {
		await setAttachedView('hub', [{ workspace: true }, { collection: 'company' }]);
		expect(await openPath({ key: 'hub' })).toBe('/views-org/hub');
		const opened = await rpc('tools/call', { name: 'open_view', arguments: { key: 'hub', scope: {} } });
		expect(opened.structuredContent.scope).toEqual({});
	});

	it('open_view refuses a link the host would render as a missing view', async () => {
		// A type page mounts only that type's tabs.
		await setAttachedView('deals', [{ collection: 'deal' }]);
		await expect(
			openPath({ key: 'deals', scope: { type: 'company' } })
		).rejects.toThrow(/not a tab on type 'company'/);
		await expect(
			openPath({ key: 'deals', scope: { entity: entityId } })
		).rejects.toThrow(/not attached to entity/);
		// Two type tabs and no workspace attachment: there is no one page to pick.
		await setAttachedView('both', [
			{ collection: 'company' },
			{ collection: 'deal' },
		]);
		await expect(openPath({ key: 'both' })).rejects.toThrow(/pass scope.type/);
		// A record pin has no page of its own without the record.
		await setAttachedView('pinned', [{ record: 'company', id: entityId }]);
		await expect(openPath({ key: 'pinned' })).rejects.toThrow('pass scope.type or scope.entity');
		expect(await openPath({ key: 'pinned', scope: { entity: entityId } })).toMatch(
			/^\/views-org\/company\/[^/]+\/-\/views\/pinned$/
		);
	});

	it('open_view requires scope even for missing types and validates explicit types', async () => {
		await setAttachedView('gone', [{ collection: 'deal' }]);
		await expect(executeTool('open_view', { key: 'gone' }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
		await expect(openPath({ key: 'gone', scope: { type: 'deal' } })).rejects.toThrow(/Entity type 'deal' not found/);
		await createTestEntity({
			name: 'Old Plan',
			entity_type: 'retired',
			organization_id: org.id,
			created_by: owner.id,
		});
		await setAttachedView('retired-tab', [{ collection: 'retired' }]);
		expect(await openPath({ key: 'retired-tab', scope: { type: 'retired' } })).toBe('/views-org/retired/-/views/retired-tab');
		const sql = getTestDb();
		await sql`
      UPDATE entity_types SET deleted_at = NOW()
      WHERE slug = 'retired' AND organization_id = ${org.id}
    `;
		await expect(executeTool('open_view', { key: 'retired-tab' }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
		await expect(openPath({ key: 'retired-tab', scope: { type: 'retired' } })).rejects.toThrow(
			/Entity type 'retired' not found/
		);
	});

	it('open_view opens a record view full page under its record, with its params', async () => {
		await setAttachedView('card', [{ record: 'company' }]);
		const card = await rpc('tools/call', {
			name: 'open_view',
			arguments: { key: 'card', scope: { entity: entityId }, params: { by: 'stage' } },
		});
		const url = new URL(card.structuredContent.url);
		expect(url.pathname).toMatch(/^\/views-org\/company\/[^/]+\/-\/views\/card$/);
		expect(url.searchParams.get('by')).toBe('stage');
		await expect(
			openPath({ key: 'card', scope: { type: 'company' } })
		).rejects.toThrow(/not a tab on type 'company'/);
	});

	it('manage_views rejects a retired attach shape, naming the accepted ones', async () => {
		for (const entry of [
			{ type: 'company', placement: 'tab' },
			{ type: 'company', surface: 'record' },
			{ entity: entityId },
			{ event_kind: 'deal.won' },
		]) {
			await expect(setAttachedView('retired-shape', [entry])).rejects.toThrow(
				/defineView\.attach\.0: Expected \{ record: "<type>", id\?: <entity id> \}, \{ collection/
			);
		}
	});

	it('open_view 404s an unknown view', async () => {
		await expect(
			rpc('tools/call', { name: 'open_view', arguments: { key: 'gone' } })
		).rejects.toThrow(/Unknown view/);
	});

	describe('event subjects', () => {
		// An event attaches by kind AND by the type of an entity it links, so
		// each case below varies exactly one of the two.
		const eventAttach = [{ event: 'deal.won', type: 'company' }];
		async function wonEvent(options: {
			semantic_type?: string;
			entity_ids?: number[];
			organization_id?: string;
		}) {
			return createTestEvent({
				content: 'Closed the Acme deal',
				title: 'Acme won',
				semantic_type: options.semantic_type ?? 'deal.won',
				entity_ids: options.entity_ids ?? [entityId],
				organization_id: options.organization_id ?? org.id,
			});
		}

		it('stores an event attachment and lists it', async () => {
			await setAttachedView('won', eventAttach);
			const views = await rpc('tools/call', {
				name: 'manage_views',
				arguments: { action: 'list' },
			});
			const won = views.structuredContent.views.find(
				(v: { key: string }) => v.key === 'won'
			);
			expect(won.attach).toEqual(eventAttach);
		});

		it('accepts a kind-only attachment and rejects one with a placement', async () => {
			await expect(setAttachedView('kind-only-won', [{ event: 'deal.won' }])).resolves.toBeUndefined();
			await expect(
				setAttachedView('bad-won', [
					{ event: 'deal.won', type: 'company', placement: 'tab' },
				])
			).rejects.toThrow();
			await expect(
				setAttachedView('bad-won', [{ event: 'not a kind!', type: 'company' }])
			).rejects.toThrow(/Expected \{ record/);
		});

		it("open_view scope.event links to the event's view page with its params", async () => {
			await setAttachedView('won', eventAttach);
			const event = await wonEvent({});
			const result = await rpc('tools/call', {
				name: 'open_view',
				arguments: { key: 'won', scope: { event: event.id }, params: { by: 'stage' } },
			});
			const url = new URL(result.structuredContent.url);
			expect(url.pathname).toBe(`/views-org/events/${event.id}/-/views/won`);
			expect(Object.fromEntries(url.searchParams)).toEqual({ by: 'stage' });
			expect(result.structuredContent.scope).toEqual({ event: event.id });
		});

		it("matches the lineage's current version, reached from any of its ids", async () => {
			await setAttachedView('won', eventAttach);
			// The permalink was minted while the deal was still open; the row
			// that superseded it is the won one.
			const draft = await wonEvent({ semantic_type: 'deal.open' });
			const current = await wonEvent({});
			const sql = getTestDb();
			await sql`UPDATE events SET superseded_by = ${current.id} WHERE id = ${draft.id}`;
			await sql`UPDATE events SET supersedes_event_id = ${draft.id} WHERE id = ${current.id}`;
			expect(await openPath({ key: 'won', scope: { event: draft.id } })).toBe(
				`/views-org/events/${draft.id}/-/views/won`
			);
		});

		it('finds the current version past the first page of a long lineage', async () => {
			await setAttachedView('won', eventAttach);
			const sql = getTestDb();
			const versions = [];
			for (let i = 0; i < 100; i++) versions.push(await wonEvent({ semantic_type: 'deal.open' }));
			versions.push(await wonEvent({}));
			for (let i = 1; i < versions.length; i++) {
				await sql`UPDATE events SET superseded_by = ${versions[i].id} WHERE id = ${versions[i - 1].id}`;
				await sql`UPDATE events SET supersedes_event_id = ${versions[i - 1].id} WHERE id = ${versions[i].id}`;
			}
			for (const entry of [versions[0], versions[100]]) {
				expect(await openPath({ key: 'won', scope: { event: entry.id } })).toBe(
					`/views-org/events/${entry.id}/-/views/won`
				);
			}
		});

		it('refuses an event of another kind, or linking no entity of the type', async () => {
			await setAttachedView('won', eventAttach);
			const lost = await wonEvent({ semantic_type: 'deal.lost' });
			await expect(openPath({ key: 'won', scope: { event: lost.id } })).rejects.toThrow(
				/not attached to 'deal.lost' events/
			);
			const person = await createTestEntity({
				name: 'Ada',
				entity_type: 'person',
				organization_id: org.id,
				created_by: owner.id,
			});
			const onPerson = await wonEvent({ entity_ids: [person.id] });
			await expect(openPath({ key: 'won', scope: { event: onPerson.id } })).rejects.toThrow(
				/linked to a company; event \d+ links none/
			);
			const unlinked = await wonEvent({ entity_ids: [] });
			await expect(openPath({ key: 'won', scope: { event: unlinked.id } })).rejects.toThrow(
				/links none/
			);
		});

		it('404s an unknown event and an event of another organization', async () => {
			await setAttachedView('won', eventAttach);
			await expect(openPath({ key: 'won', scope: { event: 987654321 } })).rejects.toThrow(
				/Event 987654321 not found/
			);
			const other = await createTestOrganization({ name: 'Other Org', slug: 'views-other-org' });
			const otherCompany = await createTestEntity({
				name: 'Globex',
				entity_type: 'company',
				organization_id: other.id,
				created_by: owner.id,
			});
			const foreign = await wonEvent({
				entity_ids: [otherCompany.id],
				organization_id: other.id,
			});
			await expect(openPath({ key: 'won', scope: { event: foreign.id } })).rejects.toThrow(
				new RegExp(`Event ${foreign.id} not found`)
			);
		});

		it('never opens an event attachment as a type or record page', async () => {
			// Same `type` as the company tab `board` uses, but it qualifies the
			// event: the type page and the record page do not mount it.
			await setAttachedView('won', eventAttach);
			await expect(openPath({ key: 'won', scope: { type: 'company' } })).rejects.toThrow(
				/not a tab on type 'company'/
			);
			await expect(openPath({ key: 'won', scope: { entity: entityId } })).rejects.toThrow(
				/not attached to entity/
			);
			await expect(openPath({ key: 'won' })).rejects.toThrow(/pass scope.event/);
		});

		it('takes scope.event alone', async () => {
			await setAttachedView('won', eventAttach);
			const event = await wonEvent({});
			await expect(
				openPath({ key: 'won', scope: { event: event.id, type: 'company' } })
			).rejects.toThrow(/scope.event names the view's subject on its own/);
		});
	});

	it('manage_connections reads stay structured over MCP (no text-only fallback)', async () => {
		const list = await rpc('tools/call', {
			name: 'manage_connections',
			arguments: { action: 'list' },
		});
		expect(list.structuredContent).toBeDefined();
		const views = await rpc('tools/call', {
			name: 'manage_views',
			arguments: { action: 'list' },
		});
		expect(views.structuredContent.views).toHaveLength(1);
		expect(views.structuredContent.views[0].key).toBe('board');
	});

	it('invoke_view_action dispatches by name with structured content', async () => {
		const result = await rpc('tools/call', {
			name: 'invoke_view_action',
			arguments: { view: 'board', action: 'retry', interaction_id: 'mcp-9' },
		});
		expect(result.structuredContent.created).toBe(true);
		expect(result.structuredContent.event_type).toBe('test.poked');
		expect(result.structuredContent.event_id).toBeGreaterThan(0);
	});

	it('serves the shell over the authenticated route with hash headers', async () => {
		const response = await get(`/api/${org.slug}/views/board/shell`, { token });
		expect(response.status).toBe(200);
		// Fetch-only data: text/plain plus nosniff so direct navigation can
		// never execute the authored bundle as application-origin script. The
		// web host fetches response.text() into its sandboxed srcdoc.
		expect(response.headers.get('content-type')).toContain('text/plain');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('x-lobu-view-hash')).toMatch(/^[0-9a-f]{16}$/);
		expect(Number(response.headers.get('x-lobu-view-bytes'))).toBeGreaterThan(0);
		const html = await response.text();
		expect(html).toContain('name="lobu-view" content="board"');

		const missing = await get(`/api/${org.slug}/views/gone/shell`, { token });
		expect(missing.status).toBe(404);
	});

	it("stamps the workspace's own subdomain as the link root when the shell is fetched there", async () => {
		const saved = { gateway: process.env.PUBLIC_GATEWAY_URL, zone: process.env.AUTH_COOKIE_DOMAIN };
		process.env.PUBLIC_GATEWAY_URL = 'https://app.zone.test';
		process.env.AUTH_COOKIE_DOMAIN = '.zone.test';
		__resetPublicOriginCachesForTests();
		const workspaceRoot = async (host: string) => {
			const response = await get(`/api/${org.slug}/views/board/shell`, { token, headers: { host } });
			expect(response.status).toBe(200);
			const html = await response.text();
			const marker = 'name="lobu-workspace" content="';
			const start = html.indexOf(marker) + marker.length;
			return html.slice(start, html.indexOf('"', start));
		};
		try {
			// On the workspace's own host, a record link must resolve to that
			// host: the web app keeps same-origin links in the workspace (peek)
			// and sends every other origin to a new tab.
			expect(await workspaceRoot(`${org.slug}.zone.test`)).toBe(`https://${org.slug}.zone.test/${org.slug}/`);
			// The canonical host, and a host that is not this workspace's, keep
			// the configured public origin.
			expect(await workspaceRoot('app.zone.test')).toBe(`https://app.zone.test/${org.slug}/`);
			expect(await workspaceRoot('elsewhere.example')).toBe(`https://app.zone.test/${org.slug}/`);
			// A Host that only starts with the workspace's subdomain must not
			// smuggle another origin in as userinfo or a path.
			for (const crafted of [`${org.slug}.zone.test:443@evil.example`, `${org.slug}.zone.test/evil.example`]) {
				expect(await workspaceRoot(crafted)).toBe(`https://app.zone.test/${org.slug}/`);
			}
		} finally {
			for (const [key, value] of [['PUBLIC_GATEWAY_URL', saved.gateway], ['AUTH_COOKIE_DOMAIN', saved.zone]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			__resetPublicOriginCachesForTests();
		}
	});

	/** Mark board's bundle as built by an older server compiler. */
	async function staleBoard() {
		const sql = getTestDb();
		const [stored] = await sql<{ content_hash: string; compiled_code: string }[]>`
			SELECT content_hash, compiled_code FROM views WHERE organization_id = ${org.id} AND key = 'board'
		`;
		await sql`
			UPDATE views SET compiled_code = '/*stale-bundle*/',
				compile_config_hash = ${serverCompileStamp('/*stale-bundle*/', 'older-compiler')}
			WHERE organization_id = ${org.id} AND key = 'board'
		`;
		const read = async () =>
			(await sql<{ compiled_code: string; compile_config_hash: string | null }[]>`
				SELECT compiled_code, compile_config_hash FROM views WHERE organization_id = ${org.id} AND key = 'board'
			`)[0];
		return { stored, read };
	}

	async function listedBoardHash(): Promise<string> {
		const list = await rpc('tools/call', { name: 'manage_views', arguments: { action: 'list' } });
		return list.structuredContent.views.find((v: { key: string }) => v.key === 'board').content_hash;
	}

	it.each(['shell', 'resource'] as const)('serves stored bytes while a stale %s rebuild is validating', async (surface) => {
		const { stored, read } = await staleBoard();
		expect(await listedBoardHash()).not.toBe(stored.content_hash);
		const gate = validator.pauseNext();
		const response = surface === 'shell'
			? get(`/api/${org.slug}/views/board/shell`, { token }).then(async res => { expect(res.status).toBe(200); return res.text(); })
			: rpc('resources/read', { uri: 'ui://lobu/views/board' }).then(result => result.contents[0].text);
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			// A stalled validator must not hold either user-facing response.
			const html = await Promise.race([response, new Promise<never>((_, reject) => {
				deadline = setTimeout(() => reject(new Error('View read waited for browser validation')), 2000);
			})]);
			expect(html).toContain('stale-bundle');
			await gate.entered;
			expect((await read()).compiled_code).toBe('/*stale-bundle*/');
		} finally {
			clearTimeout(deadline);
			gate.resume();
			await response.catch(() => {});
		}
		await expect.poll(async () => (await read()).compiled_code).toBe(stored.compiled_code);
		expect((await read()).compile_config_hash).toBe(serverCompileStamp(stored.compiled_code));
	});

	it('rejects the shell route without read scope', async () => {
		const denied = await get(`/api/${org.slug}/views/board/shell`, {
			token: readlessToken,
		});
		expect(denied.status).toBe(403);
	});

	it('serves a CLI-supplied bundle verbatim in the shell', async () => {
		const sentinel = '/*lobu-pr2-shell-sentinel*/';
		await executeTool(
			'manage_views',
			{
				action: 'set',
				source_code: viewModule({ key: 'cli-bundle', attach: [] }),
				compiled_code: `${sentinel}console.log(1);`,
			},
			TEST_ENV,
			ownerCtx
		);
		const response = await get(`/api/${org.slug}/views/cli-bundle/shell`, { token });
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(sentinel);
	});

	it('fires actions over the web route and validates the body', async () => {
		await executeTool(
			'manage_views',
			{
				action: 'set',
				source_code: viewModule(
					{ key: 'pipeline2', attach: [], actions: { markWon: { emits: 'test.poked' } } },
					VIEW_SOURCE
				),
			},
			TEST_ENV,
			ownerCtx
		);
		const fired = await post(`/api/${org.slug}/views/pipeline2/actions/markWon`, {
			token,
			body: { value: { id: entityId }, interaction_id: 'web-markwon' },
		});
		expect(fired.status).toBe(200);
		const body = await fired.json();
		expect(body.created).toBe(true);
		expect(body.event_type).toBe('test.poked');

		const sql = getTestDb();
		const rows = await sql`
      SELECT semantic_type, origin_type FROM events WHERE id = ${body.event_id}
    `;
		expect(rows[0]).toMatchObject({
			semantic_type: 'test.poked',
			origin_type: 'view_interaction',
		});

		const missingId = await post(`/api/${org.slug}/views/board/actions/retry`, {
			token,
			body: { value: null },
		});
		expect(missingId.status).toBe(400);
	});
});

/**
 * A public workspace publishes its view LIST and the compiled bundle a visitor
 * needs to render one. It never publishes source: `manage_views get` and the
 * MCP resource that carries the module stay signed-in-only.
 */
describe('views on a public org publish the list, never the source', () => {
	let publicSlug: string;

	async function anonymousRpc(method: string, params: unknown) {
		const initRes = await post(`/mcp/${publicSlug}`, {
			body: {
				jsonrpc: '2.0',
				id: 'anon-init',
				method: 'initialize',
				params: {
					protocolVersion: MCP_PROTOCOL_VERSION,
					capabilities: {},
					clientInfo: { name: 'public-visitor', version: '1.0' },
				},
			},
		});
		const sessionId = initRes.headers.get('mcp-session-id');
		expect(sessionId).toBeTruthy();
		const res = await post(`/mcp/${publicSlug}`, {
			body: { jsonrpc: '2.0', id: 'anon-1', method, params },
			headers: { 'mcp-session-id': sessionId!, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
		});
		return res.json();
	}

	beforeAll(async () => {
		const publicOrg = await createTestOrganization({
			name: 'Views Public Org',
			slug: 'views-public-org',
			visibility: 'public',
		});
		publicSlug = publicOrg.slug;
		const pubOwner = await createTestUser({ email: 'views-public@test.com' });
		await addUserToOrganization(pubOwner.id, publicOrg.id, 'owner');
		const pubCtx: AuthContext = ownerAuthContext(publicOrg.id, pubOwner.id);
		await executeTool(
			'manage_views',
			{
				action: 'set',
				source_code: viewModule(
					{ key: 'board', attach: [{ collection: 'company' }], actions: { retry: { emits: 'test.poked' } } },
					VIEW_SOURCE
				),
			},
			TEST_ENV,
			pubCtx
		);
	});

	it('anonymous resources/read cannot retrieve the per-view bundle', async () => {
		const json = await anonymousRpc('resources/read', {
			uri: 'ui://lobu/views/board',
		});
		expect(json.error?.message ?? '').toMatch(/auth|sign|login/i);
		expect(JSON.stringify(json.result ?? null)).not.toContain('lobu-view');
	});

	it('anonymous tools/call cannot read view source via manage_views', async () => {
		const json = await anonymousRpc('tools/call', {
			name: 'manage_views',
			arguments: { action: 'get', key: 'board' },
		});
		expect(json.result?.isError ?? json.error).toBeTruthy();
		expect(JSON.stringify(json)).not.toContain('export default');
	});

	it('anonymous REST cannot read view source via manage_views', async () => {
		const res = await post(`/api/${publicSlug}/manage_views`, {
			body: { action: 'get', key: 'board' },
		});
		expect(res.status).not.toBe(200);
		expect(await res.text()).not.toContain('export default');
	});

	it('anonymous tools/list stays scope-filtered to search', async () => {
		const json = await anonymousRpc('tools/list', {});
		const names = (json.result?.tools as Array<{ name: string }>).map(
			(t) => t.name
		);
		// `list` being public admits the REST call below, not the MCP tool: an
		// anonymous session still has no read scope, so admin-tier tools stay
		// off the listing just as manage_entity does.
		expect(names).not.toContain('manage_views');
	});

	it('anonymous REST lists views on a public org without their source', async () => {
		const res = await post(`/api/${publicSlug}/manage_views`, {
			body: { action: 'list' },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			views: Array<Record<string, unknown>>;
		};
		expect(json.views.map((v) => v.key)).toEqual(['board']);
		const body = JSON.stringify(json);
		expect(body).not.toContain('export default');
		expect(body).not.toContain('source_code');
		expect(body).not.toContain('compiled_code');
		// Nobody's author identity goes to a visitor.
		expect(body).not.toContain('last_writer');
	});

	it('anonymous REST reads the view shell of a public org', async () => {
		const res = await get(`/api/${publicSlug}/public/views/board/shell`);
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('text/plain');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('x-lobu-view-hash')).toMatch(/^[0-9a-f]{16}$/);
		const html = await res.text();
		expect(html).toContain('name="lobu-view" content="board"');
		// The bundle is inlined; the authored module is not.
		expect(html).not.toContain('export default');

		const missing = await get(`/api/${publicSlug}/public/views/gone/shell`);
		expect(missing.status).toBe(404);
	});

	it('anonymous public shell 404s for a private workspace', async () => {
		const privateOrg = await createTestOrganization({
			name: 'Views Private Org',
			slug: 'views-private-org',
		});
		const res = await get(`/api/${privateOrg.slug}/public/views/board/shell`);
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain('lobu-view');
	});

	it('signed-in OAuth nonmember cannot read per-view bundles on a public org', async () => {
		// A user who is a member only of a different workspace: admitted to
		// the public endpoint for discovery, but not a member of the target.
		const otherOrg = await createTestOrganization({
			name: 'Views Other Org',
			slug: 'views-other-org',
		});
		const outsider = await createTestUser({ email: 'views-outsider@test.com' });
		await addUserToOrganization(outsider.id, otherOrg.id, 'member');
		const outsiderClient = await createTestOAuthClient();
		const outsiderToken = (
			await createTestAccessToken(outsider.id, otherOrg.id, outsiderClient.client_id, {
				scope: 'mcp:read profile:read',
			})
		).token;
		const initRes = await post(`/mcp/${publicSlug}`, {
			body: {
				jsonrpc: '2.0',
				id: 'outsider-init',
				method: 'initialize',
				params: {
					protocolVersion: MCP_PROTOCOL_VERSION,
					capabilities: {},
					clientInfo: { name: 'outsider', version: '1.0' },
				},
			},
			token: outsiderToken,
		});
		const sessionId = initRes.headers.get('mcp-session-id');
		expect(sessionId).toBeTruthy();
		const readRes = await post(`/mcp/${publicSlug}`, {
			body: {
				jsonrpc: '2.0',
				id: 'outsider-read',
				method: 'resources/read',
				params: { uri: 'ui://lobu/views/board' },
			},
			headers: {
				'mcp-session-id': sessionId!,
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			},
			token: outsiderToken,
		});
		const readJson = await readRes.json();
		expect(readJson.error?.message ?? '').toMatch(/membership|member/i);
		expect(JSON.stringify(readJson.result ?? null)).not.toContain('lobu-view');
		// Same caller is rejected by manage_views.get as well.
		const callRes = await post(`/mcp/${publicSlug}`, {
			body: {
				jsonrpc: '2.0',
				id: 'outsider-call',
				method: 'tools/call',
				params: { name: 'manage_views', arguments: { action: 'get', key: 'board' } },
			},
			headers: {
				'mcp-session-id': sessionId!,
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			},
			token: outsiderToken,
		});
		const callJson = await callRes.json();
		expect(callJson.result?.isError ?? callJson.error).toBeTruthy();
		expect(JSON.stringify(callJson)).not.toContain('export default');
	});
});
