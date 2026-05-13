import { commandExists, runCommand } from "./shell.js";
import type { ShellResult, ShellRunOptions, ShellRunner } from "./types.js";

export function checkNodeVersion(): { ok: boolean; version: string; detail: string } {
  const version = process.versions.node;
  const major = Number(version.split(".")[0]);
  const ok = Number.isFinite(major) && major >= 20;
  return {
    ok,
    version,
    detail: ok ? `Node ${version}` : `Node ${version} is below the required v20. Upgrade Node to continue.`
  };
}

const cliCache = new Map<string, { mode: "path" | "npx" }>();

/**
 * Returns a ShellRunner bound to a provider CLI. Prefers the binary on PATH;
 * falls back to `npx --yes -p <pkg> <bin>` so vibecoders don't need to pre-install.
 */
export async function ensureCli(bin: string, pkg: string = bin): Promise<ShellRunner> {
  let mode = cliCache.get(bin)?.mode;
  if (!mode) {
    mode = (await commandExists(bin)) ? "path" : "npx";
    cliCache.set(bin, { mode });
  }

  return (command: string, args: string[], opts?: ShellRunOptions): Promise<ShellResult> => {
    if (command !== bin) {
      return runCommand(command, args, opts);
    }
    if (mode === "path") {
      return runCommand(bin, args, opts);
    }
    return runCommand("npx", ["--yes", "-p", pkg, bin, ...args], opts);
  };
}

export async function cliReachable(bin: string, pkg: string = bin): Promise<{ ok: boolean; mode: "path" | "npx" | "missing"; detail: string }> {
  if (await commandExists(bin)) {
    return { ok: true, mode: "path", detail: `${bin} is installed on PATH.` };
  }
  // Check if npx can resolve the package; we don't actually invoke it here to
  // avoid network calls during doctor. We just note it will be auto-fetched.
  return {
    ok: true,
    mode: "npx",
    detail: `${bin} not on PATH; will auto-run via \`npx --yes -p ${pkg} ${bin}\` on first use.`
  };
}
