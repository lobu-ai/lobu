import chalk from "chalk";
import { Command } from "commander";
import { loginCommand } from "./commands/login.js";
import { logoutCommand } from "./commands/logout.js";
import { whoamiCommand } from "./commands/whoami.js";

/**
 * The approval page names the requester from this registration, so Lobu.app's
 * sign-in shows the app the user just clicked instead of "Lobu CLI".
 */
const MAC_APP_CLIENT_NAME = "Lobu for Mac";
/**
 * `lobu:` is the URL scheme the Release Lobu.app registers (the only build
 * that bundles this helper). After approval the browser page links back to
 * the app instead of telling the user to return to a terminal.
 */
const MAC_APP_RETURN_TO = "lobu://";

/**
 * Small, self-contained CLI surface bundled with the Lobu Mac app. The desktop app
 * needs auth to remain compatible even when a separately installed global CLI
 * lags behind its Sparkle update. Keep this entrypoint limited to the commands
 * LobuCLISession invokes; local runtime commands continue to use the user's
 * full `lobu` installation.
 */
async function runMacAuthCli(
  argv: readonly string[] = process.argv
): Promise<void> {
  const version = process.env.LOBU_MAC_AUTH_CLI_VERSION ?? "0.0.0";
  const program = new Command()
    .name("lobu")
    .description("Authentication helper bundled with the Lobu Mac app")
    .version(version);

  program
    .command("login")
    .description("Authenticate with Lobu Cloud")
    .option("-c, --context <name>", "Use a named context")
    .option("--token <token>", "Use API token directly")
    .option(
      "-f, --force",
      "Replace the current session only after login succeeds"
    )
    .option("-q, --quiet", "Suppress spinner output")
    .option("--email <address>", "Email an out-of-band approval link")
    .option(
      "--wait-for-approval",
      "Keep polling for browser approval when supervised without a TTY"
    )
    .action(
      async (options: {
        context?: string;
        token?: string;
        force?: boolean;
        quiet?: boolean;
        email?: string;
        waitForApproval?: boolean;
      }) => {
        await loginCommand({
          ...options,
          cliVersion: version,
          clientName: MAC_APP_CLIENT_NAME,
          approvalReturnTo: MAC_APP_RETURN_TO,
        });
      }
    );

  program
    .command("logout")
    .description("Clear stored credentials")
    .option("-c, --context <name>", "Use a named context")
    .action(async (options: { context?: string }) => {
      await logoutCommand(options);
    });

  program
    .command("whoami")
    .description("Show the current Lobu session")
    .option("-c, --context <name>", "Use a named context")
    .option("--json", "Emit machine-readable session JSON")
    .action(async (options: { context?: string; json?: boolean }) => {
      // This entrypoint is bundled inside the Lobu Mac app and is the trusted native
      // credential bridge. The general `lobu whoami --json` stays token-free.
      await whoamiCommand({ ...options, includeTokens: true });
    });

  try {
    await program.parseAsync([...argv]);
  } catch (error) {
    const exitCode =
      typeof error === "object" &&
      error !== null &&
      "exitCode" in error &&
      typeof (error as { exitCode?: unknown }).exitCode === "number"
        ? (error as { exitCode: number }).exitCode
        : 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red("\n  Error:"), message);
    process.exitCode = exitCode;
  }
}

if (import.meta.main) {
  await runMacAuthCli();
}
