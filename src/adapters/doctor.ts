import { checkNodeVersion, cliReachable, ensureCli } from "../bootstrap.js";
import { vercelWhoami } from "./vercel.js";
import { neonWhoami } from "./neon.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export async function runDoctor(root: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  const node = checkNodeVersion();
  checks.push({ name: "node-version", ok: node.ok, detail: node.detail });

  checks.push({
    name: "openai-api-key",
    ok: Boolean(process.env.OPENAI_API_KEY),
    detail: process.env.OPENAI_API_KEY
      ? "OPENAI_API_KEY is set."
      : "Set OPENAI_API_KEY (required for the deployment agent)."
  });

  const vercel = await cliReachable("vercel", "vercel");
  checks.push({ name: "vercel-cli", ok: vercel.ok, detail: vercel.detail });

  const neon = await cliReachable("neonctl", "neonctl");
  checks.push({ name: "neon-cli", ok: neon.ok, detail: neon.detail });

  const vercelRun = await ensureCli("vercel");
  const vercelAuth = await vercelWhoami(vercelRun, root);
  checks.push({
    name: "vercel-auth",
    ok: vercelAuth.ok,
    detail: vercelAuth.ok ? vercelAuth.message : "Not logged in. `deploy-agent deploy` will open a browser login."
  });

  const neonRun = await ensureCli("neonctl");
  const neonAuth = await neonWhoami(neonRun, root);
  checks.push({
    name: "neon-auth",
    ok: neonAuth.ok,
    detail: neonAuth.ok ? neonAuth.message : "Not logged in. `deploy-agent deploy` will open a browser login."
  });

  return checks;
}
