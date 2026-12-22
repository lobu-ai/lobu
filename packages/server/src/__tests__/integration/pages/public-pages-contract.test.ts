/**
 * Public page contract coverage.
 *
 * Focuses on the public/private boundary and crawlable HTML payloads without
 * restoring the old large page suite verbatim.
 *
 * Skipped automatically when packages/owletto is not initialized — these tests
 * render HTML produced by the web submodule. CI checks it out via
 * LOBU_WEB_DEPLOY_KEY; local clones without that key cannot, so we skip
 * rather than fail on missing assets.
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';
import { get } from '../../setup/test-helpers';
import { MEMBER_ENTITY_TYPE_SLUG } from '../../../tools/constants';

const LEGACY_CANVAS_ENTITY_TYPE_SLUG = '$canvas';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_AVAILABLE = existsSync(
  resolve(__dirname, '../../../../../owletto/src')
);

const publicGatewayUrl = 'https://www.lobu.test/lobu';

describe.skipIf(!WEB_AVAILABLE)('public page contract', () => {
  beforeAll(async () => {
    await cleanupTestDatabase();
    const sql = getTestDb();

    const publicOrg = await createTestOrganization({
      name: 'Public Contract Org',
      slug: 'public-contract-org',
      description: 'Public knowledge workspace for contract tests.',
      visibility: 'public',
    });
    await createTestOrganization({
      name: 'Other Public Org',
      slug: 'other-public-org',
      visibility: 'public',
    });
    await createTestOrganization({
      name: 'Private Contract Org',
      slug: 'private-contract-org',
      visibility: 'private',
    });

    const user = await createTestUser({ email: 'public-contract@test.example.com' });
    await addUserToOrganization(user.id, publicOrg.id, 'owner');

    await sql`
      INSERT INTO entity_types (organization_id, slug, name, description, icon, created_at, updated_at)
      VALUES
        (${publicOrg.id}, 'brand', 'Brand', 'Tracked public brands', '🏢', NOW(), NOW()),
        (${publicOrg.id}, 'product', 'Product', 'Tracked public products', '📦', NOW(), NOW())
    `;
    const [brandType] = await sql`
      SELECT id FROM entity_types
      WHERE organization_id = ${publicOrg.id} AND slug = 'brand'
    `;
    const brandTypeId = Number(brandType?.id);
    expect(brandTypeId).toBeGreaterThan(0);
    await sql`
      INSERT INTO entity_types (
        organization_id, slug, name, description, icon, backing_sql, created_at, updated_at
      )
      VALUES (
        ${publicOrg.id},
        'brand-directory',
        'Brand Directory',
        'Derived public brand directory',
        'list',
        ${`SELECT id, slug, name FROM entities WHERE entity_type_id = ${brandTypeId}`},
        NOW(),
        NOW()
      )
    `;

    const brand = await createTestEntity({
      name: 'Acme Brand',
      entity_type: 'brand',
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    const product = await createTestEntity({
      name: 'Acme Product',
      entity_type: 'product',
      organization_id: publicOrg.id,
      parent_id: brand.id,
      created_by: user.id,
    });
    await sql`
      UPDATE entities SET metadata = ${sql.json({ description: 'A described record.' })}
      WHERE id IN (${brand.id}, ${product.id})
    `;
    await createTestEvent({
      entity_id: brand.id,
      title: 'Brand launch feedback',
      content: 'Customers describe Acme Brand as polished and reliable.',
      connector_key: 'contract.public',
    });

    // A type whose schema says how its fields read: hidden, titled, nested.
    const supplierSchema = {
      type: 'object',
      properties: {
        registry_code: { type: 'string', 'x-hidden': true },
        summary: { type: 'string', 'x-hidden': true },
        domain: { type: 'string', 'x-hidden': true },
        founded_year: { type: 'integer', title: 'Founded' },
        homepage: { type: 'string', format: 'uri', title: 'Website' },
        offices: {
          type: 'array',
          title: 'Offices',
          items: {
            type: 'object',
            properties: {
              city: { type: 'string', title: 'City' },
              desk_ref: { type: 'string', 'x-hidden': true },
            },
          },
        },
      },
    };
    await sql`
      INSERT INTO entity_types (organization_id, slug, name, metadata_schema, created_at, updated_at)
      VALUES (${publicOrg.id}, 'supplier', 'Supplier', ${sql.json(supplierSchema)}, NOW(), NOW())
    `;
    const supplier = await createTestEntity({
      name: 'Northwind Supply',
      entity_type: 'supplier',
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    await sql`
      UPDATE entities
      SET metadata = ${sql.json({
        registry_code: 'REG-HIDDEN-1',
        founded_year: 1998,
        homepage: 'https://northwind.example/about',
        offices: [{ city: 'Lisbon', desk_ref: 'DESK-HIDDEN-2' }, { city: 'Oslo' }],
      })}
      WHERE id = ${supplier.id}
    `;
    const bareSupplier = await createTestEntity({
      name: 'Bare Supply',
      entity_type: 'supplier',
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    await sql`
      UPDATE entities SET metadata = ${sql.json({ registry_code: 'REG-HIDDEN-3', summary: 'HIDDEN prose', domain: 'HIDDEN.example' })}
      WHERE id = ${bareSupplier.id}
    `;
    await createTestEntity({
      name: 'Blank Product',
      entity_type: 'product',
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    const describedChild = await createTestEntity({
      name: 'Bare Supply Kit',
      entity_type: 'product',
      organization_id: publicOrg.id,
      parent_id: bareSupplier.id,
      created_by: user.id,
    });
    await sql`
      UPDATE entities SET metadata = ${sql.json({ description: 'A kit with its own text.' })}
      WHERE id = ${describedChild.id}
    `;

    // System built-in types are per-tenant internals and must not be advertised in the sitemap.
    await sql`
      INSERT INTO entity_types (organization_id, slug, name, description, icon, created_at, updated_at)
      VALUES
        (${publicOrg.id}, ${MEMBER_ENTITY_TYPE_SLUG}, 'Member', 'Organization member', '👤', NOW(), NOW()),
        (${publicOrg.id}, ${LEGACY_CANVAS_ENTITY_TYPE_SLUG}, 'Canvas', 'Automation canvas', 'layout', NOW(), NOW())
    `;
    await createTestEntity({
      name: 'Roster Person',
      entity_type: MEMBER_ENTITY_TYPE_SLUG,
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    const canvas = await createTestEntity({
      name: 'Automation Canvas',
      entity_type: LEGACY_CANVAS_ENTITY_TYPE_SLUG,
      organization_id: publicOrg.id,
      parent_id: brand.id,
      created_by: user.id,
    });
    // Recent-content is org-wide: an event on a system entity would otherwise
    // publish that entity's name and its internal payload.
    await createTestEvent({
      entity_id: canvas.id,
      organization_id: publicOrg.id,
      title: 'Canvas internal state',
      content: 'CANVAS INTERNAL PAYLOAD',
      connector_key: 'contract.canvas',
    });

    // Identity-graph attribution: an event carrying an identifier claimed by a
    // system entity is linked WITHOUT appearing in events.entity_ids. This is
    // the branch entityLinkMatchSql exists for — a filter that trusted
    // entity_ids alone would miss it entirely.
    const systemMember = await createTestEntity({
      name: 'Roster Person Identity',
      entity_type: MEMBER_ENTITY_TYPE_SLUG,
      organization_id: publicOrg.id,
      created_by: user.id,
    });
    await sql`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, created_at, updated_at)
      VALUES (${publicOrg.id}, ${systemMember.id}, 'email', 'roster-identity@contract.test', NOW(), NOW())
    `;
    const identityEvent = await createTestEvent({
      organization_id: publicOrg.id,
      title: 'Identity linked member note',
      content: 'IDENTITY LINKED PAYLOAD',
      connector_key: 'contract.identity',
    });
    await sql`
      UPDATE events
      SET metadata = COALESCE(metadata, '{}'::jsonb) || ${sql.json({ email: 'roster-identity@contract.test' })}
      WHERE id = ${identityEvent.id}
    `;

    // `events` is append-only, so soft-deleting a system entity leaves its
    // events behind. They must stay suppressed, not become public.
    const deletedCanvas = await createTestEntity({
      name: 'Deleted Automation Canvas',
      entity_type: LEGACY_CANVAS_ENTITY_TYPE_SLUG,
      organization_id: publicOrg.id,
      parent_id: brand.id,
      created_by: user.id,
    });
    await createTestEvent({
      entity_id: deletedCanvas.id,
      organization_id: publicOrg.id,
      title: 'Deleted canvas internal state',
      content: 'DELETED CANVAS PAYLOAD',
      connector_key: 'contract.deleted',
    });
    await sql`UPDATE entities SET deleted_at = NOW() WHERE id = ${deletedCanvas.id}`;
  });

  it('renders crawlable HTML and bootstrap data for a public workspace', async () => {
    const response = await get('/public-contract-org', {
      headers: { Accept: 'text/html' },
      env: { PUBLIC_GATEWAY_URL: publicGatewayUrl },
    });

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('public, max-age=300');
    expect(body).toContain('Public Contract Org | Lobu');
    expect(body).toContain('window.__LOBU_PUBLIC_BOOTSTRAP__');
    expect(body).toContain(
      '<meta property="og:image" content="http://localhost/lobu-og.png?v=c4cf0dfc" />'
    );
    expect(body).toContain(
      '<meta name="twitter:image" content="http://localhost/lobu-og.png?v=c4cf0dfc" />'
    );
    expect(body).toContain('Tracked public brands');
    expect(body).toContain('Brand launch feedback');
    // A derived type's count is never computed on the workspace page, so it
    // renders as Live instead of a fabricated "0 entities".
    expect(body).toMatch(/Brand Directory<\/strong>\s*<span[^>]*>Live<\/span>/);
    expect(body).not.toMatch(/Brand Directory<\/strong>\s*<span[^>]*>0 entities/);
  });

  it('renders public entity pages and real 404 HTML for missing pages', async () => {
    const entity = await get('/public-contract-org/brand/acme-brand', {
      headers: { Accept: 'text/html' },
      env: { PUBLIC_GATEWAY_URL: publicGatewayUrl },
    });
    const entityBody = await entity.text();
    expect(entity.status).toBe(200);
    expect(entityBody).toContain('Acme Brand | Public Contract Org | Lobu');
    expect(entityBody).toContain(
      '<link rel="canonical" href="http://localhost/public-contract-org/brand/acme-brand" />'
    );

    const missing = await get('/public-contract-org/brand/missing-brand', {
      headers: { Accept: 'text/html' },
      env: { PUBLIC_GATEWAY_URL: publicGatewayUrl },
    });
    const missingBody = await missing.text();
    expect(missing.status).toBe(404);
    expect(missingBody).toContain('Page Not Found');
    expect(missingBody).toContain('noindex,nofollow');
  });

  it('renders record facts the way the type schema describes them', async () => {
    const renderedPage = async (path: string, workspace = 'public-contract-org') => {
      const response = await get(`/${workspace}/${path}`, {
        headers: { Accept: 'text/html' },
        env: { PUBLIC_GATEWAY_URL: publicGatewayUrl },
      });
      expect(response.status).toBe(200);
      // The bootstrap script carries the raw record for the app; readers and
      // crawlers get the markup and meta tags around it.
      const [beforeBootstrap = ''] = (await response.text()).split(
        'window.__LOBU_PUBLIC_BOOTSTRAP__'
      );
      return beforeBootstrap;
    };

    const page = await renderedPage('supplier/northwind-supply');
    expect(page).toContain('Founded');
    expect(page).toContain('1998');
    expect(page).toContain('href="https://northwind.example/about"');
    expect(page).toContain('City: Lisbon');
    expect(page).toContain('City: Oslo');
    expect(page).not.toContain('HIDDEN');
    expect(page).not.toContain('&quot;city&quot;');
    expect(page).toMatch(/<meta name="description" content="[^"]*Founded: 1998/);

    // A record with nothing to show says what it is, not how empty it is.
    const barePage = await renderedPage('supplier/bare-supply');
    expect(barePage).toContain('Bare Supply, Supplier in Public Contract Org.');
    expect(barePage).not.toContain('HIDDEN');
    expect(barePage).not.toContain('No public items yet.');
    expect(barePage).not.toContain('0 connectors');
    expect(barePage).not.toContain('0 active');

    // The schema is the record's own, however the URL reaches it: an encoded
    // type segment, or another public workspace's path.
    expect(await renderedPage('suppl%69er/bare-supply')).not.toContain('HIDDEN');
    expect(await renderedPage('supplier/bare-supply', 'other-public-org')).not.toContain('HIDDEN');

    // The type's listing takes its blurbs from the same shown fields.
    const listing = await renderedPage('supplier');
    expect(listing).toContain('Bare Supply');
    expect(listing).not.toContain('HIDDEN');
  });

  it('uses the derived list total on public entity-type pages', async () => {
    const response = await get('/public-contract-org/brand-directory', {
      headers: { Accept: 'text/html' },
      env: { PUBLIC_GATEWAY_URL: publicGatewayUrl },
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('>1 entity</dd>');
    expect(body).toContain('"entity_count":1');
  });

  it('sitemap includes public routes and excludes private workspaces', async () => {
    const sitemap = await get('/sitemap.xml', { env: { PUBLIC_GATEWAY_URL: publicGatewayUrl } });
    const sitemapXml = await sitemap.text();

    expect(sitemap.status).toBe(200);
    expect(sitemapXml).toContain('<loc>http://localhost/public-contract-org</loc>');
    expect(sitemapXml).toContain(
      '<loc>http://localhost/public-contract-org/brand/acme-brand</loc>'
    );
    expect(sitemapXml).toContain(
      '<loc>http://localhost/public-contract-org/brand/acme-brand/product/acme-product</loc>'
    );
    expect(sitemapXml).not.toContain('private-contract-org');
  });

  it('offers search engines only records with their own description', async () => {
    const env = { PUBLIC_GATEWAY_URL: publicGatewayUrl };
    const sitemapXml = await (await get('/sitemap.xml', { env })).text();
    const robots = async (path: string) => {
      const response = await get(path, { headers: { Accept: 'text/html' }, env });
      expect(response.status).toBe(200);
      return /<meta name="robots" content="([^"]*)"/.exec(await response.text())?.[1];
    };

    // The hidden `summary` on Bare Supply is not a description a visitor sees,
    // but its described child still counts.
    const cases = [
      { path: '/public-contract-org/brand/acme-brand', offered: true },
      { path: '/public-contract-org/supplier/bare-supply/product/bare-supply-kit', offered: true },
      { path: '/public-contract-org/supplier/northwind-supply', offered: false },
      { path: '/public-contract-org/supplier/bare-supply', offered: false },
      // Another workspace's described record, served under this one's path.
      { path: '/other-public-org/brand/acme-brand', offered: false },
    ];
    for (const { path, offered } of cases) {
      expect(sitemapXml.includes(`<loc>http://localhost${path}</loc>`), path).toBe(offered);
      expect(await robots(path), path).toBe(
        offered ? 'index,follow,max-image-preview:large' : 'noindex,follow'
      );
    }
    // Text that is only whitespace is no description to either side.
    const sql = getTestDb();
    await sql`
      UPDATE entities SET metadata = ${sql.json({ description: ' \u00a0\u2028\f' })}
      WHERE slug = 'blank-product'
    `;
    expect(await (await get('/sitemap.xml', { env })).text()).not.toContain('blank-product');
    expect(await robots('/public-contract-org/product/blank-product')).toBe('noindex,follow');

    // The type's own page stays listed.
    expect(sitemapXml).toContain('<loc>http://localhost/public-contract-org/supplier</loc>');
  });

  it('sitemap omits public workspaces not named in LOBU_DISCOVERABLE_ORGS', async () => {
    process.env.LOBU_DISCOVERABLE_ORGS = 'some-other-workspace';
    try {
      const sitemap = await get('/sitemap.xml', { env: { PUBLIC_GATEWAY_URL: publicGatewayUrl } });
      const sitemapXml = await sitemap.text();
      expect(sitemap.status).toBe(200);
      expect(sitemapXml).not.toContain('public-contract-org');
    } finally {
      delete process.env.LOBU_DISCOVERABLE_ORGS;
    }
  });

  it('sitemap excludes $-prefixed system entity types and their entities', async () => {
    const sitemap = await get('/sitemap.xml', { env: { PUBLIC_GATEWAY_URL: publicGatewayUrl } });
    const sitemapXml = await sitemap.text();

    expect(sitemap.status).toBe(200);
    expect(sitemapXml).not.toContain(`/${MEMBER_ENTITY_TYPE_SLUG}`);
    expect(sitemapXml).not.toContain('roster-person');
    expect(sitemapXml).not.toContain(`/${LEGACY_CANVAS_ENTITY_TYPE_SLUG}`);
    expect(sitemapXml).not.toContain('automation-canvas');
    // Guard the whole class, not just today's built-ins.
    expect(sitemapXml).not.toMatch(/<loc>[^<]*\/\$/);
  });

  it('404s a deep entity route whose path contains a system type', async () => {
    // The two-segment type lookup does not cover deep paths — a $canvas child
    // hanging off a public parent must 404 on its own full route.
    // The resolver decodes segments, so an encoded `$` names the same type.
    for (const type of [LEGACY_CANVAS_ENTITY_TYPE_SLUG, '%24canvas']) {
      const response = await get(
        `/public-contract-org/brand/acme-brand/${type}/automation-canvas`,
        { headers: { Accept: 'text/html' }, env: { PUBLIC_GATEWAY_URL: publicGatewayUrl } }
      );
      const body = await response.text();
      expect(response.status, type).toBe(404);
      expect(body).toContain('noindex,nofollow');
      expect(body).not.toContain('Automation Canvas');
    }
  });

  it('omits system types and their entities from rendered HTML and bootstrap', async () => {
    const env = { PUBLIC_GATEWAY_URL: publicGatewayUrl };

    // Workspace page: the entity-type list is both rendered and serialized into
    // window.__LOBU_PUBLIC_BOOTSTRAP__.
    const workspaceBody = await (
      await get('/public-contract-org', { headers: { Accept: 'text/html' }, env })
    ).text();
    expect(workspaceBody).not.toContain(`/public-contract-org/${LEGACY_CANVAS_ENTITY_TYPE_SLUG}`);
    expect(workspaceBody).not.toContain(`"${LEGACY_CANVAS_ENTITY_TYPE_SLUG}"`);
    expect(workspaceBody).not.toContain(`"${MEMBER_ENTITY_TYPE_SLUG}"`);
    // Ordinary types still render — the filter must not be over-broad.
    expect(workspaceBody).toContain('"brand"');

    // Recent knowledge must not carry a system entity's name or payload.
    expect(workspaceBody).not.toContain('Automation Canvas');
    expect(workspaceBody).not.toContain('Canvas internal state');
    expect(workspaceBody).not.toContain('CANVAS INTERNAL PAYLOAD');
    // Identity-linked (entity_ids empty) must be filtered on the same footing.
    expect(workspaceBody).not.toContain('Roster Person Identity');
    expect(workspaceBody).not.toContain('Identity linked member note');
    expect(workspaceBody).not.toContain('IDENTITY LINKED PAYLOAD');
    // Soft-deleting the system entity must not un-hide its append-only events.
    expect(workspaceBody).not.toContain('Deleted canvas internal state');
    expect(workspaceBody).not.toContain('DELETED CANVAS PAYLOAD');
    // Ordinary recent content is still listed.
    expect(workspaceBody).toContain('Brand launch feedback');

    // Entity page: a $canvas child must not appear in the child list.
    const entityBody = await (
      await get('/public-contract-org/brand/acme-brand', { headers: { Accept: 'text/html' }, env })
    ).text();
    expect(entityBody).not.toContain('Automation Canvas');
    expect(entityBody).not.toContain(`"${LEGACY_CANVAS_ENTITY_TYPE_SLUG}"`);
    // The ordinary child is still listed.
    expect(entityBody).toContain('Acme Product');
  });

  it('404s $-prefixed system type and entity pages instead of rendering them', async () => {
    const env = { PUBLIC_GATEWAY_URL: publicGatewayUrl };

    // The type listing page previously rendered 200 and exposed member names.
    const typePage = await get(`/public-contract-org/${MEMBER_ENTITY_TYPE_SLUG}`, {
      headers: { Accept: 'text/html' },
      env,
    });
    const typeBody = await typePage.text();
    expect(typePage.status).toBe(404);
    expect(typeBody).toContain('noindex,nofollow');
    expect(typeBody).not.toContain('Roster Person');

    // Entity pages beneath a system type must 404 too, not just the listing.
    const entityPage = await get(
      `/public-contract-org/${MEMBER_ENTITY_TYPE_SLUG}/roster-person`,
      { headers: { Accept: 'text/html' }, env }
    );
    const entityBody = await entityPage.text();
    expect(entityPage.status).toBe(404);
    expect(entityBody).not.toContain('Roster Person');
  });

  it('renders a via-Lobu attribution footer on public pages and omits it on private/404 pages', async () => {
    const env = { PUBLIC_GATEWAY_URL: publicGatewayUrl };

    const workspaceRes = await get('/public-contract-org', {
      headers: { Accept: 'text/html' },
      env,
    });
    const workspaceBody = await workspaceRes.text();
    expect(workspaceRes.status).toBe(200);
    expect(workspaceBody).toContain('data-lobu-attribution="public-page"');
    expect(workspaceBody).toContain('https://lobu.ai/?utm_source=via_lobu&amp;utm_medium=public_page');
    expect(workspaceBody).toContain('https://lobu.ai/mcp/?utm_source=via_lobu&amp;utm_medium=public_page');

    const entityRes = await get('/public-contract-org/brand/acme-brand', {
      headers: { Accept: 'text/html' },
      env,
    });
    const entityBody = await entityRes.text();
    expect(entityRes.status).toBe(200);
    expect(entityBody).toContain('data-lobu-attribution="public-page"');

    const missingRes = await get('/public-contract-org/brand/missing-brand', {
      headers: { Accept: 'text/html' },
      env,
    });
    const missingBody = await missingRes.text();
    expect(missingRes.status).toBe(404);
    expect(missingBody).not.toContain('data-lobu-attribution="public-page"');

    const privateRes = await get('/private-contract-org', {
      headers: { Accept: 'text/html' },
      env,
    });
    const privateBody = await privateRes.text();
    expect(privateBody).not.toContain('data-lobu-attribution="public-page"');
  });
});
