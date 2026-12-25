import {
  type GithubRepoInput,
  githubAclSource,
  githubReposToResources,
} from '@lobu/connectors/github-identity';
import { buildAccessGraph } from '../../authz/access-graph';
import { getTestDb } from './test-db';
import { addUserToOrganization, createTestOrganization, createTestUser } from './test-fixtures';

/** The same normalizer and engine composition the GitHub ACL sync uses. */
export function buildGithubRepoGraph(params: {
  organizationId: string;
  connectionId: string;
  repos: GithubRepoInput[];
}) {
  return buildAccessGraph({
    organizationId: params.organizationId,
    connectionId: params.connectionId,
    connectorKey: githubAclSource.key,
    resourceNamespace: githubAclSource.resourceNamespace,
    memberIdentities: githubAclSource.memberIdentities,
    resources: githubReposToResources(params.repos),
  });
}

export async function ensureEntityType(orgId: string, slug: string, name: string): Promise<void> {
  await getTestDb()`
    INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
    VALUES (${orgId}, ${slug}, ${name}, current_timestamp, current_timestamp)
    ON CONFLICT (organization_id, slug) WHERE organization_id IS NOT NULL AND deleted_at IS NULL
    DO NOTHING
  `;
}

/** An org with its owner and the `person` type the engine creates members as. */
export async function seedOrgWithPersonType(name: string) {
  const org = await createTestOrganization({ name });
  const user = await createTestUser();
  await addUserToOrganization(user.id, org.id, 'owner');
  await ensureEntityType(org.id, 'person', 'Person');
  return { org, user };
}
