import { EgressDispatcher, parseExemptHosts } from '@lobu/connector-worker/egress';
import { isCloudMode } from '../utils/cloud-mode';

/**
 * The operator's private-host exemptions for MCP upstream URLs:
 * `LOBU_HTTP_EGRESS_ALLOW_HOSTS`, the exact-host list a self-hosted install
 * already uses for connector `fetch`. Deployment env only, never tenant or
 * connection config, and inert under cloud mode. Parsed by the connector
 * lane's parser, so a wildcard, CIDR, port or bracketed entry throws instead
 * of widening anything.
 */
export function operatorMcpExemptHosts(): string[] {
  if (isCloudMode()) return [];
  return parseExemptHosts(process.env.LOBU_HTTP_EGRESS_ALLOW_HOSTS, 'LOBU_HTTP_EGRESS_ALLOW_HOSTS');
}

let cachedKey: string | null = null;
let cachedDispatcher: EgressDispatcher | undefined;

/**
 * The transport every MCP upstream request dials through when the operator
 * named exempt hosts, or `undefined` for the default block-private one. Only
 * the named hosts are lowered to the allow-private floor, per connection, so
 * a redirect to any other private host and every metadata address stay
 * refused. Rebuilt only when the list changes; the env is per process.
 */
export function operatorMcpEgressDispatcher(): EgressDispatcher | undefined {
  const exemptHosts = operatorMcpExemptHosts();
  const key = exemptHosts.join(',');
  if (key !== cachedKey) {
    cachedKey = key;
    cachedDispatcher = exemptHosts.length > 0 ? new EgressDispatcher({ exemptHosts }) : undefined;
  }
  return cachedDispatcher;
}
