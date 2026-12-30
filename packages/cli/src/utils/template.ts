import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = join(__dirname, "..", "templates");

/**
 * Write a scaffold file unless the user already has one at that path. Returns
 * false when the existing file was kept.
 */
export async function writeNewFile(
  path: string,
  content: string
): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, content, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Render a scaffold template to a new file. Returns false, writing nothing,
 * when the user already has a file there.
 */
export async function renderTemplate(
  templateName: string,
  variables: Record<string, string>,
  outputPath: string
): Promise<boolean> {
  const templatePath = join(TEMPLATES_DIR, templateName);
  let content = await readFile(templatePath, "utf-8");

  // Simple template variable replacement: {{VAR_NAME}}
  for (const [key, value] of Object.entries(variables)) {
    const regex = new RegExp(`{{${key}}}`, "g");
    content = content.replace(regex, value);
  }

  return writeNewFile(outputPath, content);
}

/** What an existing repo must ignore once a Lobu project lives in it. */
const REQUIRED_IGNORES = [".env", ".lobu/", "node_modules/"];

/**
 * Write the scaffold's .gitignore, or add only the entries Lobu needs to an
 * existing one: `.env` holds secrets and `.lobu/` holds the database.
 */
export async function scaffoldGitignore(projectDir: string): Promise<void> {
  const path = join(projectDir, ".gitignore");
  if (await renderTemplate(".gitignore.tmpl", {}, path)) return;
  const existing = await readFile(path, "utf-8");
  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = REQUIRED_IGNORES.filter((entry) => !lines.has(entry));
  if (missing.length === 0) return;
  const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
  await appendFile(path, `${separator}${missing.join("\n")}\n`);
}
