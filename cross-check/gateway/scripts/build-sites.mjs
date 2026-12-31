import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = new URL("../", import.meta.url);
const MANIFEST = new URL(".openai/hosting.json", ROOT);
const MIGRATIONS = new URL("migrations/", ROOT);
const JOURNAL = new URL("meta/_journal.json", MIGRATIONS);

export async function buildSites(output = new URL("dist/", ROOT), manifestPath = MANIFEST) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.d1 !== "DB" || !manifest.capabilities?.includes("mcp") || Object.hasOwn(manifest, "static")) {
    throw new Error("Use a Sites Worker manifest with the DB binding and MCP capability.");
  }
  if (Object.hasOwn(manifest, "project_id") &&
      (typeof manifest.project_id !== "string" || !manifest.project_id.trim())) {
    throw new Error("Use the Site project ID supplied by Sites.");
  }

  const journal = JSON.parse(await readFile(JOURNAL, "utf8"));
  const migrations = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
  const journalFiles = journal.entries.map(({ tag }) => tag + ".sql");
  if (journalFiles.length !== migrations.length || migrations.some((file, index) => file !== journalFiles[index]) ||
      journal.entries.some((entry, index) => entry.idx !== index || !entry.breakpoints ||
        (index > 0 && entry.when <= journal.entries[index - 1].when))) {
    throw new Error("The Sites journal must list all Gateway migrations in the same order.");
  }

  const server = new URL("server/", output);
  const metadata = new URL(".openai/", output);
  const drizzle = new URL("drizzle/", metadata);
  await Promise.all([mkdir(server, { recursive: true }), mkdir(new URL("meta/", drizzle), { recursive: true })]);

  const modules = (await readdir(ROOT, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs")).map((entry) => entry.name);
  await Promise.all([
    copyFile(manifestPath, new URL("hosting.json", metadata)),
    copyFile(JOURNAL, new URL("meta/_journal.json", drizzle)),
    ...migrations.map((name) => copyFile(new URL(name, MIGRATIONS), new URL(name, drizzle))),
    ...modules.map((name) => copyFile(new URL(name, ROOT), new URL(name === "index.mjs" ? "index.js" : name, server))),
  ]);
  return Boolean(manifest.project_id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = new URL("dist/", ROOT);
  const hasProject = await buildSites(output);
  console.log(`Built ${fileURLToPath(output)}`);
  if (!hasProject) console.log("Local artifact. Set the Sites project_id in the authorized Site checkout before packaging for publication.");
}
