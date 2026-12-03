import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	prepareEmbeddedNative,
	resolveEmbeddedNativeDir,
} from "@lobu/pgvector-embedded";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { embeddedPgOptions, startEmbeddedRuntime } from "../embedded-runtime";
import { BootConfigError } from "../utils/errors";
import { getFreePort } from "./setup/free-port";

const ENV_KEYS = [
	"DATABASE_URL",
	"PGSSLMODE",
	"LOBU_SINGLE_USER",
	"EMBEDDINGS_SERVICE_URL",
] as const;

const lockPid = (lock: string) => Number(lock.split("\n", 1)[0]);

// Boots the real runtime against a real cluster whose data directory already
// holds a `postmaster.pid`: what a `lobu run` that died (for example of a heap
// OOM) leaves behind when its embedded Postgres outlives it.
describe("startEmbeddedRuntime with an existing postmaster.pid", () => {
	const root = mkdtempSync(join(tmpdir(), "lobu-pg-start-failure-"));
	const dataDir = join(root, ".lobu", "pgdata");
	const lockFile = join(dataDir, "postmaster.pid");
	const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	// A second postmaster on the same data directory, outside the runtime.
	let holder: EmbeddedPostgres;

	beforeAll(async () => {
		prepareEmbeddedNative(resolveEmbeddedNativeDir());
		holder = new EmbeddedPostgres({
			...embeddedPgOptions(dataDir, await getFreePort()),
			onLog: () => undefined,
		});
		await holder.initialise();
	}, 60_000);

	beforeEach(() => {
		process.env.DATABASE_URL = `file://${root}`;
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
		rmSync(root, { recursive: true, force: true });
	});

	it("names the live postmaster, its data directory and how to stop it", async () => {
		await holder.start();
		try {
			const pid = lockPid(readFileSync(lockFile, "utf8"));
			const error = await startEmbeddedRuntime().then(
				() => null,
				(rejection: unknown) => rejection,
			);

			expect(error).toBeInstanceOf(BootConfigError);
			const message = (error as Error).message;
			expect(message).toContain(String(pid));
			expect(message).toContain(dataDir);
			expect(message).toContain(`kill -INT ${pid}`);
			// The live lock and the postmaster that owns it are left alone.
			expect(lockPid(readFileSync(lockFile, "utf8"))).toBe(pid);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			await holder.stop();
		}
	});

	// embedded-postgres rejects start() with `undefined` whenever postgres exits
	// before it accepts connections. A lock naming a live process that is not a
	// postmaster for this directory (a reused PID) is left to PostgreSQL's own
	// lock check, so this drives that early exit for real. It also proves boot
	// cleanup does not call the dependency's stop(), which would wait forever
	// for a second exit event from the already-closed child.
	it("carries PostgreSQL's own reason when it exits before accepting connections", async () => {
		const unrelated = spawn("sleep", ["60"], { stdio: "ignore" });
		try {
			writeFileSync(lockFile, `${unrelated.pid}\n${dataDir}\n`);
			const error = await startEmbeddedRuntime().then(
				() => null,
				(rejection: unknown) => rejection,
			);

			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(BootConfigError);
			const message = (error as Error).message;
			expect(message).toContain(dataDir);
			expect(message).toContain(String(unrelated.pid));
			expect(lockPid(readFileSync(lockFile, "utf8"))).toBe(unrelated.pid);
		} finally {
			unrelated.kill("SIGKILL");
			rmSync(lockFile, { force: true });
		}
	});

	it("lets PostgreSQL clear a stale lock whose postmaster has exited", async () => {
		await holder.start();
		const stale = readFileSync(lockFile, "utf8");
		await holder.stop();
		writeFileSync(lockFile, stale);

		const runtime = await startEmbeddedRuntime();
		try {
			expect(lockPid(readFileSync(lockFile, "utf8"))).not.toBe(lockPid(stale));
			// pgvector is staged under the data root and loaded via postgres flags.
			expect(existsSync(join(root, ".lobu", "pgvector"))).toBe(true);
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
});
