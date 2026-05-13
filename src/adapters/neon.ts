import type { ShellRunner, ToolResult } from "../types.js";

export async function neonWhoami(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("neonctl", ["me"], { cwd });
  if (result.exitCode === 0) {
    const user = result.stdout.trim();
    return { ok: true, message: `Logged in to Neon: ${user}`, data: { user } };
  }
  return { ok: false, message: "Neon CLI is not authenticated." };
}

export async function neonLogin(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("neonctl", ["auth"], { cwd, inheritStdio: true });
  if (result.exitCode === 0) return { ok: true, message: "Neon login completed." };
  return { ok: false, message: `neonctl auth failed with exit code ${result.exitCode}.` };
}

export interface NeonProjectSummary {
  id: string;
  name: string;
}

export async function neonListProjects(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("neonctl", ["projects", "list", "--output", "json"], { cwd });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message:
        "Could not list Neon projects. Run `neonctl projects list` once to pick an organization. " +
        (result.stderr.trim() || result.stdout.trim())
    };
  }
  const projects = normalizeProjects(parseJson(result.stdout));
  return {
    ok: true,
    message: `${projects.length} Neon project(s) visible.`,
    data: { projects }
  };
}

export async function neonListOrgs(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("neonctl", ["orgs", "list", "--output", "json"], { cwd });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `neonctl orgs list failed: ${result.stderr.trim() || result.stdout.trim()}`
    };
  }
  const parsed = parseJson(result.stdout);
  const list = Array.isArray(parsed) ? parsed : [];
  const orgs = list
    .map((candidate) => {
      if (!candidate || typeof candidate !== "object") return undefined;
      const obj = candidate as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id : undefined;
      const name = typeof obj.name === "string" ? obj.name : id;
      return id && name ? { id, name } : undefined;
    })
    .filter((o): o is { id: string; name: string } => Boolean(o));
  return { ok: true, message: `${orgs.length} org(s).`, data: { orgs } };
}

export async function neonCreateProject(
  run: ShellRunner,
  cwd: string,
  args: { name: string; databaseName: string; orgId?: string }
): Promise<ToolResult> {
  // Resolve org explicitly. neonctl prompts interactively otherwise, and we're
  // piping stdin so that prompt never gets an answer.
  let orgId = args.orgId ?? process.env.NEON_ORG_ID;
  if (!orgId) {
    const orgsResult = await neonListOrgs(run, cwd);
    if (!orgsResult.ok) return orgsResult;
    const orgs = (orgsResult.data?.orgs ?? []) as Array<{ id: string; name: string }>;
    if (orgs.length === 1) {
      orgId = orgs[0].id;
    } else if (orgs.length > 1) {
      const options = orgs.map((o) => `${o.name} (${o.id})`).join(", ");
      return {
        ok: false,
        message: `Multiple Neon organizations available. Set NEON_ORG_ID or pass orgId: ${options}`
      };
    } else {
      return { ok: false, message: "No Neon organizations visible. Run `neonctl auth` to re-authenticate." };
    }
  }

  const result = await run(
    "neonctl",
    [
      "projects",
      "create",
      "--name",
      args.name,
      "--database",
      args.databaseName,
      "--org-id",
      orgId,
      "--output",
      "json"
    ],
    { cwd }
  );
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `neonctl projects create failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || "no output"}`
    };
  }
  const parsed = parseJson(result.stdout);
  if (!parsed) {
    return {
      ok: false,
      message: `neonctl projects create returned non-JSON stdout: ${result.stdout.slice(0, 300)}`
    };
  }
  const projectId = findProjectIdStrict(parsed);
  if (!projectId) {
    return {
      ok: false,
      message: `neonctl projects create JSON had no project.id field. raw=${result.stdout.slice(0, 500)}`
    };
  }
  // neonctl create already returns a connection URI in the same response, so
  // skip the separate connection-string call that otherwise races propagation.
  const connectionUri = extractConnectionUriFromCreate(parsed);
  return {
    ok: true,
    message: `Created Neon project ${projectId}.`,
    data: { projectId, databaseName: args.databaseName, connectionUri }
  };
}

function extractConnectionUriFromCreate(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  const uris = record.connection_uris;
  if (Array.isArray(uris)) {
    for (const entry of uris) {
      if (entry && typeof entry === "object") {
        const uri = (entry as Record<string, unknown>).connection_uri;
        if (typeof uri === "string" && uri.startsWith("postgres")) return uri;
      }
    }
  }
  return undefined;
}

export async function neonConnectionString(
  run: ShellRunner,
  cwd: string,
  args: { projectId: string; branch?: string; databaseName: string; pooled: boolean }
): Promise<ToolResult> {
  const cmdArgs = ["connection-string"];
  if (args.branch) cmdArgs.push(args.branch);
  cmdArgs.push("--project-id", args.projectId, "--database-name", args.databaseName);
  if (args.pooled) cmdArgs.push("--pooled");

  let result = await run("neonctl", cmdArgs, { cwd });
  // Neon needs time to propagate after project create; "not authorized" and
  // "internal error" responses both go away after ~10–20s. Retry generously.
  const transient = (r: typeof result) =>
    r.exitCode !== 0 || /not authorized|internal error/i.test(`${r.stderr}\n${r.stdout}`);
  for (let attempt = 1; transient(result) && attempt <= 10; attempt += 1) {
    await delay(3000);
    result = await run("neonctl", cmdArgs, { cwd });
  }
  if (result.exitCode !== 0 && args.branch) {
    result = await run(
      "neonctl",
      ["connection-string", "--project-id", args.projectId, "--database-name", args.databaseName, ...(args.pooled ? ["--pooled"] : [])],
      { cwd }
    );
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `Could not fetch Neon connection string: ${result.stderr.trim() || result.stdout.trim()}`
    };
  }
  const value = extractConnectionString(result.stdout);
  if (!value) {
    return { ok: false, message: "Neon returned no postgres:// URL in the connection-string output." };
  }
  return {
    ok: true,
    message: "Fetched Neon connection string.",
    data: { connectionString: value }
  };
}

export function neonDashboardUrl(projectId: string): string {
  return `https://console.neon.tech/app/projects/${projectId}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function normalizeProjects(value: unknown): NeonProjectSummary[] {
  const candidates = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.values(value).find((nested) => Array.isArray(nested))
      : [];
  if (!Array.isArray(candidates)) return [];
  return candidates
    .map((candidate) => {
      if (!candidate || typeof candidate !== "object") return undefined;
      const project = candidate as Record<string, unknown>;
      const id = typeof project.id === "string" ? project.id : typeof project.project_id === "string" ? project.project_id : undefined;
      const name = typeof project.name === "string" ? project.name : id;
      return id && name ? { id, name } : undefined;
    })
    .filter((p): p is NeonProjectSummary => Boolean(p));
}

/**
 * Walks a parsed JSON tree looking for a Neon project id. Only accepts ids
 * under a `project` / `projects[]` container or a `project_id` field — never
 * bare `id` fields, because org objects also have `id` that looks similar.
 */
function findProjectIdStrict(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findProjectIdStrict(item);
      if (found) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.project_id === "string" && !record.project_id.startsWith("org-")) return record.project_id;
  if (record.project && typeof record.project === "object") {
    const proj = record.project as Record<string, unknown>;
    if (typeof proj.id === "string" && !proj.id.startsWith("org-")) return proj.id;
  }
  if (Array.isArray(record.projects)) {
    for (const p of record.projects) {
      if (p && typeof p === "object") {
        const id = (p as Record<string, unknown>).id;
        if (typeof id === "string" && !id.startsWith("org-")) return id;
      }
    }
  }
  for (const nested of Object.values(record)) {
    const found = findProjectIdStrict(nested);
    if (found) return found;
  }
  return undefined;
}

function extractConnectionString(raw: string): string | undefined {
  const parsed = parseJson(raw);
  if (parsed && typeof parsed === "object") {
    const found = findConnectionString(parsed);
    if (found) return found;
  }
  const match = raw.match(/postgres(?:ql)?:\/\/[^\s"']+/);
  return match?.[0];
}

function findConnectionString(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findConnectionString(item);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (/connection.*(uri|string)|uri/i.test(key) && typeof nested === "string" && nested.startsWith("postgres")) {
      return nested;
    }
    const found = findConnectionString(nested);
    if (found) return found;
  }
  return undefined;
}
