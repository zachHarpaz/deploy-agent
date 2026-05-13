import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { z } from "zod";
import type { ProjectDiscovery, ShellRunner, ToolResult, FinishReport } from "./types.js";
import type { SecretStore } from "./secrets.js";
import { listFilesRecursive, readJsonFile, readTextFile } from "./fs.js";
import {
  hasVercelLink,
  vercelDeploy,
  vercelDashboardUrl,
  vercelLink,
  vercelLogin,
  vercelProjectInfo,
  vercelSetEnv,
  vercelWhoami
} from "./adapters/vercel.js";
import {
  neonConnectionString,
  neonCreateProject,
  neonDashboardUrl,
  neonListProjects,
  neonLogin,
  neonWhoami
} from "./adapters/neon.js";
import { runInstall, runMigrations } from "./adapters/migration.js";

export interface ToolContext {
  root: string;
  discovery: ProjectDiscovery;
  vercelRun: ShellRunner;
  neonRun: ShellRunner;
  secrets: SecretStore;
  /** Set when finish is called so the agent loop can stop. */
  finalReport?: FinishReport;
  /** True when --yes is passed; skip confirm prompts for non-destructive actions. */
  autoApprove: boolean;
}

type HandlerFn = (args: unknown, ctx: ToolContext) => Promise<ToolResult>;

interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  parameters: Record<string, unknown>;
  handler: HandlerFn;
}

const envTargetSchema = z.enum(["preview", "production", "development"]);

const toolDefs: ToolDef[] = [
  {
    name: "get_discovery",
    description: "Return the deterministic project discovery: framework, package manager, env keys, database indicators, migrations, warnings, and unsupported-stack messages. Call first to understand the project.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      return { ok: true, message: "Project discovery.", data: { discovery: ctx.discovery } };
    }
  },
  {
    name: "list_files",
    description: "List project file paths relative to the project root (node_modules/dist/.next excluded). Optionally filter by substring.",
    schema: z.object({ contains: z.string().optional() }).strict(),
    parameters: {
      type: "object",
      properties: { contains: { type: "string", description: "Only include paths containing this substring." } },
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ contains: z.string().optional() }));
      const files = (await listFilesRecursive(ctx.root, { maxDepth: 5 }))
        .map((f) => path.relative(ctx.root, f))
        .filter((f) => !args.contains || f.includes(args.contains))
        .slice(0, 300);
      return { ok: true, message: `${files.length} file(s) listed.`, data: { files } };
    }
  },
  {
    name: "read_file",
    description: "Read a file relative to the project root (truncated to maxBytes). Use for package.json, prisma/schema.prisma, vercel.json, etc. Never call on node_modules.",
    schema: z.object({ path: z.string(), maxBytes: z.number().int().positive().max(20_000).optional() }).strict(),
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative path." },
        maxBytes: { type: "integer", description: "Truncate content to this many bytes (default 4096).", minimum: 1, maximum: 20000 }
      },
      required: ["path"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ path: z.string(), maxBytes: z.number().optional() }));
      const normalized = path.normalize(args.path);
      if (normalized.startsWith("..") || path.isAbsolute(normalized)) {
        return { ok: false, message: "Path must be project-relative." };
      }
      const content = await readTextFile(path.join(ctx.root, normalized));
      if (content === undefined) return { ok: false, message: `File not found: ${normalized}` };
      const max = args.maxBytes ?? 4096;
      return {
        ok: true,
        message: `Read ${normalized}.`,
        data: { path: normalized, content: content.slice(0, max), truncated: content.length > max }
      };
    }
  },
  {
    name: "read_package_json",
    description: "Return the parsed package.json (or null if missing).",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      const json = await readJsonFile(path.join(ctx.root, "package.json"));
      return { ok: true, message: json ? "package.json read." : "No package.json.", data: { packageJson: json ?? null } };
    }
  },
  {
    name: "read_env_files",
    description: "Read all .env* files. Returns the keys present plus a secretRef for each discovered value, which can be passed to vercel_set_env. Raw values are NEVER returned.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      const files = (await listFilesRecursive(ctx.root, { maxDepth: 3 }))
        .map((f) => path.relative(ctx.root, f))
        .filter((f) => {
          const name = path.basename(f);
          return name === ".env" || (name.startsWith(".env.") && !name.endsWith(".example"));
        });
      const entries: Array<{ path: string; keys: string[]; secretRefs: Record<string, string> }> = [];
      for (const rel of files) {
        const content = (await readTextFile(path.join(ctx.root, rel))) ?? "";
        const parsed = parseDotenv(content);
        const secretRefs: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          const ref = ctx.secrets.put(k, v, rel);
          secretRefs[k] = ref;
        }
        entries.push({ path: rel, keys: Object.keys(parsed).sort(), secretRefs });
      }
      return { ok: true, message: `Read ${entries.length} env file(s).`, data: { envFiles: entries } };
    }
  },
  {
    name: "vercel_whoami",
    description: "Check whether the Vercel CLI is logged in. Returns user info or ok:false if not authed.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => vercelWhoami(ctx.vercelRun, ctx.root)
  },
  {
    name: "vercel_login",
    description: "Open a browser to log the user into Vercel. Only call if vercel_whoami returned ok:false. This blocks until the user finishes the browser flow.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => vercelLogin(ctx.vercelRun, ctx.root)
  },
  {
    name: "vercel_link",
    description: "Run `vercel link` interactively to bind this directory to a Vercel project. Required before vercel_set_env and vercel_deploy on a new project. Writes .vercel/project.json.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => vercelLink(ctx.vercelRun, ctx.root)
  },
  {
    name: "vercel_project_info",
    description: "Return the projectId and orgId from .vercel/project.json. Returns ok:false if the directory is not linked yet.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      if (!(await hasVercelLink(ctx.root))) {
        return { ok: false, message: "Not linked. Call vercel_link first." };
      }
      return vercelProjectInfo(ctx.root);
    }
  },
  {
    name: "vercel_set_env",
    description: "Set a Vercel environment variable (idempotent: removes existing then adds). Pass EITHER secretRef (for values stored by read_env_files or neon_connection_string) OR value (plaintext non-secret).",
    schema: z
      .object({
        key: z.string(),
        target: envTargetSchema,
        secretRef: z.string().optional(),
        value: z.string().optional()
      })
      .strict(),
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Env var name, e.g. DATABASE_URL." },
        target: { type: "string", enum: ["preview", "production", "development"] },
        secretRef: { type: "string", description: "A secret reference previously returned by another tool (e.g. secret:DATABASE_URL)." },
        value: { type: "string", description: "Plaintext value. Use only for non-secret configuration." }
      },
      required: ["key", "target"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ key: z.string(), target: envTargetSchema, secretRef: z.string().optional(), value: z.string().optional() }));
      let value = args.value;
      if (args.secretRef) {
        const entry = ctx.secrets.get(args.secretRef);
        if (!entry) return { ok: false, message: `Unknown secretRef: ${args.secretRef}` };
        value = entry.value;
      }
      if (value === undefined) return { ok: false, message: "Must provide secretRef or value." };
      return vercelSetEnv(ctx.vercelRun, ctx.root, { key: args.key, target: args.target, value });
    }
  },
  {
    name: "vercel_deploy",
    description: "Deploy the project. Pass production:false first for a preview, then production:true only if the user asked. Returns the deployment URL.",
    schema: z.object({ production: z.boolean() }).strict(),
    parameters: {
      type: "object",
      properties: { production: { type: "boolean", description: "true for prod, false for preview." } },
      required: ["production"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ production: z.boolean() }));
      return vercelDeploy(ctx.vercelRun, ctx.root, { production: args.production });
    }
  },
  {
    name: "neon_whoami",
    description: "Check whether the Neon CLI is logged in.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => neonWhoami(ctx.neonRun, ctx.root)
  },
  {
    name: "neon_login",
    description: "Open a browser for Neon OAuth. Only call if neon_whoami returned ok:false.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => neonLogin(ctx.neonRun, ctx.root)
  },
  {
    name: "neon_list_projects",
    description: "List existing Neon projects in the user's default org.",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => neonListProjects(ctx.neonRun, ctx.root)
  },
  {
    name: "neon_create_project",
    description: "Create a new Neon Postgres project. Billable — confirm() first. On success the response includes a secretRef for DATABASE_URL already stored; you do NOT need to call neon_connection_string after this.",
    schema: z.object({ name: z.string(), databaseName: z.string() }).strict(),
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Project display name, usually the app name." },
        databaseName: { type: "string", description: "Initial database name, e.g. app_db." }
      },
      required: ["name", "databaseName"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ name: z.string(), databaseName: z.string() }));
      const result = await neonCreateProject(ctx.neonRun, ctx.root, args);
      if (!result.ok) return result;
      const uri = result.data?.connectionUri as string | undefined;
      if (uri) {
        const ref = ctx.secrets.put("DATABASE_URL", uri, `neon:${result.data?.projectId}`);
        return {
          ok: true,
          message: `${result.message} Connection string stored as ${ref}.`,
          data: { ...result.data, secretRef: ref, envKey: "DATABASE_URL" }
        };
      }
      return result;
    }
  },
  {
    name: "neon_connection_string",
    description: "Fetch a Postgres connection string for a Neon project and store it in the secret store. Returns a secretRef (never the raw URL). Use the secretRef in vercel_set_env and run_migrations.",
    schema: z
      .object({
        projectId: z.string(),
        databaseName: z.string(),
        branch: z.string().optional(),
        pooled: z.boolean().default(true),
        envKey: z.string().default("DATABASE_URL")
      })
      .strict(),
    parameters: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        databaseName: { type: "string" },
        branch: { type: "string", description: "Optional branch name (e.g. main, production)." },
        pooled: { type: "boolean", description: "Use connection pooling (default true)." },
        envKey: { type: "string", description: "Env var name the connection string maps to (default DATABASE_URL)." }
      },
      required: ["projectId", "databaseName"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(
        rawArgs,
        z.object({
          projectId: z.string(),
          databaseName: z.string(),
          branch: z.string().optional(),
          pooled: z.boolean().optional(),
          envKey: z.string().optional()
        })
      );
      const envKey = args.envKey ?? "DATABASE_URL";
      // If neon_create_project already stashed this secret, reuse it — saves a
      // CLI round trip and sidesteps Neon's post-create propagation window.
      const cached = ctx.secrets.byEnvKey(envKey);
      if (cached && cached.source.startsWith(`neon:${args.projectId}`)) {
        return {
          ok: true,
          message: `Reusing connection string from neon_create_project (${cached.ref}).`,
          data: { secretRef: cached.ref, envKey, projectId: args.projectId, databaseName: args.databaseName, cached: true }
        };
      }
      const result = await neonConnectionString(ctx.neonRun, ctx.root, {
        projectId: args.projectId,
        databaseName: args.databaseName,
        branch: args.branch,
        pooled: args.pooled ?? true
      });
      if (!result.ok) return result;
      const ref = ctx.secrets.put(envKey, result.data!.connectionString as string, `neon:${args.projectId}`);
      return {
        ok: true,
        message: `Stored Neon connection string as ${ref}.`,
        data: { secretRef: ref, envKey, projectId: args.projectId, databaseName: args.databaseName }
      };
    }
  },
  {
    name: "run_install",
    description: "Install project dependencies using the detected package manager (skipped if node_modules already exists).",
    schema: z.object({}).strict(),
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => runInstall(ctx.vercelRun, ctx.root, ctx.discovery.installCommand)
  },
  {
    name: "run_migrations",
    description: "Run a migration command (e.g. `npx prisma migrate deploy`). The secretRef's value is injected as the given envKey. node_modules must already be installed.",
    schema: z
      .object({ command: z.string(), envKey: z.string(), secretRef: z.string() })
      .strict(),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell-style command, e.g. `npx prisma migrate deploy`." },
        envKey: { type: "string", description: "Env var name to bind the connection string to." },
        secretRef: { type: "string", description: "secretRef from neon_connection_string." }
      },
      required: ["command", "envKey", "secretRef"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ command: z.string(), envKey: z.string(), secretRef: z.string() }));
      const stored = ctx.secrets.get(args.secretRef);
      if (!stored) return { ok: false, message: `Unknown secretRef: ${args.secretRef}` };
      return runMigrations(ctx.root, {
        command: args.command,
        envKey: args.envKey,
        connectionString: stored.value
      });
    }
  },
  {
    name: "ask_user",
    description: "Ask the user a free-text question. Use sparingly: only when a wrong assumption would create resources or push env vars.",
    schema: z.object({ question: z.string(), default: z.string().optional() }).strict(),
    parameters: {
      type: "object",
      properties: {
        question: { type: "string" },
        default: { type: "string", description: "Default answer if the user hits enter." }
      },
      required: ["question"],
      additionalProperties: false
    },
    handler: async (rawArgs) => {
      const args = parseArgs(rawArgs, z.object({ question: z.string(), default: z.string().optional() }));
      const rl = readline.createInterface({ input, output });
      try {
        const suffix = args.default ? ` [${args.default}]` : "";
        const answer = await rl.question(`${args.question}${suffix}: `);
        const value = answer.trim() || args.default || "";
        return { ok: true, message: "User responded.", data: { answer: value } };
      } finally {
        rl.close();
      }
    }
  },
  {
    name: "confirm",
    description: "Ask the user to confirm a risky action (billable / deploys to prod / schema mutation). Returns {confirmed:true} if they type y. Skipped when --yes was passed for non-prod risks.",
    schema: z.object({ action: z.string(), risk: z.enum(["billable", "production", "schema_mutation", "env_mutation", "destructive"]) }).strict(),
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "Short human-readable description of what will happen." },
        risk: { type: "string", enum: ["billable", "production", "schema_mutation", "env_mutation", "destructive"] }
      },
      required: ["action", "risk"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ action: z.string(), risk: z.string() }));
      if (ctx.autoApprove && args.risk !== "production" && args.risk !== "destructive") {
        return { ok: true, message: "Auto-approved.", data: { confirmed: true, auto: true } };
      }
      const rl = readline.createInterface({ input, output });
      try {
        const answer = await rl.question(`[${args.risk}] ${args.action} — proceed? (y/N): `);
        const confirmed = /^y(es)?$/i.test(answer.trim());
        return { ok: true, message: confirmed ? "User confirmed." : "User declined.", data: { confirmed } };
      } finally {
        rl.close();
      }
    }
  },
  {
    name: "smoke_test",
    description: "Hit the deployment with authenticated requests (`vercel curl`) to verify the app actually works. Call this AFTER vercel_deploy and BEFORE finish. Pass paths you want to check (at minimum '/' and '/api/health' if the app has one; add DB-backed routes like '/api/todos' if discovery showed them). Each result is classified: ok (2xx), protected (401/403 — Vercel Deployment Protection, not a real failure), server_error (5xx — code bug), client_error, unreachable. Report anything non-ok in the finish() warnings.",
    schema: z.object({ url: z.string(), paths: z.array(z.string()).min(1) }).strict(),
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Base deployment URL returned by vercel_deploy." },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Paths to GET, e.g. ['/', '/api/health', '/api/todos']."
        }
      },
      required: ["url", "paths"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs, z.object({ url: z.string(), paths: z.array(z.string()).min(1) }));
      const base = args.url.replace(/\/$/, "");
      const results: Array<{ path: string; status: number; classification: string; snippet?: string }> = [];
      for (const p of args.paths) {
        const full = `${base}${p.startsWith("/") ? p : `/${p}`}`;
        const out = await ctx.vercelRun("vercel", ["curl", "-si", full], { cwd: ctx.root });
        if (out.exitCode !== 0) {
          results.push({
            path: p,
            status: 0,
            classification: "unreachable",
            snippet: (out.stderr || out.stdout).slice(0, 200)
          });
          continue;
        }
        const status = parseStatus(out.stdout);
        const body = extractBody(out.stdout).slice(0, 200);
        results.push({ path: p, status, classification: classifyStatus(status), snippet: body });
      }
      const summary = results
        .map((r) => `${r.path}=${r.status || "??"} (${r.classification})`)
        .join(", ");
      return { ok: true, message: `Smoke test: ${summary}`, data: { results } };
    }
  },
  {
    name: "finish",
    description: "Terminate the deployment loop and record the final report. Call this exactly once at the end, whether the deployment succeeded or not. Include all provisioned URLs, env var keys, and the Neon project id if one was created.",
    schema: z
      .object({
        success: z.boolean(),
        summary: z.string(),
        previewUrl: z.string().optional(),
        productionUrl: z.string().optional(),
        inspectorUrl: z.string().optional(),
        envVars: z.array(z.string()),
        neonProjectId: z.string().optional(),
        neonDatabaseName: z.string().optional(),
        warnings: z.array(z.string())
      })
      .strict(),
    parameters: {
      type: "object",
      properties: {
        success: { type: "boolean" },
        summary: { type: "string", description: "1-3 sentence plain-English summary for the user." },
        previewUrl: { type: "string" },
        productionUrl: { type: "string" },
        inspectorUrl: { type: "string" },
        envVars: { type: "array", items: { type: "string" }, description: "Env var keys configured on Vercel." },
        neonProjectId: { type: "string" },
        neonDatabaseName: { type: "string" },
        warnings: { type: "array", items: { type: "string" } }
      },
      required: ["success", "summary", "envVars", "warnings"],
      additionalProperties: false
    },
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(
        rawArgs,
        z.object({
          success: z.boolean(),
          summary: z.string(),
          previewUrl: z.string().optional(),
          productionUrl: z.string().optional(),
          inspectorUrl: z.string().optional(),
          envVars: z.array(z.string()),
          neonProjectId: z.string().optional(),
          neonDatabaseName: z.string().optional(),
          warnings: z.array(z.string())
        })
      );
      const projectInfo = await vercelProjectInfo(ctx.root);
      const dashboard = projectInfo.ok && projectInfo.data?.projectId
        ? await vercelDashboardUrl(projectInfo.data.projectId as string, projectInfo.data.orgId as string | undefined)
        : undefined;
      const neonDashboard = args.neonProjectId ? neonDashboardUrl(args.neonProjectId) : undefined;
      ctx.finalReport = {
        success: args.success,
        summary: args.summary,
        urls: {
          preview: args.previewUrl,
          production: args.productionUrl,
          inspector: args.inspectorUrl,
          dashboard: neonDashboard ? `${dashboard ?? ""}${dashboard ? " | " : ""}${neonDashboard}` : dashboard
        },
        envVars: args.envVars,
        secretRefs: ctx.secrets.list().map((s) => s.ref),
        neonProjectId: args.neonProjectId,
        neonDatabaseName: args.neonDatabaseName,
        warnings: args.warnings
      };
      return { ok: true, message: "Recorded final report." };
    }
  }
];

export function getToolDefinitions() {
  return toolDefs.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: t.parameters
  }));
}

export async function dispatchTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const tool = toolDefs.find((t) => t.name === name);
  if (!tool) {
    return { ok: false, message: `Unknown tool: ${name}` };
  }
  try {
    return await tool.handler(rawArgs, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `Tool ${name} threw: ${message}` };
  }
}

function parseArgs<T extends z.ZodTypeAny>(raw: unknown, schema: T): z.infer<T> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(`Invalid tool arguments: ${parsed.error.message}`);
  }
  return parsed.data;
}

function parseStatus(raw: string): number {
  const firstLine = raw.split(/\r?\n/).find((line) => /^HTTP\//.test(line)) ?? "";
  const match = firstLine.match(/\s(\d{3})(\s|$)/);
  return match ? Number(match[1]) : 0;
}

function extractBody(raw: string): string {
  // Response ends headers with \r\n\r\n (or \n\n as fallback).
  const splitCrlf = raw.indexOf("\r\n\r\n");
  if (splitCrlf !== -1) return raw.slice(splitCrlf + 4);
  const splitLf = raw.indexOf("\n\n");
  if (splitLf !== -1) return raw.slice(splitLf + 2);
  return "";
}

function classifyStatus(status: number): string {
  if (status === 0) return "unreachable";
  if (status >= 200 && status < 300) return "ok";
  if (status === 401 || status === 403) return "protected";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "unexpected";
}

function parseDotenv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[match[1]] = value;
  }
  return result;
}
