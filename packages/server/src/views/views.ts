/**
 * Lobu views, server side (phase 1).
 *
 * A view is an ordinary React module stored in the `views` table with its
 * current source, retained source files, compiled browser bundle, content
 * hash and the attach/params/actions metadata read from its `defineView`.
 * The server compiles with esbuild and NEVER executes view code: each view is
 * served as one HTML shell with the shell runtime (React, `@lobu/views`) and
 * then the view's bundle inlined, read back over the MCP resource or the shell
 * route and mounted `srcdoc` into the sandboxed frame the MCP apps already
 * use. Newly compiled bundles read the shell runtime
 * (`@lobu/core/contracts/tools/view-runtime`); a bundle the server built
 * under an older compiler is rebuilt from its retained source in the background
 * after a read (`getViewForDisplay`). A supplied bundle from before the contract keeps its own
 * runtime until it is saved again.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { ViewActionDecl, ViewAttachment, ViewParamDecl } from '@lobu/core/contracts/tools/manage-views';
import { COLLECTION_QUERY_KEY } from '@lobu/core/contracts/tools/collection-selection';
import {
  COLLECTION_PRESET_QUERY_KEY,
  COLLECTION_TABLE_QUERY_KEY,
} from '@lobu/core/contracts/tools/collection-presentation';
import type { SourceFiles, SourceDependencies } from '@lobu/core/contracts/tools/source-files';
import {
  readViewDefinition,
  type ViewDefinitionRecord,
} from '@lobu/core/contracts/tools/view-definition';
import { contentHash } from '@lobu/core/contracts/tools/view-content-hash';
import {
  VIEW_BUILD_OPTIONS,
  VIEW_PAGE_META_KEY,
  VIEW_WORKSPACE_META_KEY,
  VIEW_RUNTIME_GLOBAL,
  VIEW_RUNTIME_MODULES,
  VIEW_RUNTIME_PACKAGES,
  viewMountEntry,
  viewRuntimeEntry,
  viewRuntimePlugin,
} from '@lobu/core/contracts/tools/view-runtime';
import { build, type Loader, type Plugin, transform, version as esbuildVersion } from 'esbuild';
import * as ViewAPI from '@lobu/views';
import * as ViewComponents from '@lobu/views/components';
import { VALIDATION_MAX_BYTES, VALIDATION_TIMEOUT_MS, validationIdentity, type ValidationRequest, type ValidationScenario } from './validation-contract';
import { getDb } from '../db/client';
import { ToolUserError } from '../utils/errors';
import { isUniqueViolation } from '../utils/pg-errors';
import logger from '../utils/logger';
import { readMcpAppAsset } from '../utils/mcp-app-bundle';

export type { ViewAttachment };

const require = createRequire(import.meta.url);

/** View keys match the migration CHECK: lowercase, dashes, 1-64 chars. */
export const VIEW_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** View action names are identifiers and may use camelCase. */
export const VIEW_ACTION_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Stable generic loader every `open_view` binds (one tool, one resource). */
export const LOBU_VIEWS_RESOURCE_URI = 'ui://lobu/views';
const VIEW_RESOURCE_PREFIX = 'ui://lobu/views/';
/** Inlined bundle cap; the interaction bundle gate is 395 KB, views get more room. */
export const VIEW_COMPILED_MAX_BYTES = 2 * 1024 * 1024;
/** Source cap so one save cannot feed esbuild an unbounded input. */
export const VIEW_SOURCE_MAX_CHARS = 1_000_000;
/**
 * A view owns its page's whole query string (it is selected by path, see
 * `view-path`), except shared `$collection` selection, the `$preset` /
 * `$table` collection presentation state, and the web shell's `peek` /
 * `peek_*` pane state. A view cannot declare those.
 */
export function isShellOwnedParam(name: string): boolean {
  return (
    name === COLLECTION_QUERY_KEY ||
    name === COLLECTION_PRESET_QUERY_KEY ||
    name === COLLECTION_TABLE_QUERY_KEY ||
    name === 'peek' ||
    name.startsWith('peek_')
  );
}

export function isValidViewKey(key: string): boolean {
  return VIEW_KEY_RE.test(key);
}

export function viewResourceUri(key: string, organization?: string): string {
  return `${VIEW_RESOURCE_PREFIX}${key}${organization ? `?organization=${encodeURIComponent(organization)}` : ''}`;
}

/**
 * `ui://lobu/views/<key>[?organization=<slug|id>]`: the key, plus the
 * explicit workspace an account (bare OAuth) frame names. Any other query or
 * a fragment is not a view resource.
 */
function parseViewResourceUri(uri: string): { key: string; organization?: string } | null {
  if (!uri.startsWith(VIEW_RESOURCE_PREFIX)) return null;
  const rest = uri.slice(VIEW_RESOURCE_PREFIX.length);
  if (rest.includes('#')) return null;
  const [key, query, extra] = rest.split('?');
  if (extra !== undefined || !VIEW_KEY_RE.test(key)) return null;
  if (query === undefined) return { key };
  const params = new URLSearchParams(query);
  const organization = params.get('organization')?.trim();
  if (params.size !== 1 || !organization) return null;
  return { key, organization };
}

/** The per-view key for a `ui://lobu/views/<key>` uri, else null. */
export function viewKeyFromResourceUri(uri: string): string | null {
  return parseViewResourceUri(uri)?.key ?? null;
}

/** The explicit workspace of a per-view uri, when the frame named one. */
export function viewOrganizationFromResourceUri(uri: string): string | undefined {
  return parseViewResourceUri(uri)?.organization;
}

/** Shared content identity (server and CLI derive the key from one function). */
export { contentHash, type ViewContentMetadata } from '@lobu/core/contracts/tools/view-content-hash';

export interface StoredView {
  key: string;
  name: string;
  description: string;
  source_code: string;
  compiled_code: string;
  content_hash: string;
  source_files: SourceFiles | null;
  dependencies: SourceDependencies | null;
  source_complete: boolean;
  /** The server compiler fingerprint that built `compiled_code`; null for caller-supplied or legacy bundles. */
  compile_config_hash: string | null;
  attach: ViewAttachment[];
  params: Record<string, ViewParamDecl>;
  actions: Record<string, ViewActionDecl>;
  /** Bare https origins the view may load images from. */
  resources: string[];
  last_writer: string;
  updated_at: string;
}

type ProjectedView = Omit<
  StoredView,
  'compiled_code' | 'source_code' | 'source_files' | 'dependencies' | 'source_complete' | 'compile_config_hash'
> & { compiled_bytes: number; source_bytes: number };

export interface SetViewInput {
  key: string;
  name: string;
  description: string;
  source_code: string;
  compiled_code: string;
  content_hash: string;
  source_files?: SourceFiles | null;
  dependencies?: SourceDependencies | null;
  source_complete?: boolean;
  /** Set only when the server compiled `compiled_code`; omitted means never rebuilt. */
  compile_config_hash?: string | null;
  attach: ViewAttachment[];
  params: StoredView['params'];
  actions: StoredView['actions'];
  resources: string[];
  last_writer: string;
}

interface ViewRow {
  key: string;
  name: string;
  description: string;
  source_code: string;
  compiled_code: string;
  content_hash: string;
  source_files: SourceFiles | null;
  dependencies: SourceDependencies | null;
  source_complete: boolean | null;
  compile_config_hash: string | null;
  attach: unknown;
  params: unknown;
  actions: unknown;
  resources: unknown;
  last_writer: string;
  updated_at: Date;
}

function mapViewRow(row: ViewRow): StoredView {
  return {
    key: String(row.key),
    name: String(row.name),
    description: String(row.description ?? ''),
    source_code: String(row.source_code),
    compiled_code: String(row.compiled_code ?? ''),
    content_hash: String(row.content_hash),
    source_files: row.source_files ?? null,
    dependencies: row.dependencies ?? null,
    source_complete: row.source_complete === true,
    compile_config_hash: row.compile_config_hash ?? null,
    attach: (row.attach ?? []) as ViewAttachment[],
    params: (row.params ?? {}) as StoredView['params'],
    actions: (row.actions ?? {}) as StoredView['actions'],
    resources: (row.resources ?? []) as string[],
    last_writer: String(row.last_writer),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

export async function getView(
  organizationId: string,
  key: string
): Promise<StoredView | null> {
  const sql = getDb();
  const rows = await sql<ViewRow>`
    SELECT key, name, description, source_code, compiled_code, content_hash,
      source_files, dependencies, source_complete, compile_config_hash,
      attach, params, actions, resources, last_writer, updated_at
    FROM views
    WHERE organization_id = ${organizationId} AND key = ${key}
    LIMIT 1
  `;
  return rows.length > 0 ? mapViewRow(rows[0]) : null;
}

/**
 * The workspace's views as {@link projectView} shows them. Bodies stay in the
 * database: a view holds megabytes and the list returns only their sizes. The
 * one bundle that is read belongs to an older server compiler, because its
 * digest decides whether the view is a stale build.
 */
export async function listViews(organizationId: string): Promise<ProjectedView[]> {
  const sql = getDb();
  const rows = await sql<ViewRow & { source_bytes: number; compiled_bytes: number }>`
    SELECT key, name, description, '' AS source_code,
      CASE WHEN source_files IS NOT NULL
        AND NOT starts_with(compile_config_hash, ${`${viewCompileFingerprint()}:`})
        THEN compiled_code END AS compiled_code,
      CASE WHEN source_files IS NOT NULL THEN '{}'::jsonb END AS source_files,
      octet_length(source_code) AS source_bytes, octet_length(compiled_code) AS compiled_bytes,
      content_hash, compile_config_hash,
      attach, params, actions, resources, last_writer, updated_at
    FROM views
    WHERE organization_id = ${organizationId}
    ORDER BY key ASC
  `;
  return rows.map((row) => ({
    ...projectView(mapViewRow(row)),
    source_bytes: Number(row.source_bytes),
    compiled_bytes: Number(row.compiled_bytes),
  }));
}

/**
 * Upsert by (organization_id, key). Same source hash AND same compiled bytes
 * means the row is already current and nothing is written (updated_at proves
 * it in tests). Returns whether a write happened.
 */
export async function setView(
  organizationId: string,
  input: SetViewInput,
  expected?: Pick<StoredView, 'content_hash' | 'compile_config_hash'> | null
): Promise<{ view: StoredView; written: boolean }> {
  return getDb().begin(async sql => {
  // Lock only after validation: no database connection is held by authored JS.
  const current = await sql<ViewRow>`SELECT * FROM views
    WHERE organization_id = ${organizationId} AND key = ${input.key} FOR UPDATE`;
  const existing = current[0] ? mapViewRow(current[0]) : null;
  if (expected !== undefined && (existing?.content_hash !== expected?.content_hash ||
      existing?.compile_config_hash !== expected?.compile_config_hash)) {
    throw new ToolUserError('View changed while the candidate was being validated; retry against the current version', 409);
  }
  if (
    existing &&
    existing.content_hash === input.content_hash &&
    existing.compiled_code === input.compiled_code &&
    existing.compile_config_hash === (input.compile_config_hash ?? null)
  ) {
    return { view: existing, written: false };
  }
  const rows = await sql<ViewRow>`
    INSERT INTO views (
      organization_id, key, name, description, source_code, compiled_code,
      content_hash, source_files, dependencies, source_complete, compile_config_hash,
      attach, params, actions, resources, last_writer, updated_at
    ) VALUES (
      ${organizationId}, ${input.key}, ${input.name}, ${input.description},
      ${input.source_code}, ${input.compiled_code}, ${input.content_hash},
      ${input.source_files ? sql.json(input.source_files) : null},
      ${input.dependencies ? sql.json(input.dependencies) : null}, ${input.source_complete ?? false},
      ${input.compile_config_hash ?? null},
      ${sql.json(input.attach)}, ${sql.json(input.params)},
      ${sql.json(input.actions)}, ${sql.json(input.resources)}, ${input.last_writer}, NOW()
    )
    ON CONFLICT (organization_id, key) DO UPDATE SET
      name = EXCLUDED.name,
      description = EXCLUDED.description,
      source_code = EXCLUDED.source_code,
      compiled_code = EXCLUDED.compiled_code,
      content_hash = EXCLUDED.content_hash,
      source_files = EXCLUDED.source_files,
      dependencies = EXCLUDED.dependencies,
      source_complete = EXCLUDED.source_complete,
      compile_config_hash = EXCLUDED.compile_config_hash,
      attach = EXCLUDED.attach,
      params = EXCLUDED.params,
      actions = EXCLUDED.actions,
      resources = EXCLUDED.resources,
      last_writer = EXCLUDED.last_writer,
      updated_at = NOW()
    WHERE ${expected !== null}
    RETURNING key, name, description, source_code, compiled_code, content_hash,
      source_files, dependencies, source_complete, compile_config_hash,
      attach, params, actions, resources, last_writer, updated_at
  `.catch((err: unknown) => {
    // A workspace view is served at /<org>/<key>; the database refuses one
    // whose key is a live entity type's slug.
    if (isUniqueViolation(err, 'workspace_path_unique')) {
      throw new ToolUserError(
        `[workspace_path_taken] Entity type '${input.key}' already uses this path; give the workspace view another key`,
        409
      );
    }
    throw err;
  });
  if (!rows[0]) throw new ToolUserError('View changed while the candidate was being validated; retry against the current version', 409);
  return { view: mapViewRow(rows[0]), written: true };
  });
}

export async function removeView(
  organizationId: string,
  key: string
): Promise<boolean> {
  const sql = getDb();
  const rows = await sql<{ id: number }>`
    DELETE FROM views
    WHERE organization_id = ${organizationId} AND key = ${key}
    RETURNING id
  `;
  return rows.length > 0;
}

/**
 * Public projection: metadata only, never source or bundle. A stale build's
 * hash invalidates the client cache before the shell is fetched; after a
 * rebuild, the stored content hash identifies the resulting bytes.
 */
export function projectView(view: StoredView): ProjectedView {
  const {
    compiled_code,
    source_code,
    source_files: _files,
    dependencies: _deps,
    source_complete: _complete,
    compile_config_hash: _compiler,
    ...rest
  } = view;
  return {
    ...rest,
    content_hash: servedContentHash(view),
    compiled_bytes: Buffer.byteLength(compiled_code, 'utf8'),
    source_bytes: Buffer.byteLength(source_code, 'utf8'),
  };
}

/**
 * Where the shell runtime's modules live: the server's own installation. Only
 * the runtime script resolves anything off disk; a view bundle resolves the
 * runtime modules to the shell global and everything else from its own
 * retained source files.
 */
function runtimeFunds(): Record<string, string> {
  const funds: Record<string, string> = {};
  for (const specifier of VIEW_RUNTIME_MODULES) {
    try {
      funds[specifier] = require.resolve(specifier);
    } catch {
      // left absent — esbuild reports the unresolvable import instead
    }
  }
  return funds;
}

/**
 * The package directory a resolved fund file lives in: the gate lets imports
 * FROM these trees through to default resolution. For installed packages this
 * is the whole node_modules tree (transitive deps like the scheduler react-dom
 * pulls in bare live there too); for workspace realpaths outside any
 * node_modules (a symlinked package's dist) it is the nearest ancestor
 * holding a package.json, so exactly that package passes.
 */
function fundPackageDir(file: string): string | null {
  const idx = file.lastIndexOf('/node_modules/');
  if (idx >= 0) return file.slice(0, idx + '/node_modules'.length);
  let dir = file.slice(0, file.lastIndexOf('/'));
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dir.slice(0, dir.lastIndexOf('/'));
    if (!parent || parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** Resolve the runtime modules inside the server's installation for the
 *  runtime script, which is compiled from stdin with no file context. */
function runtimeResolvePlugin(): Plugin {
  const funds = runtimeFunds();
  const fundDirs = new Set<string>();
  for (const file of Object.values(funds)) {
    const dir = fundPackageDir(file);
    if (dir) fundDirs.add(dir);
  }
  return {
    name: 'lobu-view-runtime-resolve',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        // Normalize first: esbuild hands over unresolved paths (react-dom
        // reaches scheduler as `../node_modules/scheduler/index.js`), and an
        // un-normalized prefix check would miss them.
        const importer = args.importer ? posix.normalize(args.importer) : null;
        if (
          importer &&
          [...fundDirs].some((root) => importer === root || importer.startsWith(`${root}/`))
        ) {
          return undefined;
        }
        const resolved = funds[args.path];
        return resolved ? { path: resolved } : null;
      });
    },
  };
}

/**
 * Explicit stdin resolution base, away from the process working directory.
 * The source-files plugin resolves authored imports exclusively in memory;
 * only the shell runtime's installed modules use filesystem resolution.
 */
function inertResolveDir(): string {
  const dir = join(tmpdir(), 'lobu-views-inert-resolve');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Distinct attached scopes one save may validate. Each scope is its own bounded
 * runner request on a single-flight runner, so the aggregate must stay finite. */
const VALIDATION_MAX_SCOPES = 8;

let runtimeScript: Promise<string> | null = null;
let nativeAssetVersions: { js: string; css: string } | null = null;

/** Validate the exact executable shell and installed native artifacts before a
 * durable replacement. Runner outages and malformed/mismatched receipts fail closed. */
export async function validateViewCandidate(view: StoredView, runnerUrl: string | undefined): Promise<void> {
  if (!runnerUrl) throw new ToolUserError('View validation runner is unavailable; the saved view was preserved', 503, 'UPSTREAM_UNAVAILABLE');
  const runtime = await viewRuntimeScript();
  const assets: ValidationRequest['artifact']['assets'] = {};
  for (const [file, contentType] of [['app.js', 'application/javascript'], ['app.css', 'text/css']]) {
    const asset = await readMcpAppAsset('view-native', `assets/${file}`);
    if (asset) assets[`https://view-validation.invalid/mcp-apps/view-native/assets/${file}?v=${asset.version}`] = {
      body: Buffer.from(asset.bytes).toString('utf8'), contentType,
    };
  }
  const scopes = view.attach.map(attachment => {
    const scope: Record<string, string | number> = {};
    if ('collection' in attachment) scope.type = attachment.collection;
    if ('record' in attachment) { scope.type = attachment.record; scope.entity = attachment.id ?? 1; }
    if ('event' in attachment) { scope.event = 1; if (attachment.type) scope.type = attachment.type; }
    return scope;
  });
  if (scopes.length === 0) scopes.push({});
  const uniqueScopes = [...new Map(scopes.map(scope => [JSON.stringify(scope), scope])).values()];
  if (uniqueScopes.length > VALIDATION_MAX_SCOPES) throw new ToolUserError(`Browser validation supports at most ${VALIDATION_MAX_SCOPES} distinct attached scopes per view; split the view into smaller modules`, 422, 'VALIDATION');
  const params = Object.fromEntries(Object.entries(view.params).flatMap(([key, decl]) =>
    decl.default === undefined ? [] : [[key, decl.default]]));
  const artifact = { html: renderViewShell(view, 'https://view-validation.invalid/validation-workspace/', runtime), runtime, assets };
  // Every attached scope must pass before storage, including existing views
  // with many scopes. Give each scope its own bounded runner deadline.
  for (const scope of uniqueScopes) {
    const scenarios: ValidationScenario[] = ['light', 'dark'].flatMap(theme =>
      ['inline', 'fullscreen'].flatMap(displayMode => ['empty', 'error', 'loading'].map(queryState =>
        ({ theme, displayMode, queryState, scope, params }) as ValidationScenario)));
    await validateViewScenarios(artifact, scenarios, view.resources, runnerUrl);
  }
}

async function validateViewScenarios(artifact: ValidationRequest['artifact'], scenarios: ValidationScenario[], resources: string[], runnerUrl: string): Promise<void> {
  const body = JSON.stringify({ artifact, scenarios, resources } satisfies ValidationRequest);
  if (Buffer.byteLength(body) > VALIDATION_MAX_BYTES) throw new ToolUserError('View validation artifact exceeds the runner size limit', 422, 'VALIDATION');
  let receipt: unknown;
  try {
    const response = await fetch(new URL('/validate', runnerUrl), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS), redirect: 'error',
    });
    if (!response.ok) throw new Error('Runner unavailable');
    // A runner response is bounded independently of the authored bundle.
    if (!response.body) throw new Error('Missing runner response');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16_384) throw new Error('Invalid runner response');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ToolUserError('View validation runner is unavailable; the saved view was preserved', 503, 'UPSTREAM_UNAVAILABLE');
  }
  const result = receipt as Partial<import('./validation-contract').ValidationResult> | null;
  const expected = validationIdentity(artifact);
  if (!result || typeof result.passed !== 'boolean' || result.artifactHash !== expected.artifactHash ||
      result.runtimeHash !== expected.runtimeHash || !Array.isArray(result.diagnostics) ||
      result.diagnostics.some(d => typeof d !== 'string')) {
    throw new ToolUserError('View validation runner returned an invalid receipt; the saved view was preserved', 503, 'UPSTREAM_UNAVAILABLE');
  }
  if (!result.passed) throw new ToolUserError(`View failed browser validation: ${result.diagnostics.slice(0, 6).join('; ')}. The saved view was preserved`, 422, 'VALIDATION');
}

/**
 * The shell runtime script: React, React DOM, `@lobu/views` and its component
 * kit from this server's installation, assigned to the runtime global. Built
 * once per process and inlined ahead of every view bundle. Bundles compiled
 * against the shell global use this deploy's runtime.
 */
export async function viewRuntimeScript(): Promise<string> {
  runtimeScript ??= build({
    ...VIEW_BUILD_OPTIONS,
    stdin: { contents: viewRuntimeEntry(), loader: 'js', resolveDir: inertResolveDir() },
    plugins: [runtimeResolvePlugin()],
  }).then((result) => {
    const code = result.outputFiles?.[0]?.text ?? '';
    if (!code) throw new Error('View runtime compiled to an empty bundle');
    return code;
  }).catch((error) => {
    runtimeScript = null;
    throw error;
  });
  const code = await runtimeScript;
  // A development build can arrive after startup. Retry a missing artifact;
  // readMcpAppAsset memoizes only successfully located immutable bytes.
  if (!nativeAssetVersions) {
    const [native, stylesheet] = await Promise.all([
      readMcpAppAsset('view-native', 'assets/app.js'),
      readMcpAppAsset('view-native', 'assets/app.css'),
    ]);
    if (native && stylesheet) nativeAssetVersions = { js: native.version, css: stylesheet.version };
  }
  return code;
}

const VIEW_SOURCE_NAMESPACE = 'lobu-view-source';
const VIEW_SOURCE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.json'];
const VIEW_SOURCE_LOADERS: Record<string, Loader> = {
  tsx: 'tsx', ts: 'ts', mts: 'ts', cts: 'ts', jsx: 'jsx', js: 'js', mjs: 'js', cjs: 'js', json: 'json',
};

/**
 * Serves a view's retained source files to the bundler. Relative imports
 * resolve inside the file map only; the runtime modules come from the shell
 * (`viewRuntimePlugin`, ahead of this one); every other import fails, because
 * the server never reads author code or packages off disk. A view with other
 * npm dependencies ships the bundle `lobu apply` built in its checkout.
 */
function viewSourceFilesPlugin(sourceFiles: SourceFiles): Plugin {
  const files = sourceFiles.files;
  return {
    name: 'lobu-view-source',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        // The mount entry's own import of the view module.
        if (args.namespace !== VIEW_SOURCE_NAMESPACE && args.path === VIEW_SOURCE_NAMESPACE) {
          return { path: sourceFiles.entrypoint, namespace: VIEW_SOURCE_NAMESPACE };
        }
        if (
          args.namespace !== VIEW_SOURCE_NAMESPACE ||
          (!args.path.startsWith('./') && !args.path.startsWith('../'))
        ) {
          return {
            errors: [
              {
                text: `Unknown view import "${args.path}": the server builds a view from its own source files and the shell runtime (${VIEW_RUNTIME_MODULES.join(', ')}); other dependencies ship through lobu apply`,
              },
            ],
          };
        }
        const base = posix.normalize(posix.join(posix.dirname(args.importer), args.path));
        const extension = posix.extname(base);
        // Match esbuild's TypeScript substitution for explicit JS imports.
        const substitutions = extension === '.js' || extension === '.jsx'
          ? ['.ts', '.tsx'] : extension === '.mjs' ? ['.mts'] : extension === '.cjs' ? ['.cts'] : [];
        const candidates = [
          base,
          ...VIEW_SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`),
          ...substitutions.map((ext) => `${base.slice(0, -extension.length)}${ext}`),
          ...VIEW_SOURCE_EXTENSIONS.map((ext) => `${base}/index${ext}`),
        ];
        const found = candidates.find((path) =>
          Object.hasOwn(files, path)
        );
        if (!found) {
          return { errors: [{ text: `View import "${args.path}" is not among the view's source files` }] };
        }
        return { path: found, namespace: VIEW_SOURCE_NAMESPACE };
      });
      b.onLoad({ filter: /.*/, namespace: VIEW_SOURCE_NAMESPACE }, (args) => {
        const loader = VIEW_SOURCE_LOADERS[posix.extname(args.path).slice(1)];
        if (!loader) {
          return { errors: [{ text: `View source file "${args.path}" has an unsupported extension` }] };
        }
        return { contents: files[args.path], loader };
      });
    },
  };
}

/** Whether the server can build a view from its retained source alone: every
 *  dependency it records is a shell runtime package. */
export function isServerBuildable(dependencies: SourceDependencies): boolean {
  return Object.keys(dependencies).every((name) => VIEW_RUNTIME_PACKAGES.includes(name));
}

/**
 * The view's own declaration, read from its module's `defineView({...})`
 * without running it: esbuild strips TypeScript and JSX, then the literal is
 * read off the syntax tree. The module is the only place a view declares its
 * key, name, description, attach, params, actions and resources.
 */
export async function readViewModule(source: string): Promise<ViewDefinitionRecord> {
  let js: string;
  try {
    js = (await transform(source, { loader: 'tsx', jsx: 'automatic', logLevel: 'silent' })).code;
  } catch (err) {
    const message =
      err instanceof Error ? err.message.split('\n').slice(0, 5).join('\n') : String(err);
    throw new ToolUserError(`View source failed to compile: ${message}`, 422);
  }
  try {
    return readViewDefinition(js);
  } catch (err) {
    throw new ToolUserError((err as Error).message, 400);
  }
}

/**
 * Compile a view's source files to a minified browser IIFE that mounts its
 * entry through the shell runtime. Pure text transform — the module is never
 * imported or executed. Throws ToolUserError(422) on diagnostics or when the
 * bundle exceeds the cap.
 */
export async function compileView(
  sourceFiles: SourceFiles,
  opts?: { maxBytes?: number }
): Promise<string> {
  let compiled: string;
  try {
    const result = await build({
      ...VIEW_BUILD_OPTIONS,
      stdin: {
        contents: viewMountEntry(VIEW_SOURCE_NAMESPACE),
        loader: 'js',
        resolveDir: inertResolveDir(),
      },
      plugins: [viewRuntimePlugin({ "@lobu/views": Object.keys(ViewAPI), "@lobu/views/components": Object.keys(ViewComponents) }), viewSourceFilesPlugin(sourceFiles)],
    });
    compiled = result.outputFiles?.[0]?.text ?? '';
  } catch (err) {
    const message =
      err instanceof Error ? err.message.split('\n').slice(0, 5).join('\n') : String(err);
    throw new ToolUserError(`View source failed to compile: ${message}`, 422);
  }
  if (!compiled) {
    throw new ToolUserError('View source compiled to an empty bundle', 422);
  }
  const bytes = Buffer.byteLength(compiled, 'utf8');
  const maxBytes = opts?.maxBytes ?? VIEW_COMPILED_MAX_BYTES;
  if (bytes > maxBytes) {
    throw new ToolUserError(
      `View bundle is ${bytes} bytes, over the ${maxBytes} byte cap`,
      422
    );
  }
  return compiled;
}

/**
 * Bump when the compile pipeline (resolve rules) changes in a way the
 * fingerprint's other inputs do not capture.
 */
const VIEW_COMPILE_PIPELINE_VERSION = 3;

let compileFingerprint: string | undefined;

/**
 * Fingerprint of everything that shapes a view bundle: the pipeline, the
 * mount entry, the shared build options, the runtime contract and esbuild.
 * The runtime itself is not an input: bundles read it from the shell, so a
 * runtime fix needs no rebuild.
 */
export function viewCompileFingerprint(): string {
  compileFingerprint ??= createHash('sha256')
    .update(
      JSON.stringify({
        pipeline: VIEW_COMPILE_PIPELINE_VERSION,
        esbuild: esbuildVersion,
        entry: viewMountEntry(VIEW_SOURCE_NAMESPACE),
        options: VIEW_BUILD_OPTIONS,
        runtime: [VIEW_RUNTIME_GLOBAL, ...VIEW_RUNTIME_MODULES],
      })
    )
    .digest('hex');
  return compileFingerprint;
}

/**
 * The provenance stamp for a bundle the server compiled: the compiler
 * fingerprint plus a digest of the exact bytes it produced. A writer that
 * replaces the bundle without restamping leaves a digest that no longer
 * matches, so that bundle reads as caller-owned.
 */
export function serverCompileStamp(
  compiled: string,
  fingerprint: string = viewCompileFingerprint()
): string {
  const digest = createHash('sha256').update(compiled).digest('hex').slice(0, 32);
  return `${fingerprint}:${digest}`;
}

/**
 * A bundle this server's compiler built, under a compiler that has since
 * changed. A caller-supplied bundle is never rebuilt: `lobu apply` builds
 * under the author's tsconfig, which the retained source does not carry, so
 * a server rebuild is not provably the same program.
 */
function isStaleServerBuild(view: StoredView): boolean {
  if (view.compile_config_hash === null || view.source_files === null) return false;
  const separator = view.compile_config_hash.lastIndexOf(':');
  if (separator < 0) return false;
  const fingerprint = view.compile_config_hash.slice(0, separator);
  if (fingerprint === viewCompileFingerprint()) return false;
  return view.compile_config_hash === serverCompileStamp(view.compiled_code, fingerprint);
}

/** Cache invalidation token for a stale build; otherwise the stored content hash. */
export function servedContentHash(view: StoredView): string {
  if (!isStaleServerBuild(view)) return view.content_hash;
  return createHash('sha256')
    .update(`${view.content_hash}\0${viewCompileFingerprint()}`)
    .digest('hex')
    .slice(0, view.content_hash.length || 16);
}

/**
 * Bounded, process-local suppression of repeated failures for the same source
 * and compiler: attempt -> epoch ms before which the rebuild is not retried. A
 * deterministic compile or validation rejection is never retried; an
 * unavailable validator is retried after a backoff.
 */
const MAX_FAILED_REBUILDS = 256;
const UNAVAILABLE_REBUILD_BACKOFF_MS = 5 * 60_000;
const failedRebuilds = new Map<string, number>();
const inflightRebuilds = new Map<string, Promise<StoredView | null>>();

function suppressRebuild(attempt: string, err: unknown): void {
  const retryable = !(err instanceof ToolUserError) || err.httpStatus === 503;
  failedRebuilds.delete(attempt);
  failedRebuilds.set(
    attempt,
    retryable ? Date.now() + UNAVAILABLE_REBUILD_BACKOFF_MS : Number.POSITIVE_INFINITY
  );
  if (failedRebuilds.size > MAX_FAILED_REBUILDS) {
    failedRebuilds.delete(failedRebuilds.keys().next().value!);
  }
}

/**
 * The view as it should be served. A bundle the server compiled under an
 * older compiler is rebuilt from its retained source files, browser-validated,
 * and saved. Request handlers use getViewForDisplay to schedule this work without
 * waiting for the browser; a subsequent read receives the validated bundle.
 * A bundle the caller supplied is never rebuilt,
 * and nothing is rebuilt without a validation runner. A rebuild that fails
 * keeps serving the stored bundle and is suppressed for later opens. The save
 * is compare-and-set on the hash and stamp that were read, so a concurrent
 * save always wins.
 */
export async function getServedView(
  organizationId: string,
  key: string
): Promise<StoredView | null> {
  const view = await getView(organizationId, key);
  if (!view || !isStaleServerBuild(view)) return view;
  // Without a runner no rebuild can be validated; never compile one.
  const runnerUrl = process.env.VIEW_VALIDATOR_URL;
  if (!runnerUrl) return view;
  const fingerprint = viewCompileFingerprint();
  const attempt = `${organizationId}\0${key}\0${view.content_hash}\0${fingerprint}`;
  const retryAt = failedRebuilds.get(attempt);
  if (retryAt !== undefined) {
    if (Date.now() < retryAt) return view;
    failedRebuilds.delete(attempt);
  }
  let rebuild = inflightRebuilds.get(attempt);
  if (!rebuild) {
    rebuild = rebuildView(organizationId, view, fingerprint, attempt, runnerUrl).catch(err => {
      suppressRebuild(attempt, err);
      logger.warn({ organization_id: organizationId, view_key: key, err }, '[views] Background rebuild deferred after an infrastructure failure');
      return view;
    }).finally(() => inflightRebuilds.delete(attempt));
    inflightRebuilds.set(attempt, rebuild);
  }
  return rebuild;
}

/**
 * User-facing reads always return stored bytes. A stale compiler rebuild is
 * scheduled separately; its validated replacement appears on a later read.
 */
export async function getViewForDisplay(
  organizationId: string,
  key: string
): Promise<StoredView | null> {
  const view = await getView(organizationId, key);
  if (view && isStaleServerBuild(view) && process.env.VIEW_VALIDATOR_URL) {
    void getServedView(organizationId, key).catch(err => {
      logger.warn({ organization_id: organizationId, view_key: key, err }, '[views] Background rebuild failed; serving the stored bundle');
    });
  }
  return view;
}

async function rebuildView(
  organizationId: string,
  view: StoredView,
  fingerprint: string,
  attempt: string,
  runnerUrl: string
): Promise<StoredView | null> {
  let compiled: string;
  try {
    compiled = await compileView(view.source_files as SourceFiles);
  } catch (err) {
    suppressRebuild(attempt, err);
    logger.warn(
      { organization_id: organizationId, view_key: view.key, err },
      '[views] Stale view bundle failed to rebuild; serving the stored bundle'
    );
    return view;
  }
  const hash = contentHash(
    view.source_code,
    {
      name: view.name,
      description: view.description,
      attach: view.attach,
      params: view.params,
      actions: view.actions,
      resources: view.resources,
    },
    compiled,
    { sourceFiles: view.source_files as SourceFiles, dependencies: view.dependencies as SourceDependencies }
  );
  try {
    await validateViewCandidate({ ...view, compiled_code: compiled, content_hash: hash }, runnerUrl);
  } catch (err) {
    suppressRebuild(attempt, err);
    logger.warn({ organization_id: organizationId, view_key: view.key, err }, '[views] Rebuild validation failed; serving the stored bundle');
    return view;
  }
  const sql = getDb();
  const rows = await sql<ViewRow>`
    UPDATE views SET
      compiled_code = ${compiled},
      content_hash = ${hash},
      compile_config_hash = ${serverCompileStamp(compiled, fingerprint)},
      updated_at = NOW()
    WHERE organization_id = ${organizationId} AND key = ${view.key}
      AND content_hash = ${view.content_hash}
      AND compile_config_hash = ${view.compile_config_hash}
    RETURNING key, name, description, source_code, compiled_code, content_hash,
      source_files, dependencies, source_complete, compile_config_hash,
      attach, params, actions, resources, last_writer, updated_at
  `;
  return rows.length > 0 ? mapViewRow(rows[0]) : getView(organizationId, view.key);
}

/** Registry entry shaped like `MCP_APP_RESOURCES` so `mcpAppResourceMeta` applies unchanged. */
export function viewResourceMeta(view: StoredView): {
  name: string;
  description: string;
  appDir: string;
  csp: { connectDomains: string[]; resourceDomains: string[]; frameDomains: string[] };
  prefersBorder: boolean;
} {
  return {
    name: view.name,
    description: view.description || `Lobu view ${view.key}`,
    appDir: `views/${view.key}`,
    // Image origins the view declared; it may connect to and frame nothing.
    csp: { connectDomains: [], resourceDomains: [...view.resources], frameDomains: [] },
    prefersBorder: true,
  };
}

// Theme tokens views read, in the shadcn vocabulary Owletto's view-native
// stylesheet uses: `--muted`/`--accent` are surfaces and secondary text is
// `--muted-foreground`. Each derives from the MCP Apps standard style variable
// the host sends in `hostContext.styles.variables` (the guest writes them onto
// <html>) with the same mapping as the native sheet, which is linked after this
// one and restates it, falling back to Lobu's palette when a host sends none;
// the host's `theme` flips `.dark` on <html>. Paired tokens reference their
// base so the dark rule only restates the primitives. `--primary` has no host
// variable; `--font-sans` is itself one, so the guest's inline value overrides
// the fallback here. The background stays transparent so the frame shows the
// host's surface.
const BASE_CSS = `
:root{color-scheme:light;--background:var(--color-background-primary,#fcfcfb);--foreground:var(--color-text-primary,#141414);--card:var(--color-background-secondary,#fff);--card-foreground:var(--foreground);--popover:var(--card);--popover-foreground:var(--foreground);--primary:#2f63e8;--primary-foreground:#fcfcfb;--secondary:var(--color-background-tertiary,#f3f1ea);--secondary-foreground:var(--foreground);--muted:var(--secondary);--muted-foreground:var(--color-text-secondary,#545454);--accent:var(--secondary);--accent-foreground:var(--foreground);--destructive:var(--color-text-danger,#dc2626);--border:var(--color-border-primary,#e7e4dc);--input:var(--color-border-secondary,var(--border));--ring:var(--color-ring-primary,var(--primary));--font-sans:"DM Sans",ui-sans-serif,system-ui,-apple-system,sans-serif;--radius:var(--border-radius-md,6px);--radius-lg:var(--border-radius-lg,8px)}
html.dark{color-scheme:dark;--background:var(--color-background-primary,#0f0e0c);--foreground:var(--color-text-primary,#f3eee2);--card:var(--color-background-secondary,#1a1815);--secondary:var(--color-background-tertiary,#211e1a);--muted-foreground:var(--color-text-secondary,#b4ae9f);--border:var(--color-border-primary,#2c2a25)}
html,body{margin:0;background:transparent;color:var(--foreground);font:13px/1.45 var(--font-sans)}
*{box-sizing:border-box}
`;

/** One view's shell: the runtime script (`viewRuntimeScript`) then the
 * compiled bundle, both inlined, no relative asset URLs and no `<base href>`
 * (claude.ai hardcodes `base-uri 'self'`, so both 404 there). */
export function renderViewShell(
  view: StoredView,
  workspaceUrl: string,
  runtime: string
): string {
  const assetRoot = `${new URL(workspaceUrl).origin}/mcp-apps/view-native/assets`;
  const nativeHead = nativeAssetVersions
    ? `<link rel="stylesheet" href="${assetRoot}/app.css?v=${nativeAssetVersions.css}">`
    : '';
  const nativeScript = nativeAssetVersions
    ? `<script src="${assetRoot}/app.js?v=${nativeAssetVersions.js}"></script>`
    : '';
  const inline = (code: string) => code.replaceAll('</script', '<\\/script');
  const workspace = workspaceUrl
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="lobu-view" content="${view.key}">
<meta name="lobu-view-hash" content="${view.content_hash}">
<meta name="lobu-workspace" content="${workspace}">
<title>Lobu — ${view.name.replaceAll('<', '&lt;')}</title>
<style>${BASE_CSS}</style>
${nativeHead}
</head>
<body>
<div id="root"></div>
<script>${inline(runtime)}</script>
${nativeScript}
<script>${inline(view.compiled_code)}</script>
</body>
</html>`;
}

/**
 * The generic loader shell every `open_view` binds. Hand-written postMessage —
 * no `@modelcontextprotocol/ext-apps`, no React, no framework — so it stays a
 * few kilobytes while per-view shells carry the React runtime. It runs the
 * standard `ui/initialize` handshake, then renders the per-view bundle from
 * whichever delivery the host uses: the standard `sandbox-resource-ready`
 * push (Claude), a `resources/read` of `ui://lobu/views/<key>` for the key in
 * the `tool-input` arguments, the page `open_view` returns when that read is
 * refused (ChatGPT), or the `lobu:views-bundle` message (same-origin
 * hosts that read the shell over REST). Before replacing its document it
 * injects the collected bootstrap state (host context, last tool input,
 * queued event notifications, request counter) as `window.__lobuViewHandoff`,
 * so the mounted guest continues the session instead of starting unseeded.
 * A keyless `open_view` (the host's launcher entrypoint) delivers a picker
 * result instead: the shell renders the workspace/view list itself, and a
 * chosen view goes through the same tool call and bundle read. With no
 * delivery it stays an honest loading state instead of guessing a protocol.
 */
export function renderViewsLoaderShell(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="lobu-views-loader" content="1">
<title>Lobu views</title>
<style>${BASE_CSS}
#root{max-width:960px;margin:auto;padding:16px}
#lobu-views-status{color:var(--muted-foreground)}
.view-picker h1{font-size:20px;line-height:1.2;margin:0 0 4px}
.view-picker p{color:var(--muted-foreground);max-width:65ch;margin:0 0 12px}
.picker-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:8px 16px;margin-bottom:12px}
.view-picker label{display:block;font-weight:600;margin-bottom:4px}
.view-picker input,.view-picker select{display:block;width:100%;min-width:0;min-height:40px;padding:8px 12px;border:1px solid var(--border);border-radius:var(--radius);font:inherit;color:var(--foreground);background:Canvas}
.view-picker button{font:inherit;color:var(--foreground);cursor:pointer}
.view-picker button:disabled{cursor:wait;opacity:.6}
.view-picker :focus-visible{outline:2px solid var(--ring);outline-offset:3px}
.view-picker ul{list-style:none;padding:0;margin:0 0 12px}
.view-picker li{border-bottom:1px solid var(--border)}
.view-picker li button{display:block;text-align:left;width:100%;padding:10px 0;border:0;background:transparent}
.view-picker li button:hover strong{color:var(--color-text-info,var(--primary))}
.view-picker li span{display:block;color:var(--muted-foreground);margin-top:4px;overflow-wrap:anywhere}
.view-picker .picker-link{border:0;background:transparent;color:var(--color-text-info,var(--primary));padding:8px 0;text-decoration:underline;text-underline-offset:3px}
.view-picker [role=alert]:not(:empty){margin:12px 0}
</style>
</head>
<body>
<div id="root"><div id="lobu-views-status">Loading view…</div></div>
<script>
(function () {
  "use strict";
  var PROTOCOL = "2026-01-26";
  var nextId = 1;
  var pending = {};
  var settled = false;
  // Bootstrap state for the mounted guest, collected across this document's
  // life and injected into the per-view HTML before replacing it. A host that
  // delivers the opening tool input once has fulfilled that delivery; without
  // the handoff the new guest would start unseeded and wait forever.
  var hostContext = {};
  var toolInput = null;
  var queue = [];
  var QUEUE_CAP = 50;
  var pickerState = null;
  var pickerBusy = false;
  var pickerObserver;
  // The mounted view reports its own size. Until then the picker owns the frame.
  function observePicker(root) {
    if (pickerObserver || typeof ResizeObserver === 'undefined') return;
    pickerObserver = new ResizeObserver(function () {
      if (settled) return;
      send({ jsonrpc: "2.0", method: "ui/notifications/size-changed",
        params: { width: window.innerWidth, height: Math.ceil(root.getBoundingClientRect().height) } });
    });
    pickerObserver.observe(root);
  }
  function status(text) {
    var el = document.getElementById("lobu-views-status");
    if (el) el.textContent = text;
  }
  function applyTheme() {
    var root = document.documentElement;
    if (!root) return;
    root.classList.toggle('dark', hostContext.theme === 'dark');
    var variables = hostContext.styles && hostContext.styles.variables;
    if (variables) Object.keys(variables).forEach(function (key) {
      if (key.indexOf('--') === 0 && typeof variables[key] === 'string') root.style.setProperty(key, variables[key]);
    });
  }
  function element(tag, text) {
    var el = document.createElement(tag);
    if (text) el.textContent = text;
    return el;
  }
  function pickerError(text) {
    var el = document.getElementById('picker-error');
    if (el) el.textContent = text;
  }
  function pickerLoading(busy, text) {
    pickerBusy = busy;
    var root = document.getElementById('root');
    if (root) {
      root.setAttribute('aria-busy', String(busy));
      root.querySelectorAll('button,select,input').forEach(function (el) { el.disabled = busy; });
      var select = document.getElementById('picker-workspace');
      if (select && pickerState && !pickerState.picker.workspaces.length) select.disabled = true;
    }
    var loading = document.getElementById('picker-loading');
    if (loading) loading.textContent = text || '';
  }
  function pickerCall(args, onResult, onError) {
    if (pickerBusy) return;
    pickerError('');
    pickerLoading(true, args.key ? 'Loading view…' : 'Loading workspace views…');
    request('tools/call', { name: 'open_view', arguments: args }, function (err, result) {
      if (err || !result || result.isError) {
        pickerLoading(false);
        if (onError) onError();
        else pickerError('Could not open the view. Try again or reconnect Lobu.');
        return;
      }
      onResult(result.structuredContent, result, function () { pickerLoading(false); });
    });
  }
  function renderPicker(data) {
    if (settled || !data || !data.picker) return;
    pickerState = data;
    var root = document.getElementById('root');
    if (!root) return;
    root.replaceChildren();
    root.className = 'view-picker';
    root.appendChild(element('h1', 'Lobu views'));
    root.appendChild(element('p', 'Open a workspace view and continue working with its saved context.'));
    observePicker(root);
    var picker = data.picker;
    var fields = element('div'); fields.className = 'picker-fields'; root.appendChild(fields);
    var workspaceField = element('div'); fields.appendChild(workspaceField);
    var label = element('label', 'Workspace'); label.htmlFor = 'picker-workspace'; workspaceField.appendChild(label);
    var select = element('select'); select.id = 'picker-workspace';
    var placeholder = element('option', 'Choose a workspace'); placeholder.value = ''; select.appendChild(placeholder);
    picker.workspaces.forEach(function (workspace) {
      var option = element('option', workspace.name); option.value = workspace.slug; select.appendChild(option);
    });
    select.value = picker.organization || '';
    select.disabled = picker.workspaces.length === 0;
    select.addEventListener('change', function () {
      var selected = picker.workspaces.find(function (workspace) { return workspace.slug === select.value; });
      var restoreFocus = document.activeElement === select;
      pickerCall(select.value ? { workspace: select.value } : {}, function (next, result, done) {
        renderPicker(next);
        done();
        if (restoreFocus) document.getElementById('picker-workspace').focus();
      }, function () {
        select.value = picker.organization || '';
        pickerError('Could not load ' + (selected ? selected.name : 'workspaces') + '. Try again or reconnect Lobu.');
      });
    });
    workspaceField.appendChild(select);
    var error = element('div'); error.id = 'picker-error'; error.setAttribute('role', 'alert'); root.appendChild(error);
    var loading = element('div'); loading.id = 'picker-loading'; loading.setAttribute('role', 'status'); root.appendChild(loading);
    var list = element('ul');
    if (!picker.workspaces.length) {
      root.appendChild(element('p', 'No authorized workspaces are available. Reconnect Lobu and select a workspace you belong to.'));
    } else if (picker.organization) {
      var searchField = element('div'); fields.appendChild(searchField);
      var searchLabel = element('label', 'Find a view'); searchLabel.htmlFor = 'picker-search'; searchField.appendChild(searchLabel);
      var search = element('input'); search.id = 'picker-search'; search.type = 'search'; searchField.appendChild(search);
      var empty = element('p'); empty.setAttribute('role', 'status');
      function filter() {
        list.replaceChildren();
        var query = search.value.toLocaleLowerCase();
        picker.views.filter(function (view) { return (view.name + ' ' + view.description).toLocaleLowerCase().includes(query); }).forEach(function (view) {
          var row = element('li'); var button = element('button'); button.type = 'button'; button.disabled = pickerBusy;
          button.appendChild(element('strong', view.name));
          if (view.description) button.appendChild(element('span', view.description));
          button.addEventListener('click', function () {
            var args = { workspace: picker.organization, key: view.key };
            pickerCall(args, function (opened, result, done) {
              var previousInput = toolInput;
              toolInput = args;
              readViewBundle(view.key, function (err, html) {
                if (err) {
                  toolInput = previousInput;
                  done();
                  pickerError('Could not load the view. Try again.');
                } else {
                  queue.push({ method: 'ui/notifications/tool-result', params: result });
                  show(html);
                }
              });
            });
          });
          row.appendChild(button); list.appendChild(row);
        });
        empty.textContent = list.children.length ? '' : picker.views.length ? 'No views match your search.' : 'No workspace views have been published here yet. Views for a record, collection, or event open from that context.';
      }
      search.addEventListener('input', filter); root.appendChild(list); root.appendChild(empty); filter();
      root.appendChild(element('p', 'Showing up to 100 workspace views.'));
      if (typeof data.url === 'string') {
        var link = element('button', 'Open workspace in Lobu'); link.type = 'button'; link.className = 'picker-link';
        link.addEventListener('click', function () { request('ui/open-link', { url: data.url }, function (err) { if (err) pickerError('Could not open Lobu. Try again.'); }); });
        root.appendChild(link);
      }
    } else root.appendChild(element('p', 'Choose a workspace to see its published views.'));
    applyTheme();
  }
  function handoffTag() {
    var handoff = { v: 1, hostContext: hostContext, toolInput: toolInput, queue: queue, nextId: nextId };
    var json = JSON.stringify(handoff).replace(/</g, "\\\\u003c");
    return "<script>window.__lobuViewHandoff=" + json + ";</scr" + "ipt>";
  }
  function injectHandoff(html) {
    var tag = handoffTag();
    var m = /<head[^>]*>/i.exec(html);
    if (m) {
      var end = m.index + m[0].length;
      return html.slice(0, end) + tag + html.slice(end);
    }
    return tag + html;
  }
  // Swaps the view into this document. document.open() would clear every
  // document and window listener, and a host that injects its own script (T3
  // Code) reads that as the app navigating away and stops it. Parsed scripts
  // never run, so each is recreated in order, after the stylesheets load, as
  // the HTML parser would have done.
  function show(html) {
    if (settled) return;
    settled = true;
    if (pickerObserver) pickerObserver.disconnect();
    window.removeEventListener("message", onHostMessage);
    var next = new DOMParser().parseFromString(injectHandoff(html), "text/html");
    var scripts = Array.from(next.querySelectorAll("script"));
    var sheets = Array.from(next.querySelectorAll('link[rel="stylesheet"]'));
    var waiting = sheets.length;
    function runNext() {
      var parsed = scripts.shift();
      if (!parsed) return;
      var script = document.createElement("script");
      Array.from(parsed.attributes).forEach(function (attr) { script.setAttribute(attr.name, attr.value); });
      script.textContent = parsed.textContent;
      if (script.src) script.onload = script.onerror = runNext;
      parsed.replaceWith(script);
      if (!script.src) runNext();
    }
    function sheetSettled() {
      waiting -= 1;
      if (waiting === 0) runNext();
    }
    sheets.forEach(function (sheet) { sheet.onload = sheet.onerror = sheetSettled; });
    Array.from(next.documentElement.attributes).forEach(function (attr) { document.documentElement.setAttribute(attr.name, attr.value); });
    document.head.replaceChildren.apply(document.head, Array.from(next.head.childNodes));
    document.body.replaceChildren.apply(document.body, Array.from(next.body.childNodes));
    if (!waiting) runNext();
  }
  function fail(text) {
    if (settled) return;
    settled = true;
    status(text);
  }
  function send(message) {
    window.parent.postMessage(message, "*");
  }
  function request(method, params, onResult) {
    var id = nextId++;
    pending[id] = onResult;
    setTimeout(function () {
      if (pending[id]) {
        delete pending[id];
        onResult(new Error('request "' + method + '" timed out'), null);
      }
    }, 60000);
    send({ jsonrpc: "2.0", id: id, method: method, params: params });
  }
  // ChatGPT lets an app read only the resource its tool declares, so a refused
  // read asks open_view for the page instead.
  function requestViewPage(key, onDone) {
    var args = Object.assign({}, toolInput, { key: key, _meta: { ${JSON.stringify(VIEW_PAGE_META_KEY)}: true } });
    request("tools/call", { name: "open_view", arguments: args }, function (err, result) {
      var html = result && result._meta && result._meta[${JSON.stringify(VIEW_PAGE_META_KEY)}];
      if (typeof html === "string" && html) onDone(null, html);
      else {
        var detail = result && result.isError && result.content && result.content[0] && result.content[0].text;
        onDone(err || new Error(detail || "view page came back empty"));
      }
    });
  }
  function readViewBundle(key, onDone) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) {
      onDone(new Error('unknown view "' + String(key) + '"'));
      return;
    }
    var uri = "ui://lobu/views/" + key;
    if (toolInput && typeof toolInput.workspace === 'string') uri += '?organization=' + encodeURIComponent(toolInput.workspace);
    request("resources/read", { uri: uri }, function (err, result) {
      if (err) {
        requestViewPage(key, onDone);
        return;
      }
      var text = result && result.contents && result.contents[0] && result.contents[0].text;
      if (typeof text !== "string" || !text) {
        onDone(new Error("view bundle came back empty"));
        return;
      }
      onDone(null, text);
    });
  }
  function onHostMessage(event) {
    // Only the host frame may deliver the bundle. Any other source — another
    // frame, an opener, or a stray broadcast — is ignored so untrusted content
    // can never inject HTML into the view.
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
    // A host request (ping, teardown): acknowledge so it never hangs.
    if (typeof data.method === "string" && (typeof data.id === "string" || typeof data.id === "number")) {
      send({ jsonrpc: "2.0", id: data.id, result: {} });
      return;
    }
    if (typeof data.id === "string" || typeof data.id === "number") {
      var cb = pending[data.id];
      if (!cb) return;
      delete pending[data.id];
      if (data.error) cb(new Error(String((data.error && data.error.message) || "host request failed")), null);
      else cb(null, data.result);
      return;
    }
    if (typeof data.method !== "string") return;
    var params = data.params && typeof data.params === "object" ? data.params : {};
    // Standard push path: the host delivers the per-view HTML itself.
    if (data.method === "ui/notifications/sandbox-resource-ready" && typeof params.html === "string") {
      show(params.html);
      return;
    }
    // Standard fetch path: tool-input carries the open_view arguments. The
    // input is kept as the handoff even when it carries no view key: the
    // mounted guest seeds scope and params from it either way.
    if (data.method === "ui/notifications/tool-input") {
      var args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      // Reads card input a host already stored in a transcript, from before
      // open_view's \`organization\` became \`workspace\`. Not an accepted tool
      // argument: open_view itself rejects \`organization\`. A view's own
      // open_view call may name its workspace only in \`_meta\`.
      var pin = args._meta && args._meta[${JSON.stringify(VIEW_WORKSPACE_META_KEY)}];
      var target = [args.workspace, args.organization, pin].find(function (value) { return typeof value === "string"; });
      if (target !== undefined) {
        args = Object.assign({}, args, { workspace: target });
        delete args.organization;
      }
      toolInput = args;
      if (typeof args.key === "string" && args.key) {
        readViewBundle(args.key, function (err, html) {
          if (err) fail("Could not load view: " + err.message);
          else show(html);
        });
      }
      else status('Loading workspaces…');
      return;
    }
    // A keyless open_view result is the picker: the shell renders it in place
    // of a view. Its failure is terminal for this frame, since no view can
    // follow without a workspace.
    if (data.method === "ui/notifications/tool-result" && params.structuredContent && params.structuredContent.picker) {
      renderPicker(params.structuredContent);
      return;
    }
    if (data.method === "ui/notifications/tool-result" && params.isError && (!toolInput || !toolInput.key)) {
      fail('Could not load workspaces. Reopen Lobu or reconnect your account.');
      return;
    }
    // Event notifications that arrive after the opening input are queued for
    // the mounted guest, which adopts them on connect instead of missing them
    // across the document replacement. Context merges into the adopted
    // hostContext (state, not an event) rather than queueing.
    if (data.method === "ui/notifications/tool-result" || data.method === "ui/notifications/tool-cancelled") {
      queue.push({ method: data.method, params: params });
      if (queue.length > QUEUE_CAP) queue.shift();
      return;
    }
    if (data.method === "ui/notifications/host-context-changed") {
      for (var k in params) {
        if (k === "__proto__") continue;
        hostContext[k] = params[k];
      }
      applyTheme();
      return;
    }
    // Same-origin fast path: the host read the shell over REST and posts it.
    if (data.type === "lobu:views-bundle" && typeof data.html === "string") {
      show(data.html);
    }
  }
  window.addEventListener("message", onHostMessage);
  request("ui/initialize", {
    appInfo: { name: "Lobu views", version: "0.0.1" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    protocolVersion: PROTOCOL
  }, function (err, result) {
    if (result && typeof result.hostContext === "object" && result.hostContext) {
      hostContext = result.hostContext;
    }
    applyTheme();
    send({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
  });
  setTimeout(function () {
    if (!settled && !pickerState) fail("The host did not deliver a view. Reopen it from Lobu.");
  }, 90000);
})();
</script>
</body>
</html>`;
}
