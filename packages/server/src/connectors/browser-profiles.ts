import { deviceManifestHash } from '@lobu/connector-sdk/device-manifest-hash';
import manifest from './safari.json';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';

// The Safari Web Extension has a worker identity per profile on either Apple OS.
const safari = {
  platform: manifest.runtime.platforms[0],
  key: manifest.key,
  capability: manifest.required_capability,
  action: manifest.actions_schema.read_page.key,
  name: manifest.name,
  // Pin the reviewed wire contract. A worker cannot supply different schemas,
  // descriptions, runtime options or an extra action under this reserved key.
  hash: deviceManifestHash(manifest),
  inputError: safariInputError,
  validOutput(output: Record<string, unknown> | undefined) {
    return !!output && Object.keys(output).length === 3 &&
      typeof output.title === 'string' && output.title.length <= 256 &&
      typeof output.text === 'string' && output.text.length <= 16000 &&
      typeof output.truncated === 'boolean';
  },
};

function safariInputError(input: Record<string, unknown>): string | null {
  const raw = input.url;
  const url = typeof raw === 'string' && raw.startsWith('https://') && !/[\x00-\x20\\]/.test(raw) && raw.length <= 2048 ? URL.parse(raw) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      !url.hostname.includes('.') || /(?:^|\.)(?:local|localhost|internal|home\.arpa)\.?$/i.test(url.hostname) ||
      !isPublicRoutableHost(url.hostname) || Object.keys(input).length !== 1) {
    return 'Provide one public HTTPS URL without credentials (maximum 2048 characters).';
  }
  return null;
}

// These device manifests represent one private browser profile per worker.
// Keep the platform and its reserved connector key bound in both directions.
const profiles = [safari];

export function browserProfileForPlatform(platform: string | null) {
  return profiles.find(profile => profile.platform === platform);
}

export function browserProfileForKey(key: string) {
  return profiles.find(profile => profile.key === key);
}
