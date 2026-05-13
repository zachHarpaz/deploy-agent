import path from "node:path";
import { pathExists } from "../fs.js";
import { runCommand } from "../shell.js";
import type { ShellRunner, ToolResult } from "../types.js";

export async function runInstall(
  run: ShellRunner,
  cwd: string,
  installCommand: string
): Promise<ToolResult> {
  if (await pathExists(path.join(cwd, "node_modules"))) {
    return { ok: true, message: "Dependencies already installed." };
  }
  const parts = installCommand.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, message: "No install command configured." };
  }
  const [cmd, ...args] = parts;
  const result = await run(cmd, args, { cwd });
  if (result.exitCode !== 0) {
    return { ok: false, message: `${installCommand} failed: ${result.stderr.trim() || result.stdout.trim()}` };
  }
  return { ok: true, message: `Installed dependencies with ${installCommand}.` };
}

export async function runMigrations(
  cwd: string,
  opts: { command: string; envKey: string; connectionString: string }
): Promise<ToolResult> {
  const parts = opts.command.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, message: "No migration command configured." };
  }
  const [cmd, ...args] = parts;
  const result = await runCommand(cmd, args, {
    cwd,
    env: { [opts.envKey]: opts.connectionString }
  });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      message: `Migration failed (${opts.command}): ${result.stderr.trim() || result.stdout.trim()}`
    };
  }
  return { ok: true, message: `Migration applied: ${opts.command}.` };
}
