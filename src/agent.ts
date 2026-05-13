import OpenAI from "openai";
import type { FinishReport, ProjectDiscovery, ShellRunner } from "./types.js";
import { dispatchTool, getToolDefinitions, type ToolContext } from "./tools.js";
import type { SecretStore } from "./secrets.js";

export interface RunAgentOptions {
  root: string;
  discovery: ProjectDiscovery;
  vercelRun: ShellRunner;
  neonRun: ShellRunner;
  secrets: SecretStore;
  model?: string;
  userIntent?: string;
  autoApprove: boolean;
  verbose: boolean;
  maxSteps?: number;
}

const SECRET_PATTERN = /(?:postgres(?:ql)?:\/\/[^\s"']+|sk-[A-Za-z0-9_\-]{10,})/g;

function redact(text: string): string {
  return text.replace(SECRET_PATTERN, "<redacted>");
}

function systemPrompt(): string {
  return [
    "You are deploy-agent, a deployment operator that provisions infrastructure and ships a local app to Vercel.",
    "",
    "Supported stack (narrow v1):",
    "- Frameworks: Next.js, Vite, Astro.",
    "- App host: Vercel (ONLY).",
    "- Database: Neon Postgres (ONLY).",
    "- Migrations: Prisma or Drizzle.",
    "- If the project uses Python, Go, Rust, Docker, or is a long-running Node server, call finish(success=false) with a clear warning and stop.",
    "",
    "Operating rules:",
    "1. Start by calling get_discovery. If discovery.unsupported is set, call finish(success=false) immediately with that reason.",
    "2. Check auth BEFORE acting: vercel_whoami / neon_whoami. If not authed, call vercel_login / neon_login (which blocks on a browser flow). Do not skip auth.",
    "3. If the project is not linked to a Vercel project (vercel_project_info returns ok:false), call vercel_link.",
    "4. For database-backed apps: call neon_list_projects first. If a reasonable match exists, ask_user which to use before creating. Only call neon_create_project after confirm() with risk=billable.",
    "5. After provisioning Neon, call neon_connection_string to get a secretRef. Push it to Vercel via vercel_set_env for each target the user needs (usually preview + production).",
    "6. Push other env keys from read_env_files using their secretRefs. Never call vercel_set_env with a raw secret value — always use secretRef.",
    "7. For migrations: call run_install, then run_migrations with the secretRef.",
    "8. Deploy with vercel_deploy({production:false}) first, and only production:true if the user explicitly asked for production.",
    "9. After vercel_deploy succeeds, ALWAYS call smoke_test with the deployment URL and a useful set of paths ('/', '/api/health' if it exists, and any DB-backed API routes you found during discovery like '/api/todos'). A 'protected' classification (401/403) means Vercel Deployment Protection is enabled — that's expected on previews and is NOT a failure; include a warning in finish() telling the user to either open the URL in a browser (where their Vercel SSO cookie works) or disable Deployment Protection in project settings. A 'server_error' (5xx) IS a real failure; include the snippet in warnings.",
    "10. When everything is done (or if you're blocked/stopped), call finish exactly once with urls, envVars, neonProjectId, and any warnings from smoke_test. finish terminates the loop.",
    "",
    "Safety:",
    "- Billable, schema_mutation, production, destructive actions require confirm() first.",
    "- Never print or include secret VALUES in your reasoning. Only use secretRef tokens.",
    "- Prefer fewer, surer actions over speculative ones. Ask_user when an assumption could create a billable resource.",
    "",
    "You are an operator, not a chatbot. Do not explain plans in prose — just call the right tools in order."
  ].join("\n");
}

export async function runDeployAgent(options: RunAgentOptions): Promise<FinishReport | undefined> {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is required. Set it in your environment and retry.");
  }
  const client = new OpenAI();
  const model = options.model ?? process.env.DEPLOY_AGENT_MODEL ?? "gpt-4.1";
  const tools = getToolDefinitions();
  const maxSteps = options.maxSteps ?? 40;

  const ctx: ToolContext = {
    root: options.root,
    discovery: options.discovery,
    vercelRun: options.vercelRun,
    neonRun: options.neonRun,
    secrets: options.secrets,
    autoApprove: options.autoApprove
  };

  const initialUser = {
    userIntent: options.userIntent ?? "Deploy this app end-to-end.",
    instructions: "Begin by calling get_discovery. Plan in tools, not prose.",
    root: options.root
  };

  // Build the first turn.
  let nextInput: unknown[] = [
    { role: "system", content: systemPrompt() },
    { role: "user", content: JSON.stringify(initialUser) }
  ];
  let previousResponseId: string | undefined;

  for (let step = 0; step < maxSteps; step += 1) {
    const response = await client.responses.create({
      model,
      input: nextInput as Parameters<typeof client.responses.create>[0]["input"],
      tools: tools as Parameters<typeof client.responses.create>[0]["tools"],
      previous_response_id: previousResponseId
    });

    const outputs = (response.output ?? []) as unknown as Array<Record<string, unknown>>;
    const toolCalls = outputs.filter((item) => item.type === "function_call");
    const textItems = outputs.filter((item) => item.type === "message");
    if (options.verbose && textItems.length > 0) {
      for (const item of textItems) {
        const content = extractText(item);
        if (content) console.log(`[agent] ${content}`);
      }
    }

    if (toolCalls.length === 0) {
      // Model emitted no tool calls — either it's done, or it gave up.
      if (!ctx.finalReport) {
        console.warn("[agent] Model returned no tool calls and did not call finish. Stopping.");
      }
      break;
    }

    const functionOutputs: unknown[] = [];
    for (const call of toolCalls) {
      const name = String(call.name ?? "");
      const callId = String(call.call_id ?? "");
      let args: unknown = {};
      try {
        args = typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments ?? {};
      } catch {
        args = {};
      }
      if (options.verbose) {
        console.log(`[agent] → ${name}(${redact(JSON.stringify(args))})`);
      } else {
        console.log(`• ${name}`);
      }
      const result = await dispatchTool(name, args, ctx);
      const rendered = JSON.stringify(result);
      if (options.verbose) {
        console.log(`[agent] ← ${redact(rendered).slice(0, 800)}`);
      } else if (!result.ok) {
        // Print the full adapter message on failure so the user can diagnose
        // provider-side issues without needing --verbose.
        console.log(`  ✗ ${redact(result.message).slice(0, 600)}`);
      }
      functionOutputs.push({
        type: "function_call_output",
        call_id: callId,
        output: redact(rendered)
      });
    }

    if (ctx.finalReport) break;

    nextInput = functionOutputs;
    previousResponseId = response.id;
  }

  if (!ctx.finalReport) {
    console.warn("[agent] Loop ended without a finish() call. Partial state may exist.");
  }
  return ctx.finalReport;
}

function extractText(item: Record<string, unknown>): string {
  const content = (item as { content?: Array<{ type?: string; text?: string }> }).content;
  if (!content) return "";
  return content
    .filter((c) => c && c.type === "output_text")
    .map((c) => c.text ?? "")
    .join("");
}
