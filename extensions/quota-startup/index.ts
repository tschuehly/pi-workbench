import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkClaudeQuota, noticeForQuotaCheck } from "./check.mjs";

type QuotaCheck = { status: "fresh" | "sign-in-required" | "rate-limited" | "unavailable"; diagnostic?: string; remedy?: string };

export default function quotaStartupExtension(pi: ExtensionAPI) {
  const run = (command: string, args: string[]) => pi.exec(command, args, { timeout: 30_000 });

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    await inspect(ctx, run);
  });

  pi.registerCommand("quota-check", {
    description: "Check Claude quota telemetry (Pi's anthropic sign-in)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await inspect(ctx, run, true);
    },
  });
}

async function inspect(
  ctx: ExtensionContext,
  run: (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
  manual = false,
) {
  const check = await checkClaudeQuota(run) as QuotaCheck;
  const notice = noticeForQuotaCheck(check, manual) as { level: "info" | "warning"; message: string } | undefined;
  if (notice !== undefined) ctx.ui.notify(notice.message, notice.level);
}
