import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Drive one device Automation run through the shipped executable rather than
// importing runCli into Node/Bun: a compiled Bun artifact cannot re-enter its
// runtime with `process.execPath -e`, and only the real binary proves which
// supervisor launch it actually uses. The run uses `pi`, which has no ACP
// adapter, so it takes the supervised `runCli` subprocess path.
//
// Usage: node scripts/test-mac-device-daemon-automation.mjs <path-to-lobu-device-daemon>
if (!process.argv[2]) {
  console.error(
    "usage: node scripts/test-mac-device-daemon-automation.mjs <path-to-lobu-device-daemon>"
  );
  process.exit(2);
}
const artifact = resolve(process.argv[2]);
const work = await mkdtemp(join(tmpdir(), "lobu-packaged-automation-"));
const bin = join(work, "bin");
const sqlitePath = join(await realpath(work), "fixture.sqlite");
const db = new DatabaseSync(sqlitePath);
db.exec(
  "CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('fixture')"
);
db.close();
const originalSqlite = await readFile(sqlitePath);
const metadata = JSON.parse(
  execFileSync(artifact, ["--version"], { encoding: "utf8", env: {} })
);
await mkdir(bin);
await writeFile(
  join(bin, "pi"),
  "#!/bin/sh\n" +
    'if [ -n "$WORKER_API_TOKEN" ]; then echo "WORKER_API_TOKEN reached the CLI" >&2; exit 42; fi\n' +
    'printf "%s\\n" "$@" > "$ARG_LOG"\n' +
    'printf "COMPILED_DEVICE_AUTOMATION_OK\\n"\n',
  { mode: 0o755 }
);
let claimed = false;
let claimedSqlite = false;
let confirmedSqliteLease = false;
let completeSqlite;
const sqliteCompleted = new Promise((settle) => {
  completeSqlite = settle;
});
let complete;
const completed = new Promise((settle) => {
  complete = settle;
});
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/workers/poll" && !claimed) {
    claimed = true;
    res.end(
      JSON.stringify({
        run_id: 91,
        run_type: "automation",
        organization_id: "org-synthetic",
        payload: {
          automation: {
            id: "1",
            name: "Synthetic Automation",
            agent_kind: "pi",
            execution_config: { model: "synthetic-model", effort: "xhigh" },
            prompt: "Return the synthetic test reply.",
          },
          event: { fired_at: new Date().toISOString() },
          context: {
            device: { worker_id: "synthetic-device" },
            user: { user_id: "synthetic-user" },
            agent_session: {
              conversation_id: "synthetic-conversation",
              mcp_url: "https://example.test/mcp",
              token: "synthetic-run-token",
              expires_at: Date.now() + 60_000,
            },
          },
        },
      })
    );
  } else if (req.url === "/api/workers/me/runs/91/complete-automation") {
    res.end(
      JSON.stringify({ ok: true, status: body.error ? "failed" : "completed" })
    );
    complete(body);
  } else if (req.url === "/api/workers/poll" && !claimedSqlite) {
    claimedSqlite = true;
    res.end(
      JSON.stringify({
        run_id: 92,
        run_type: "action",
        organization_id: "org-synthetic",
        connector_key: "sqlite.file",
        action_key: "query",
        config: { path: sqlitePath },
        action_input: {
          sql: "SELECT value FROM sample WHERE value = ?",
          params: ["fixture"],
        },
      })
    );
  } else if (req.url === "/api/workers/heartbeat" && body.run_id === 92) {
    confirmedSqliteLease = true;
    res.end(JSON.stringify({ continue: true }));
  } else if (req.url === "/api/workers/complete-action" && body.run_id === 92) {
    res.end(JSON.stringify({ ok: true }));
    completeSqlite(body);
  } else {
    res.end(JSON.stringify({ next_poll_seconds: 1 }));
  }
});
let child;
let timeout;
let stderr = "";
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  child = spawn(
    artifact,
    [
      "--api-url",
      `http://127.0.0.1:${port}`,
      "--worker-id",
      "synthetic-device",
      "--default-agent-kind",
      "pi",
      "--supervised-stdio",
      "--poll-interval-ms",
      "50",
    ],
    {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: work,
        TMPDIR: work,
        WORKER_API_TOKEN: `owl_pat_${"x".repeat(32)}`,
        ARG_LOG: join(work, "args"),
      },
      stdio: ["pipe", "ignore", "pipe"],
    }
  );
  const hello = Buffer.from(
    JSON.stringify({
      version: 2,
      kind: "hello",
      request_id: "test-hello",
      payload: {
        protocol: metadata.protocol,
        protocol_version: 2,
        app_build: "synthetic-app",
        daemon_build: metadata.version,
        worker_id: "synthetic-device",
        nonce: "synthetic-nonce",
        capabilities: { "sqlite.read": true },
        connector_manifests: [{ key: "sqlite.file" }],
      },
    })
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(hello.length);
  child.stdin.write(Buffer.concat([length, hello]));
  const exited = once(child, "exit");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const [report, sqliteReport] = await Promise.race([
    Promise.all([completed, sqliteCompleted]),
    exited.then(([code]) => {
      throw new Error(`Daemon exited ${code}: ${stderr}`);
    }),
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`Timed out: ${stderr}`)),
        20_000
      );
    }),
  ]);
  assert.equal(report.error ?? null, null, JSON.stringify(report));
  assert.equal(report.exit_code, 0);
  assert.equal(report.exit_reason, "ok");
  assert.equal(report.output.trim(), "COMPILED_DEVICE_AUTOMATION_OK");
  assert.equal(confirmedSqliteLease, true);
  assert.equal(sqliteReport.status, "success", JSON.stringify(sqliteReport));
  assert.deepEqual(sqliteReport.action_output.rows, [["fixture"]]);
  assert.deepEqual(await readFile(sqlitePath), originalSqlite);
  const args = await readFile(join(work, "args"), "utf8");
  assert.match(args, /^--thinking\nxhigh$/m);
  assert.match(args, /^synthetic-model$/m);
  console.log(
    "Compiled device Automation: poll → supervised CLI → completion passed"
  );
  console.log(
    "Compiled device SQLite: poll → read-only query → completion passed"
  );
} finally {
  clearTimeout(timeout);
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 8000);
    await exited;
    clearTimeout(kill);
  }
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
  await rm(work, { recursive: true, force: true });
}
