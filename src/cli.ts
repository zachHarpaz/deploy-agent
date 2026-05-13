#!/usr/bin/env node
import { Command } from "commander";
import path from "node:path";
import { discoverProject } from "./discovery.js";
import { runDoctor } from "./adapters/doctor.js";
import { runDeployAgent } from "./agent.js";
import { ensureCli, checkNodeVersion } from "./bootstrap.js";
import { SecretStore } from "./secrets.js";
import { printDoctor, printTerminalSummary, writeReport } from "./report.js";

const program = new Command();

program
  .name("deploy-agent")
  .description("Agentic CLI that researches a local app and deploys it to Vercel + Neon.")
  .version("0.2.0")
  .option("--cwd <path>", "Project directory", process.cwd());

program
  .command("deploy")
  .description("Research the project, provision services, and deploy.")
  .argument("[goal...]", "Optional deployment goal for the agent (e.g. 'deploy to production').")
  .option("--cwd <path>", "Project directory")
  .option("--model <model>", "OpenAI model override (default gpt-4.1).")
  .option("--yes", "Auto-approve non-production/non-destructive risks.", false)
  .option("--production", "Hint the agent that production deploy is requested.", false)
  .option("--reveal", "Reveal secret values in the terminal summary.", false)
  .option("--verbose", "Log every tool call and truncated result.", false)
  .action(
    async (
      goal: string[],
      options: {
        cwd?: string;
        model?: string;
        yes: boolean;
        production: boolean;
        reveal: boolean;
        verbose: boolean;
      }
    ) => {
      const root = resolveCwd(options.cwd);
      const node = checkNodeVersion();
      if (!node.ok) {
        console.error(node.detail);
        process.exitCode = 1;
        return;
      }

      const discovery = await discoverProject(root);
      if (discovery.unsupported) {
        console.error(`deploy-agent v1 cannot deploy this project: ${discovery.unsupported.reason}`);
        process.exitCode = 1;
        return;
      }

      console.log(`deploy-agent: ${discovery.framework} @ ${root}`);
      if (discovery.database.needed) {
        console.log(`  database: ${discovery.database.orm ?? "detected"} → Neon (${discovery.database.envKey})`);
      }
      if (discovery.warnings.length > 0) {
        for (const w of discovery.warnings) console.warn(`  warn: ${w}`);
      }
      console.log("");

      const vercelRun = await ensureCli("vercel");
      const neonRun = await ensureCli("neonctl");
      const secrets = new SecretStore();

      const userIntent = [
        goal.join(" ").trim(),
        options.production ? "The user explicitly requested a PRODUCTION deployment." : "Default to a PREVIEW deployment unless the user asks for production."
      ]
        .filter(Boolean)
        .join(" ");

      const report = await runDeployAgent({
        root,
        discovery,
        vercelRun,
        neonRun,
        secrets,
        model: options.model,
        userIntent,
        autoApprove: options.yes,
        verbose: options.verbose
      });

      if (!report) {
        console.error("");
        console.error("Agent did not produce a final report. No report written.");
        process.exitCode = 1;
        return;
      }

      await writeReport({ root, report, secrets });
      printTerminalSummary(report, options.reveal, secrets);
      if (!report.success) process.exitCode = 1;
    }
  );

program
  .command("doctor")
  .description("Check local environment and provider auth state (no mutations).")
  .option("--cwd <path>", "Project directory")
  .option("--json", "Print machine-readable JSON.", false)
  .action(async (options: { cwd?: string; json: boolean }) => {
    const root = resolveCwd(options.cwd);
    const checks = await runDoctor(root);
    if (options.json) {
      console.log(JSON.stringify(checks, null, 2));
    } else {
      printDoctor(checks);
    }
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
  });

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`deploy-agent failed: ${message}`);
  process.exitCode = 1;
});

function resolveCwd(commandCwd?: string): string {
  const cwd = commandCwd ?? program.opts<{ cwd: string }>().cwd;
  return path.resolve(cwd);
}
