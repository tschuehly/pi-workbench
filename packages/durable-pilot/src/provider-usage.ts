// Subscription usage for Codex (ChatGPT), Claude, Grok and GitHub Copilot, read with Pi's own sign-ins: it replaces
// quota-axi for model routing and feeds the Workbench usage panel. Run directly, it prints one snapshot as JSON in
// quota-axi's shape (`{ generatedAt, providers: [{ provider, state, windows }] }`) plus display fields; the caller
// (`skills/model-orchestration/scripts/quota-snapshot-cache.mjs`) caches it. Endpoints are the providers' unofficial
// usage surfaces, as CodexBar and the pi usage packages call them. Expired OAuth logins refresh through pi-ai under
// Pi's auth.json lock (PiAuthStore), so Pi, Durable hosts and this script refresh a token only once. Tokens never leave
// this process: not in the snapshot, not in errors.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { PiAuthStore } from "./claude.ts";

export type UsageWindow = { id: string; kind: "session" | "weekly" | "monthly" | "model"; label: string; windowSeconds?: number; resetsAt?: string; percentRemaining: number };
export type UsageState = { status: "fresh" | "auth_required" | "rate_limited" | "unavailable"; refreshedAt: string; error?: string; remedy?: string };
export type ProviderUsage = { provider: string; label: string; plan?: string; credits?: string; aliasOf?: string; state: UsageState; windows: UsageWindow[] };
export type UsageSnapshot = { version: 1; generatedAt: string; providers: ProviderUsage[] };

type Json = Record<string, unknown>;
type Fetch = typeof fetch;
type Oauth = { access: string; refresh?: string; expires?: number; accountId?: string; [key: string]: unknown };

// Under the routing resolver's 15 s budget for the whole snapshot (PI_WORKBENCH_ROUTING_TIMEOUT_MS); providers run in parallel.
const TIMEOUT_MS = 10_000;

/** A failure with its user-facing state; `message` never carries a token or a response body. */
class UsageError extends Error {
	constructor(readonly status: UsageState["status"], message: string, readonly remedy?: string) {
		super(message);
	}
}

export type UsageDeps = { store?: CredentialStore; fetch?: Fetch; ghToken?: () => Promise<string | undefined>; now?: () => number };

/** One snapshot of every provider; each fails on its own, so one broken endpoint never hides the others. */
export async function providerUsage(deps: UsageDeps = {}): Promise<UsageSnapshot> {
	const store = deps.store ?? new PiAuthStore();
	const http = deps.fetch ?? fetch;
	const now = deps.now ?? Date.now;
	const models = createModels({ credentials: store });
	for (const provider of [anthropicProvider(), openaiCodexProvider(), openaiProvider(), githubCopilotProvider(), xaiProvider()]) models.setProvider(provider);

	/** The stored OAuth login of the first of `ids` Pi has, refreshed when it expires within five minutes. */
	const login = async (ids: readonly string[], remedy: string, refreshable = true): Promise<{ id: string; oauth: Oauth }> => {
		for (const id of ids) {
			const stored = (await store.read(id)) as (Oauth & { type?: string }) | undefined;
			if (stored?.type !== "oauth" || typeof stored.access !== "string") continue;
			if (refreshable && typeof stored.expires === "number" && stored.expires <= now() + 5 * 60_000) {
				try {
					await models.getAuth(id);
				} catch {
					throw new UsageError("auth_required", `The ${id} sign-in has expired and could not be refreshed.`, remedy);
				}
				const fresh = (await store.read(id)) as Oauth | undefined;
				if (fresh?.access === undefined) throw new UsageError("auth_required", `The ${id} sign-in is gone.`, remedy);
				return { id, oauth: fresh };
			}
			return { id, oauth: stored };
		}
		throw new UsageError("auth_required", "Not signed in to Pi.", remedy);
	};

	const at = new Date(now()).toISOString();
	const settle = async (provider: string, label: string, read: () => Promise<Omit<ProviderUsage, "provider" | "label" | "state">>): Promise<ProviderUsage> => {
		try {
			return { provider, label, ...(await read()), state: { status: "fresh", refreshedAt: at } };
		} catch (error) {
			const known = error instanceof UsageError ? error : new UsageError("unavailable", `${label} usage request failed.`);
			return { provider, label, windows: [], state: { status: known.status, refreshedAt: at, error: known.message, ...(known.remedy === undefined ? {} : { remedy: known.remedy }) } };
		}
	};

	const [codex, claude, grok, copilot] = await Promise.all([
		settle("openai", "Codex", async () => codexUsage(http, await login(["openai-codex", "openai"], "/login openai-codex"))),
		settle("claude", "Claude", async () => claudeUsage(http, (await login(["anthropic"], "/login anthropic")).oauth)),
		// pi-xai-oauth's `xai-auth` refreshes with its own client, so only pi-ai's built-in `xai` login refreshes here.
		settle("xai", "Grok", async () => grokUsage(http, await login(["xai"], "/login xai-auth", true).catch(() => login(["xai-auth"], "/login xai-auth", false)))),
		settle("copilot", "Copilot", async () => copilotUsage(http, await copilotToken(store, deps.ghToken ?? ghAuthToken))),
	]);
	// pi-eval and the `openai-codex` route read the ChatGPT plan as `codex`; the panel skips alias rows.
	return { version: 1, generatedAt: at, providers: [codex, { ...codex, provider: "codex", aliasOf: "openai" }, claude, grok, copilot] };
}

/** GET with a timeout; maps 401/403 and 429 to their states, any other failure to `unavailable`. */
async function getJson(http: Fetch, label: string, url: string, headers: Record<string, string>, remedy: string): Promise<Json> {
	let response: Response;
	try {
		response = await http(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
	} catch (error) {
		throw new UsageError("unavailable", error instanceof Error && error.name === "TimeoutError" ? `${label} usage timed out.` : `${label} usage request failed.`);
	}
	if (response.status === 401 || response.status === 403) throw new UsageError("auth_required", `${label} rejected the sign-in (HTTP ${String(response.status)}).`, remedy);
	if (response.status === 429) {
		const retry = response.headers.get("retry-after");
		throw new UsageError("rate_limited", `${label} usage is rate limited${retry === null ? "" : `; retry after ${retry} s`}.`);
	}
	if (!response.ok) throw new UsageError("unavailable", `${label} usage returned HTTP ${String(response.status)}.`);
	const body = (await response.json().catch(() => undefined)) as unknown;
	if (body === null || typeof body !== "object") throw new UsageError("unavailable", `${label} usage returned invalid JSON.`);
	return body as Json;
}

const obj = (value: unknown): Json | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined);
const remaining = (usedPercent: number) => Math.max(0, Math.min(100, 100 - usedPercent));
const iso = (value: unknown): string | undefined => {
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value < 1e12 ? value * 1000 : value).toISOString();
	if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
	return undefined;
};
const durationLabel = (seconds: number | undefined, fallback: string) =>
	seconds === undefined ? fallback : seconds % 86_400 === 0 ? `${String(seconds / 86_400)} d` : seconds % 3600 === 0 ? `${String(seconds / 3600)} h` : `${String(Math.round(seconds / 60))} min`;

// ─── Codex: chatgpt.com/backend-api/wham/usage ──────────────────────────────

export async function codexUsage(http: Fetch, { oauth }: { id: string; oauth: Oauth }) {
	const accountId = typeof oauth.accountId === "string" ? oauth.accountId : undefined;
	const body = await getJson(http, "Codex", "https://chatgpt.com/backend-api/wham/usage", {
		Authorization: `Bearer ${oauth.access}`,
		...(accountId === undefined ? {} : { "ChatGPT-Account-Id": accountId }),
		"User-Agent": "codex_cli_rs",
	}, "/login openai-codex");
	return parseCodex(body);
}

export function parseCodex(body: Json) {
	const limits = obj(body.rate_limit);
	const windows = (["primary_window", "secondary_window"] as const).flatMap((key, index): UsageWindow[] => {
		const window = obj(limits?.[key]);
		const used = num(window?.used_percent);
		if (window === undefined || used === undefined) return [];
		const seconds = num(window.limit_window_seconds);
		// The lane follows the window length, as CodexBar's normalizer does: the pair can arrive swapped.
		const weekly = seconds === undefined ? index === 1 : seconds > 86_400;
		const resetsAt = iso(window.reset_at);
		return [{ id: weekly ? "weekly" : "session", kind: weekly ? "weekly" : "session", label: durationLabel(seconds, weekly ? "7 d" : "5 h"), ...(seconds === undefined ? {} : { windowSeconds: seconds }), ...(resetsAt === undefined ? {} : { resetsAt }), percentRemaining: remaining(used) }];
	});
	const credits = obj(body.credits);
	const balance = num(credits?.balance);
	return {
		...(typeof body.plan_type === "string" ? { plan: body.plan_type } : {}),
		...(credits?.unlimited === true ? { credits: "Credits: unlimited" } : balance !== undefined && credits?.has_credits !== false ? { credits: `Credits: ${String(Math.round(balance))}` } : {}),
		windows,
	};
}

// ─── Claude: api.anthropic.com/api/oauth/usage ──────────────────────────────

export async function claudeUsage(http: Fetch, oauth: Oauth) {
	const body = await getJson(http, "Claude", "https://api.anthropic.com/api/oauth/usage", {
		Authorization: `Bearer ${oauth.access}`,
		"anthropic-beta": "oauth-2025-04-20",
		"User-Agent": "claude-cli/2.1.0 (external, cli)",
	}, "/login anthropic");
	return parseClaude(body);
}

const CLAUDE_WINDOWS = [
	{ key: "five_hour", id: "session", kind: "session", label: "5 h", seconds: 5 * 3600 },
	{ key: "seven_day", fallback: "seven_day_oauth_apps", id: "weekly", kind: "weekly", label: "7 d", seconds: 7 * 86_400 },
	// Model windows: routing applies `model:<name>` only to models whose id contains the name.
	{ key: "seven_day_opus", id: "model:opus", kind: "model", label: "Opus 7 d", seconds: 7 * 86_400 },
	{ key: "seven_day_sonnet", id: "model:sonnet", kind: "model", label: "Sonnet 7 d", seconds: 7 * 86_400 },
] as const;

export function parseClaude(body: Json) {
	const windows = CLAUDE_WINDOWS.flatMap((spec): UsageWindow[] => {
		const { key, id, kind, label, seconds } = spec;
		const window = obj(body[key]) ?? ("fallback" in spec ? obj(body[spec.fallback]) : undefined);
		const used = num(window?.utilization);
		if (used === undefined) return [];
		const resetsAt = iso(window?.resets_at);
		return [{ id, kind, label, windowSeconds: seconds, ...(resetsAt === undefined ? {} : { resetsAt }), percentRemaining: remaining(used) }];
	});
	const extra = obj(body.extra_usage);
	const used = num(extra?.used_credits);
	const limit = num(extra?.monthly_limit);
	return {
		windows,
		...(extra?.is_enabled === true && used !== undefined ? { credits: `Extra usage: $${(used / 100).toFixed(2)}${limit === undefined ? "" : ` of $${(limit / 100).toFixed(2)}`}` } : {}),
	};
}

// ─── Grok: cli-chat-proxy.grok.com/v1/billing (Grok Build's billing surface) ─

/** One GET with the Grok CLI's token-auth header, as CodexBar's GrokCreditsProxyFetcher sends it. */
export async function grokUsage(http: Fetch, { oauth }: { id: string; oauth: Oauth }) {
	return parseGrok(await getJson(http, "Grok", "https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
		Authorization: `Bearer ${oauth.access}`,
		"x-xai-token-auth": "xai-grok-cli",
		"User-Agent": "pi-workbench",
	}, "/login xai-auth"));
}

/** Amounts arrive as proto3 JSON cents (`{ val: n }`; an empty object is zero). */
const cents = (value: unknown): number | undefined => {
	const amount = obj(value);
	if (amount === undefined) return num(value);
	return Object.keys(amount).length === 0 ? 0 : num(amount.val);
};

export function parseGrok(body: Json) {
	const config = obj(body.config);
	if (config === undefined) throw new UsageError("unavailable", "Grok usage returned no billing config.");
	const cap = cents(config.onDemandCap);
	const onDemand = cents(config.onDemandUsed);
	const percent = num(config.creditUsagePercent) ?? (cap !== undefined && cap > 0 && onDemand !== undefined ? (onDemand / cap) * 100 : undefined);
	const resetsAt = iso(obj(config.currentPeriod)?.end) ?? iso(config.billingPeriodEnd);
	const prepaid = cents(config.prepaidBalance);
	const tier = config.subscriptionTier ?? body.subscriptionTier;
	return {
		...(typeof tier === "string" ? { plan: tier } : {}),
		...(prepaid === undefined ? {} : { credits: `Prepaid balance: $${(prepaid / 100).toFixed(2)}` }),
		windows: percent === undefined ? [] : [{ id: "monthly", kind: "monthly" as const, label: "Month", ...(resetsAt === undefined ? {} : { resetsAt }), percentRemaining: remaining(percent) }],
	};
}

// ─── Copilot: api.github.com/copilot_internal/user ──────────────────────────

/** The GitHub OAuth token: Pi's Copilot login keeps it as `refresh` (`access` is the short-lived Copilot token); else `gh`. */
async function copilotToken(store: CredentialStore, gh: () => Promise<string | undefined>): Promise<string> {
	const stored = (await store.read("github-copilot")) as (Oauth & { type?: string }) | undefined;
	if (stored?.type === "oauth" && typeof stored.refresh === "string" && stored.refresh !== "") return stored.refresh;
	const token = await gh();
	if (token !== undefined) return token;
	throw new UsageError("auth_required", "Not signed in to Copilot in Pi or the gh CLI.", "/login github-copilot");
}

function ghAuthToken(): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile("gh", ["auth", "token"], { encoding: "utf8", timeout: 5000 }, (error, stdout) => {
			const token = stdout.trim();
			resolve(error === null && token !== "" ? token : undefined);
		});
	});
}

export async function copilotUsage(http: Fetch, token: string) {
	const body = await getJson(http, "Copilot", "https://api.github.com/copilot_internal/user", {
		Authorization: `token ${token}`,
		"Editor-Version": "vscode/1.96.2",
		"Editor-Plugin-Version": "copilot-chat/0.26.7",
		"User-Agent": "GitHubCopilotChat/0.26.7",
		"X-Github-Api-Version": "2025-04-01",
	}, "/login github-copilot");
	return parseCopilot(body);
}

export function parseCopilot(body: Json) {
	const snapshots = obj(body.quota_snapshots);
	const resetsAt = iso(body.quota_reset_date_utc) ?? iso(body.quota_reset_date);
	const windows = ([["premium_interactions", "premium", "Premium"], ["chat", "chat", "Chat"]] as const).flatMap(([key, id, label]): UsageWindow[] => {
		const snapshot = obj(snapshots?.[key]);
		const percent = num(snapshot?.percent_remaining);
		if (snapshot === undefined || snapshot.unlimited === true || percent === undefined) return [];
		return [{ id, kind: "monthly", label, ...(resetsAt === undefined ? {} : { resetsAt }), percentRemaining: Math.max(0, Math.min(100, percent)) }];
	});
	return { ...(typeof body.copilot_plan === "string" ? { plan: body.copilot_plan } : {}), windows };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.stdout.write(`${JSON.stringify(await providerUsage())}\n`);
}
