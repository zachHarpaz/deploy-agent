import { spawn } from "node:child_process";
import type { ShellResult, ShellRunOptions } from "./types.js";

export function commandExists(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, ["--version"], { stdio: "ignore", shell: false });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0 || code === 1));
  });
}

export function runCommand(
  command: string,
  args: string[],
  options: ShellRunOptions = {}
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: options.inheritStdio ? "inherit" : ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;

    if (!options.inheritStdio) {
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
    }

    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      resolve({
        command: [command, ...args].join(" "),
        exitCode: 127,
        stdout,
        stderr: stderr || error.message
      });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        command: [command, ...args].join(" "),
        exitCode: code ?? 1,
        stdout,
        stderr
      });
    });

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
      }, options.timeoutMs);
    }

    if (!options.inheritStdio) {
      if (options.input) {
        child.stdin?.write(options.input);
      }
      child.stdin?.end();
    }
  });
}
