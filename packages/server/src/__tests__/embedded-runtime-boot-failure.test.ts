import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	prepareEmbeddedNative,
	resolveEmbeddedNativeDir,
} from "@lobu/pgvector-embedded";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	type EmbeddedRuntime,
	embeddedPgOptions,
	startEmbeddedRuntime,
} from "../embedded-runtime";
import { BootConfigError } from "../utils/errors";
import { getFreePort } from "./setup/free-port";

const ENV_KEYS = [
	"DATABASE_URL",
	"PGSSLMODE",
	"LOBU_SINGLE_USER",
	"EMBEDDINGS_SERVICE_URL",
] as const;

const lockPid = (lock: string) => Number(lock.split("\n", 1)[0]);

/**
 * A real postmaster outside the runtime. `stop()` only runs after a successful
 * `start()`: embedded-postgres's own stop() waits forever after a failed start.
 */
async function postmaster(dataDir: string) {
	const pg = new EmbeddedPostgres({
		...embeddedPgOptions(dataDir, await getFreePort()),
		onLog: () => undefined,
	});
	let running = false;
	return {
		initialise: () => pg.initialise(),
		async start() {
			await pg.start();
			running = true;
		},
		async stop() {
			if (!running) return;
			running = false;
			await pg.stop();
		},
	};
}

/** Boot expecting a refusal; an unexpected runtime is stopped before returning. */
async function bootRejection(): Promise<unknown> {
	let runtime: EmbeddedRuntime;
	try {
		runtime = await startEmbeddedRuntime();
	} catch (rejection) {
		return rejection;
	}
	for (const teardown of runtime.extraTeardown) await teardown();
	return null;
}

// Boots the real runtime against a real cluster whose data directory already
// holds a `postmaster.pid`: what a `lobu run` that died (for example of a heap
// OOM) leaves behind when its embedded Postgres outlives it.
//
// Not under root: embedded-postgres then drops the cluster to a `postgres` OS
// user that cannot traverse the 0700 temp root (the suite's shared embedded
// backend has the same limit). embedded-pg-traversal.test.ts covers root mode.
describe.skipIf(process.getuid?.() === 0)(
	"startEmbeddedRuntime with an existing postmaster.pid",
	() => {
		let root = "";
		let dataDir = "";
		let lockFile = "";
		// A second postmaster on the same data directory, started through a
		// symlinked spelling of it, as a run with another DATABASE_URL would be.
		let holder: Awaited<ReturnType<typeof postmaster>> | undefined;
		const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

		beforeAll(async () => {
			root = mkdtempSync(join(tmpdir(), "lobu-pg-start-failure-"));
			mkdirSync(join(root, "data"));
			symlinkSync(join(root, "data"), join(root, "alias"));
			dataDir = join(root, "data", ".lobu", "pgdata");
			lockFile = join(dataDir, "postmaster.pid");
			prepareEmbeddedNative(resolveEmbeddedNativeDir());
			holder = await postmaster(join(root, "alias", ".lobu", "pgdata"));
			await holder.initialise();
		}, 60_000);

		beforeEach(() => {
			process.env.DATABASE_URL = `file://${join(root, "data")}`;
			// The embeddings child is not under test; a configured URL skips its fork.
			process.env.EMBEDDINGS_SERVICE_URL = "http://127.0.0.1:9";
		});

		afterEach(() => {
			for (const key of ENV_KEYS) {
				const value = savedEnv[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});

		afterAll(async () => {
			await holder?.stop();
			if (root) rmSync(root, { recursive: true, force: true });
		});

		it("names the live postmaster, its data directory and how to stop it", async () => {
			await holder!.start();
			try {
				const pid = lockPid(readFileSync(lockFile, "utf8"));
				const error = await bootRejection();

				expect(error).toBeInstanceOf(BootConfigError);
				const message = (error as Error).message;
				expect(message).toContain(String(pid));
				expect(message).toContain(dataDir);
				expect(message).toContain(`kill -INT ${pid}`);
				// The live lock and the postmaster that owns it are left alone.
				expect(lockPid(readFileSync(lockFile, "utf8"))).toBe(pid);
				expect(() => process.kill(pid, 0)).not.toThrow();

				// PostgreSQL reads its config before the lock check, so a broken
				// config fails first; the holder is named but that reason stays.
				const config = join(dataDir, "postgresql.conf");
				const original = readFileSync(config, "utf8");
				writeFileSync(config, `${original}\nnot a setting\n`);
				try {
					const configError = await bootRejection();
					expect(configError).toBeInstanceOf(BootConfigError);
					expect((configError as Error).message).toContain(`kill -INT ${pid}`);
					expect((configError as Error).message).toContain("postgresql.conf");
				} finally {
					writeFileSync(config, original);
				}
			} finally {
				await holder!.stop();
			}
		});

		// embedded-postgres rejects start() with `undefined` whenever postgres
		// exits before it accepts connections. A lock whose PID now belongs to a
		// live postmaster for another directory (here one whose path merely
		// extends this one) is not this cluster's holder, so PostgreSQL's own lock
		// check refuses it: a real early exit. It also proves boot cleanup does not
		// call the dependency's stop(), which would wait forever for a second exit
		// event from the already-closed child.
		it("carries PostgreSQL's own reason when a reused PID holds the lock", async () => {
			const otherDir = `${dataDir} archive`;
			const other = await postmaster(otherDir);
			try {
				await other.initialise();
				await other.start();
				const otherPid = lockPid(readFileSync(join(otherDir, "postmaster.pid"), "utf8"));
				writeFileSync(lockFile, `${otherPid}\n${dataDir}\n`);
				const error = await bootRejection();

				expect(error).toBeInstanceOf(Error);
				expect(error).not.toBeInstanceOf(BootConfigError);
				const message = (error as Error).message;
				expect(message).toContain(dataDir);
				expect(message).toContain(String(otherPid));
				expect(lockPid(readFileSync(lockFile, "utf8"))).toBe(otherPid);
			} finally {
				await other.stop();
				rmSync(lockFile, { force: true });
			}
		}, 60_000);

		it("lets PostgreSQL clear a stale lock whose postmaster has exited", async () => {
			await holder!.start();
			const stale = readFileSync(lockFile, "utf8");
			await holder!.stop();
			writeFileSync(lockFile, stale);

			const runtime = await startEmbeddedRuntime();
			try {
				expect(lockPid(readFileSync(lockFile, "utf8"))).not.toBe(lockPid(stale));
				// pgvector is staged under the data root and loaded via postgres flags.
				expect(existsSync(join(root, "data", ".lobu", "pgvector"))).toBe(true);
				const sql = postgres(runtime.databaseUrl, { max: 1 });
				try {
					await sql`CREATE EXTENSION IF NOT EXISTS vector`;
				} finally {
					await sql.end();
				}
			} finally {
				for (const teardown of runtime.extraTeardown) await teardown();
			}
		});
	},
);
