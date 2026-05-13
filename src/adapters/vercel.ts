import path from "node:path";
import type { ShellRunner, ToolResult } from "../types.js";
import { readJsonFile, pathExists } from "../fs.js";

export async function vercelWhoami(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("vercel", ["whoami"], { cwd });
  if (result.exitCode === 0) {
    return { ok: true, message: `Logged in as ${result.stdout.trim()}.`, data: { user: result.stdout.trim() } };
  }
  return { ok: false, message: "Vercel CLI is not authenticated." };
}

export async function vercelLogin(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("vercel", ["login"], { cwd, inheritStdio: true });
  if (result.exitCode === 0) {
    return { ok: true, message: "Vercel login completed." };
  }
  return { ok: false, message: `Vercel login failed with exit code ${result.exitCode}.` };
}

export async function vercelLink(run: ShellRunner, cwd: string): Promise<ToolResult> {
  const result = await run("vercel", ["link"], { cwd, inheritStdio: true });
  if (result.exitCode !== 0) {
    return { ok: false, message: `vercel link failed with exit code ${result.exitCode}.` };
  }
  const info = await vercelProjectInfo(cwd);
  if (!info.ok) return info;
  return { ok: true, message: "Vercel project linked.", data: info.data };
}

export async function vercelProjectInfo(cwd: string): Promise<ToolResult> {
  const projectPath = path.join(cwd, ".vercel", "project.json");
  const json = await readJsonFile<{ projectId?: string; orgId?: string }>(projectPath);
  if (!json?.projectId) {
    return { ok: false, message: "No .vercel/project.json found. Run vercel_link first." };
  }
  return {
    ok: true,
    message: `Linked to Vercel project ${json.projectId}.`,
    data: { projectId: json.projectId, orgId: json.orgId }
  };
}

export async function hasVercelLink(cwd: string): Promise<boolean> {
  return pathExists(path.join(cwd, ".vercel", "project.json"));
}

export async function vercelSetEnv(
  run: ShellRunner,
  cwd: string,
  args: { key: string; target: "preview" | "production" | "development"; value: string }
): Promise<ToolResult> {
  // Remove any existing value so add is idempotent. `vercel env rm` errors if
  // not present; we ignore that exit code.
  await run("vercel", ["env", "rm", args.key, args.target, "--yes"], { cwd });
  const result = await run("vercel", ["env", "add", args.key, args.target], {
    cwd,
    input: `${args.value}\n`
  });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `Failed to set ${args.key}@${args.target}: ${result.stderr.trim() || result.stdout.trim()}`
    };
  }
  return { ok: true, message: `Set ${args.key}@${args.target}.` };
}

export async function vercelDeploy(
  run: ShellRunner,
  cwd: string,
  opts: { production: boolean }
): Promise<ToolResult> {
  const args = ["deploy", "--yes"];
  if (opts.production) args.push("--prod");
  const result = await run("vercel", args, { cwd });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `vercel deploy failed: ${result.stderr.trim() || result.stdout.trim()}`
    };
  }
  const url = extractDeploymentUrl(result.stdout) ?? extractDeploymentUrl(result.stderr);
  const inspector = extractInspectorUrl(result.stdout) ?? extractInspectorUrl(result.stderr);
  return {
    ok: true,
    message: url ? `Deployed: ${url}` : "Deploy command completed.",
    data: { url, inspector, production: opts.production }
  };
}

export async function vercelDashboardUrl(projectId: string, orgId?: string): Promise<string> {
  if (orgId?.startsWith("team_")) {
    return `https://vercel.com/dashboard/projects/${projectId}`;
  }
  return `https://vercel.com/dashboard/projects/${projectId}`;
}

function extractDeploymentUrl(text: string): string | undefined {
  const match = text.match(/https:\/\/[^\s]+\.vercel\.app\b/);
  return match?.[0];
}

function extractInspectorUrl(text: string): string | undefined {
  const match = text.match(/https:\/\/vercel\.com\/[^\s]+/);
  return match?.[0];
}
