/**
 * A company's identity provider, standing in for Okta or Entra: OIDC discovery,
 * token and key endpoints, signed SAML responses, and the DNS zone of the
 * company's domain. Lives at a public-looking https address, because company
 * sign-in refuses any other, and answers through stubbed `fetch` and DNS.
 */

import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import dnsPromises from 'node:dns/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { exportJWK, SignJWT } from 'jose';
import { SignedXml } from 'xml-crypto';
import { testRequest } from './test-helpers';

export const IDP_ORIGIN = 'https://idp.example.com';
export const OIDC_CLIENT_SECRET = 'oidc-client-secret-for-tests';
const OIDC_CLIENT_ID = 'lobu-at-acme';
const SAML_ENTITY_ID = `${IDP_ORIGIN}/saml`;
const APP = 'http://localhost';

export interface Identity {
  subject: string;
  email: string;
  name?: string;
}

export interface SignInResult {
  /** Where the browser ended up, or null when it was not redirected. */
  location: string | null;
  error: string | null;
  cookie: string;
  status: number;
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function selfSignedCertificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'idp-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=idp.example.com',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const saml = selfSignedCertificate();
/** Signs like the company's provider would, but with a key it never published. */
const impostor = selfSignedCertificate();

export function cookiesFrom(headers: Headers): string {
  return headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).filter((cookie) => !cookie.endsWith('=')).join('; ');
}

function result(response: { status: number; headers: Headers }): SignInResult {
  const location = response.headers.get('location');
  return {
    location,
    error: location ? new URL(location, APP).searchParams.get('error') : null,
    cookie: cookiesFrom(response.headers),
    status: response.status,
  };
}

export class IdentityProvider {
  private readonly codes = new Map<string, { identity: Identity; nonce: string | null; challenge: string | null }>();
  private readonly txt = new Map<string, string[]>();
  private readonly original = { fetch: globalThis.fetch, resolveTxt: dnsPromises.resolveTxt, lookup: dnsPromises.lookup };
  /** Endpoints the discovery document names, for a provider that lies. */
  discovery: Record<string, unknown> = {};

  install(): void {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.origin === IDP_ORIGIN ? this.answer(url, init) : this.original.fetch(input, init);
    }) as typeof fetch;
    dnsPromises.resolveTxt = async (name) => {
      const records = this.txt.get(name);
      if (records) return records.map((record) => [record]);
      throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    };
    dnsPromises.lookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dnsPromises.lookup;
    syncBuiltinESMExports();
  }

  uninstall(): void {
    globalThis.fetch = this.original.fetch;
    dnsPromises.resolveTxt = this.original.resolveTxt;
    dnsPromises.lookup = this.original.lookup;
    syncBuiltinESMExports();
  }

  publishTxt(name: string, value: string): void {
    this.txt.set(name, [value]);
  }

  readonly oidcSettings = {
    issuer: IDP_ORIGIN,
    oidcConfig: { clientId: OIDC_CLIENT_ID, clientSecret: OIDC_CLIENT_SECRET },
  };

  readonly samlSettings = {
    samlConfig: { entryPoint: `${IDP_ORIGIN}/saml/login`, cert: saml.cert, idpMetadata: { entityID: SAML_ENTITY_ID } },
  };

  private async answer(url: URL, init?: RequestInit): Promise<Response> {
    if (url.pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer: IDP_ORIGIN,
        authorization_endpoint: `${IDP_ORIGIN}/authorize`,
        token_endpoint: `${IDP_ORIGIN}/token`,
        jwks_uri: `${IDP_ORIGIN}/keys`,
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
        ...this.discovery,
      });
    }
    if (url.pathname === '/keys') {
      return Response.json({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(String(init?.body));
      const code = form.get('code') ?? '';
      const grant = this.codes.get(code);
      this.codes.delete(code);
      const credentials = Buffer.from(`${OIDC_CLIENT_ID}:${OIDC_CLIENT_SECRET}`).toString('base64');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!grant || new Headers(init?.headers).get('authorization') !== `Basic ${credentials}` || grant.challenge !== challenge) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      const idToken = await new SignJWT({
        email: grant.identity.email,
        name: grant.identity.name ?? 'Company Person',
        ...(grant.nonce && { nonce: grant.nonce }),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(IDP_ORIGIN).setAudience(OIDC_CLIENT_ID).setSubject(grant.identity.subject)
        .setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return Response.json({ access_token: randomUUID(), token_type: 'Bearer', id_token: idToken });
    }
    return new Response(null, { status: 404 });
  }

  /** The person signs in at the provider, whose answer the browser carries back. */
  async signIn(
    identity: Identity,
    target: { organizationSlug: string } | { email: string },
    options: { cookie?: string; tamper?: (xml: string) => string; signedBy?: 'impostor'; meanwhile?: () => Promise<unknown> } = {},
  ): Promise<SignInResult> {
    const start = await testRequest('POST', '/api/auth/sign-in/sso', {
      body: { ...target, callbackURL: '/welcome', errorCallbackURL: '/auth/login' },
      headers: { Origin: APP },
      cookie: options.cookie,
    });
    if (start.status !== 200) throw new Error(`/sign-in/sso answered ${start.status}: ${await start.text()}`);
    const { url } = (await start.json()) as { url: string };
    await options.meanwhile?.();
    const request = new URL(url);
    if (request.pathname === '/saml/login') return this.answerSaml(request, identity, options);

    const code = randomUUID();
    this.codes.set(code, {
      identity,
      nonce: request.searchParams.get('nonce'),
      challenge: request.searchParams.get('code_challenge'),
    });
    const back = new URL(request.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', request.searchParams.get('state')!);
    return result(await testRequest('GET', back.pathname + back.search, {
      cookie: [options.cookie, cookiesFrom(start.headers)].filter(Boolean).join('; '),
    }));
  }

  /** The last SAML answer, as a browser history or a proxy log would keep it. */
  lastSamlPost: { path: string; form: Record<string, string> } | null = null;

  private async answerSaml(
    request: URL,
    identity: Identity,
    options: { tamper?: (xml: string) => string; signedBy?: 'impostor' },
  ): Promise<SignInResult> {
    const xml = inflateRawSync(Buffer.from(request.searchParams.get('SAMLRequest')!, 'base64')).toString();
    const attribute = (name: string) => xml.split(`${name}="`)[1]!.split('"')[0]!;
    const acs = attribute('AssertionConsumerServiceURL');
    const audience = xml.split('Issuer')[1]!.split('>')[1]!.split('<')[0]!;
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const assertionId = `_${randomUUID()}`;
    const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${at(0)}" Destination="${acs}" InResponseTo="${attribute('ID')}"><saml:Issuer>${SAML_ENTITY_ID}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${at(0)}"><saml:Issuer>${SAML_ENTITY_ID}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${identity.subject}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${at(300_000)}" Recipient="${acs}" InResponseTo="${attribute('ID')}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}" SessionIndex="${assertionId}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${identity.email}</saml:AttributeValue></saml:Attribute><saml:Attribute Name="displayName"><saml:AttributeValue>${identity.name ?? 'Company Person'}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion></samlp:Response>`;
    const signer = options.signedBy === 'impostor' ? impostor : saml;
    const signature = new SignedXml({
      privateKey: signer.key,
      publicCert: signer.cert,
      signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
      canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
    });
    signature.addReference({
      xpath: `//*[@ID='${assertionId}']`,
      transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
      digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    });
    signature.computeSignature(response, {
      location: { reference: `//*[@ID='${assertionId}']/*[local-name()='Issuer']`, action: 'after' },
    });
    const signed = options.tamper?.(signature.getSignedXml()) ?? signature.getSignedXml();
    this.lastSamlPost = {
      path: new URL(acs).pathname,
      form: {
        SAMLResponse: Buffer.from(signed).toString('base64'),
        RelayState: request.searchParams.get('RelayState')!,
      },
    };
    return this.postSaml(this.lastSamlPost);
  }

  /** A form post from another site: the browser sends its origin and no Lax cookies. */
  async postSaml({ path, form }: { path: string; form: Record<string, string> }): Promise<SignInResult> {
    return result(await testRequest('POST', path, {
      rawBody: new URLSearchParams(form).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN },
    }));
  }
}
