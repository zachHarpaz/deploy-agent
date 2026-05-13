import path from "node:path";
import { pathExists, readTextFile, writeTextFile } from "./fs.js";
import type { FinishReport } from "./types.js";
import type { SecretStore } from "./secrets.js";

export interface WriteReportArgs {
  root: string;
  report: FinishReport;
  secrets: SecretStore;
}

export async function writeReport(args: WriteReportArgs): Promise<{ reportPath: string; secretsPath: string }> {
  const dir = path.join(args.root, ".deployapp");
  const reportPath = path.join(dir, "report.json");
  const secretsPath = path.join(dir, "secrets.env");

  await writeTextFile(reportPath, JSON.stringify(args.report, null, 2) + "\n");

  const secretLines = args.secrets
    .list()
    .map((entry) => `${entry.envKey}=${entry.value}`)
    .sort();
  if (secretLines.length > 0) {
    await writeTextFile(secretsPath, secretLines.join("\n") + "\n");
  }

  await ensureGitignoreEntry(args.root, ".deployapp/");

  return { reportPath, secretsPath };
}

async function ensureGitignoreEntry(root: string, entry: string): Promise<void> {
  const gitignorePath = path.join(root, ".gitignore");
  const existing = (await readTextFile(gitignorePath)) ?? "";
  const lines = existing.split(/\r?\n/);
  if (lines.some((line) => line.trim() === entry || line.trim() === entry.replace(/\/$/, ""))) {
    return;
  }
  const needsNewline = existing.length > 0 && !existing.endsWith("\n");
  const next = existing + (needsNewline ? "\n" : "") + entry + "\n";
  await writeTextFile(gitignorePath, next);
}

export function printTerminalSummary(report: FinishReport, reveal: boolean, secrets: SecretStore): void {
  const bar = "─".repeat(60);
  console.log("");
  console.log(bar);
  if (report.success) {
    console.log("✓ Deployment complete");
  } else {
    console.log("✗ Deployment did not complete");
  }
  console.log(bar);
  if (report.summary) {
    console.log(report.summary);
    console.log("");
  }
  if (report.urls.preview) console.log(`  Preview:     ${report.urls.preview}`);
  if (report.urls.production) console.log(`  Production:  ${report.urls.production}`);
  if (report.urls.dashboard) console.log(`  Vercel:      ${report.urls.dashboard}`);
  if (report.urls.inspector) console.log(`  Inspector:   ${report.urls.inspector}`);
  if (report.neonProjectId) {
    console.log(`  Neon:        ${report.neonProjectId}`);
  }
  if (report.envVars.length > 0) {
    console.log("");
    console.log("  Environment variables configured on Vercel:");
    for (const key of report.envVars) {
      const stored = secrets.byEnvKey(key);
      if (stored && reveal) {
        console.log(`    - ${key} = ${stored.value}`);
      } else if (stored) {
        console.log(`    - ${key} = ${maskSecret(stored.value)}`);
      } else {
        console.log(`    - ${key}`);
      }
    }
  }
  if (report.warnings.length > 0) {
    console.log("");
    console.log("  Warnings:");
    for (const warning of report.warnings) {
      console.log(`    - ${warning}`);
    }
  }
  console.log("");
  console.log(`  Report:  .deployapp/report.json`);
  if (secrets.list().length > 0) {
    console.log(`  Secrets: .deployapp/secrets.env (gitignored)`);
  }
  console.log(bar);
}

function maskSecret(value: string): string {
  if (value.length <= 8) return "********";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function printDoctor(checks: { name: string; ok: boolean; detail: string }[]): void {
  for (const check of checks) {
    const marker = check.ok ? "✓" : "✗";
    console.log(`${marker} ${check.name}: ${check.detail}`);
  }
}

export async function hasReport(root: string): Promise<boolean> {
  return pathExists(path.join(root, ".deployapp", "report.json"));
}
