import { Ai } from "@cloudflare/ai";

export interface Env {
	DB: D1Database;
	AI: Ai;
	FEEDBACK_BUCKET: R2Bucket;
}

type FixLever = "UI" | "Docs" | "Bug" | "Performance" | "Other";
type Confidence = "Low" | "Medium" | "High";

type RootCauseLadder = {
	symptom: string;
	cause: string;
	fixLever: FixLever;
	confidence: Confidence;
	confidenceNote?: string;
};

type EmbeddingResponse = { shape: number[]; data: number[][] };

type Area =
	| "Billing"
	| "Auth"
	| "Deploy"
	| "Docs"
	| "Storage"
	| "AI"
	| "Performance"
	| "Permissions"
	| "Observability"
	| "Networking"
	| "Security"
	| "DeveloperExperience"
	| "Reliability"
	| "Other";

type NormalizedForEmbedding = {
	area: Area;
	feature: string;
	keywords: string[];
	tags: string[]; // 1–4 high-signal anchor tokens
	summary: string;
};

function isArea(v: any): v is Area {
	return (
		v === "Billing" ||
		v === "Auth" ||
		v === "Deploy" ||
		v === "Docs" ||
		v === "Storage" ||
		v === "AI" ||
		v === "Performance" ||
		v === "Permissions" ||
		v === "Observability" ||
		v === "Networking" ||
		v === "Security" ||
		v === "DeveloperExperience" ||
		v === "Reliability" ||
		v === "Other"
	);
}

function html(page: string): Response {
	return new Response(page, {
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}

function redirect(to: string): Response {
	return new Response(null, { status: 302, headers: { Location: to } });
}

function escapeHtml(s: string): string {
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#039;");
}

function isPlaceholderClusterTitle(title: string) {
	return title?.startsWith("Cluster from seed #");
}

function isFixLever(v: any): v is FixLever {
	return v === "UI" || v === "Docs" || v === "Bug" || v === "Performance" || v === "Other";
}

function isConfidence(v: any): v is Confidence {
	return v === "Low" || v === "Medium" || v === "High";
}

function normalizeLadder(raw: any): RootCauseLadder | null {
	if (!raw || typeof raw !== "object") return null;

	const symptom = typeof raw.symptom === "string" ? raw.symptom.trim() : "";
	const cause = typeof raw.cause === "string" ? raw.cause.trim() : "";
	const fixLever = raw.fixLever;
	const confidence = raw.confidence;

	if (!symptom || !cause) return null;
	if (!isFixLever(fixLever)) return null;
	if (!isConfidence(confidence)) return null;

	let confidenceNote: string | undefined = undefined;
	if (confidence === "Low") {
		if (typeof raw.confidenceNote === "string" && raw.confidenceNote.trim()) {
			confidenceNote = raw.confidenceNote.trim();
		} else {
			confidenceNote = "More context needed to increase confidence.";
		}
	}

	return { symptom, cause, fixLever, confidence, confidenceNote };
}

function extractJson(text: string): any | null {
	const trimmed = text.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		try {
			return JSON.parse(trimmed);
		} catch {
			/* fallthrough */
		}
	}

	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) {
		const slice = trimmed.slice(start, end + 1);
		try {
			return JSON.parse(slice);
		} catch {
			return null;
		}
	}
	return null;
}

function pageShell(title: string, inner: string): string {
	return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <div class="topbar">
      <div class="brand">Feedback Ladder</div>
      <div class="navlinks">
        <a href="/">Home</a>
        <a href="/clusters">Clusters</a>
      </div>
    </div>
    <div class="container">
      ${inner}
    </div>
  </body>
</html>`;
}

// -------------------------
// Area fallback + keyword/tag helpers
// -------------------------
function normalizeToken(s: string): string {
	return (s ?? "").trim().replace(/\s+/g, " ");
}

function parseJsonStringArray(maybeJson: string | null): string[] {
	if (!maybeJson) return [];
	try {
		const parsed = JSON.parse(maybeJson);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((x) => typeof x === "string").map((x) => normalizeToken(x)).filter(Boolean);
	} catch {
		return [];
	}
}

function uniqLimit(items: string[], limit: number): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const it of items) {
		const k = it.toLowerCase();
		if (!k) continue;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(it);
		if (out.length >= limit) break;
	}
	return out;
}

// ✅ NEW: tag normalization + stoplist (polish + consistency)
const AREA_STOPWORDS = new Set<string>([
	"billing",
	"auth",
	"deploy",
	"docs",
	"storage",
	"ai",
	"performance",
	"permissions",
	"observability",
	"networking",
	"security",
	"developerexperience",
	"reliability",
	"other",
]);

const GENERIC_TAG_STOPWORDS = new Set<string>([
	"issue",
	"issues",
	"problem",
	"problems",
	"error",
	"errors",
	"improve",
	"improving",
	"improved",
	"improvement",
	"clear",
	"clearer",
	"clarify",
	"clarifying",
	"needed",
	"need",
	"require",
	"required",
	"fix",
	"fixes",
	"failure",
	"slow",
	"slowness",
	"bug",
	"bugs",
	"confusing",
]);

function toKebabCase(s: string): string {
	return (s ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function normalizeTag(tag: string): string {
	const t = normalizeToken(tag);
	if (!t) return "";

	// Keep common acronyms / product tokens uppercase
	const upperTokens = new Set([
		"D1",
		"R2",
		"KV",
		"RBAC",
		"TLS",
		"SSL",
		"WAF",
		"API",
		"CLI",
		"JWT",
		"OAuth",
		"DNS",
	]);

	const exact = t.replace(/\s+/g, " ").trim();

	// Preserve numeric error codes and combined codes like "525/526"
	if (/^\d{3}$/.test(exact)) return exact;
	if (/^\d{3}\/\d{3}$/.test(exact)) return exact;

	// Preserve file-like tokens
	if (/[a-zA-Z0-9_-]+\.(toml|jsonc|json|yaml|yml|ts|js)$/i.test(exact)) return exact;

	// Preserve known acronym tokens even if lowercased from model
	const asUpper = exact.toUpperCase();
	if (upperTokens.has(asUpper)) return asUpper;

	// Convert phrases to kebab-case for consistency
	return toKebabCase(exact);
}

function cleanTags(tags: string[]): string[] {
	const cleaned: string[] = [];

	for (const raw of tags ?? []) {
		const n = normalizeTag(raw);
		if (!n) continue;

		// stop area words
		const low = n.toLowerCase();
		if (AREA_STOPWORDS.has(low.replace(/-/g, ""))) continue;

		// stop generic junk
		if (GENERIC_TAG_STOPWORDS.has(low)) continue;

		// keep tags reasonably short
		if (n.length > 32) continue;

		cleaned.push(n);
	}

	return uniqLimit(cleaned, 4).slice(0, 4);
}

// Conservative fallback mapper (used only if AI returns junk)
function guessAreaFallback(text: string): Area {
	const s = (text ?? "").toLowerCase();

	// Highest priority: permissions/auth tokens/codes
	if (
		s.includes("permission") ||
		s.includes("permissions") ||
		s.includes("access") ||
		s.includes("role") ||
		s.includes("rbac") ||
		s.includes("admin") ||
		s.includes("scope") ||
		s.includes("scopes") ||
		s.includes("403") ||
		s.includes("forbidden")
	)
		return "Permissions";

	if (
		s.includes("auth") ||
		s.includes("login") ||
		s.includes("oauth") ||
		s.includes("jwt") ||
		s.includes("api key") ||
		s.includes("token")
	)
		return "Auth";

	// Storage signals
	if (
		s.includes("d1") ||
		s.includes("sql") ||
		s.includes("query") ||
		s.includes("index") ||
		s.includes("migration") ||
		s.includes("schema") ||
		s.includes("kv") ||
		s.includes("r2") ||
		s.includes("bucket") ||
		s.includes("database") ||
		s.includes("storage")
	)
		return "Storage";

	// Billing
	if (
		s.includes("billing") ||
		s.includes("price") ||
		s.includes("invoice") ||
		s.includes("charge") ||
		s.includes("usage") ||
		s.includes("overage")
	)
		return "Billing";

	// Observability
	if (
		s.includes("logs") ||
		s.includes("log") ||
		s.includes("metrics") ||
		s.includes("trace") ||
		s.includes("tracing") ||
		s.includes("dashboard") ||
		s.includes("monitoring") ||
		s.includes("observability") ||
		s.includes("request id") ||
		s.includes("analytics")
	)
		return "Observability";

	// Performance
	if (
		s.includes("latency") ||
		s.includes("timeout") ||
		s.includes("slow") ||
		s.includes("performance") ||
		s.includes("p95") ||
		s.includes("p99")
	)
		return "Performance";

	// Networking
	if (
		s.includes("dns") ||
		s.includes("domain") ||
		s.includes("cname") ||
		s.includes("tls") ||
		s.includes("ssl") ||
		s.includes("certificate") ||
		s.includes("routing") ||
		s.includes("origin") ||
		s.includes("http") ||
		s.includes("connect") ||
		s.includes("connection") ||
		s.includes("522") ||
		s.includes("525") ||
		s.includes("526")
	)
		return "Networking";

	// Security
	if (
		s.includes("waf") ||
		s.includes("ddos") ||
		s.includes("bot") ||
		s.includes("rate limit") ||
		s.includes("firewall") ||
		s.includes("security") ||
		s.includes("zero trust") ||
		s.includes("attack")
	)
		return "Security";

	// Developer experience
	if (
		s.includes("cli") ||
		s.includes("wrangler dev") ||
		s.includes("local dev") ||
		s.includes("dev server") ||
		s.includes("onboarding") ||
		s.includes("setup") ||
		s.includes("template") ||
		s.includes("ergonomic") ||
		s.includes("developer experience")
	)
		return "DeveloperExperience";

	// Deploy (wrangler/build/ci/cd/deploy)
	if (s.includes("deploy") || s.includes("wrangler") || s.includes("build") || s.includes("ci") || s.includes("cd") || s.includes("publish"))
		return "Deploy";

	// Docs
	if (s.includes("docs") || s.includes("documentation") || s.includes("guide") || s.includes("tutorial") || s.includes("example"))
		return "Docs";

	// AI
	if (s.includes("workers ai") || s.includes("ai search") || s.includes("embedding") || s.includes("vector") || s.includes("rag") || s.includes("inference"))
		return "AI";

	// Reliability (intermittent / outage-ish)
	if (s.includes("outage") || s.includes("intermittent") || s.includes("sometimes") || s.includes("degraded") || s.includes("unstable") || s.includes("5xx"))
		return "Reliability";

	return "Other";
}

function deriveTagsFromKeywordsAndText(keywords: string[], fallbackText: string): string[] {
	const s = (fallbackText ?? "").toLowerCase();

	const extra: string[] = [];
	if (s.includes("wrangler.toml")) extra.push("wrangler.toml");
	if (s.includes("wrangler.jsonc")) extra.push("wrangler.jsonc");
	if (s.includes("d1")) extra.push("D1");
	if (s.includes("r2")) extra.push("R2");
	if (s.includes("kv")) extra.push("KV");
	if (s.includes("ai search")) extra.push("AI Search");
	if (s.includes("403")) extra.push("403");
	if (s.includes("401")) extra.push("401");
	if (s.includes("522")) extra.push("522");
	if (s.includes("525") && s.includes("526")) extra.push("525/526");
	else {
		if (s.includes("525")) extra.push("525");
		if (s.includes("526")) extra.push("526");
	}
	if (s.includes("timeout")) extra.push("timeout");
	if (s.includes("latency")) extra.push("latency");
	if (s.includes("scope")) extra.push("missing-scopes");
	if (s.includes("rbac")) extra.push("RBAC");
	if (s.includes("sql")) extra.push("SQL");
	if (s.includes("index")) extra.push("index");
	if (s.includes("dns")) extra.push("DNS");
	if (s.includes("tls") || s.includes("ssl")) extra.push("TLS");
	if (s.includes("waf")) extra.push("WAF");
	if (s.includes("request id")) extra.push("request-id");

	const merged = uniqLimit(
		[...extra, ...keywords]
			.map((x) => normalizeToken(x))
			.filter(Boolean)
			.map((x) => (x.length > 32 ? x.slice(0, 32) : x)),
		16
	);

	// Prefer token-like anchors for tags
	const prefer = merged.filter((k) => /[A-Z0-9._/-]/.test(k) || k.length <= 12);
	const base = (prefer.length ? prefer : merged).slice(0, 8);

	return cleanTags(base).slice(0, 4);
}

// -------------------------
// Normalization (area/keywords/tags)
// -------------------------
function normalizeEmbeddingJson(raw: any, fallbackText: string): NormalizedForEmbedding | null {
	if (!raw || typeof raw !== "object") return null;

	const feature = typeof raw.feature === "string" ? raw.feature.trim() : "";
	const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";

	const keywords: string[] = Array.isArray(raw.keywords)
		? raw.keywords
				.filter((k: unknown): k is string => typeof k === "string")
				.map((k: string) => normalizeToken(k))
				.filter(Boolean)
		: [];

	let tags: string[] = Array.isArray(raw.tags)
		? raw.tags
				.filter((t: unknown): t is string => typeof t === "string")
				.map((t: string) => normalizeToken(t))
				.filter(Boolean)
		: [];

	let area: Area = "Other";
	if (isArea(raw.area)) area = raw.area;
	else area = guessAreaFallback(fallbackText);

	if (!feature || !summary) return null;

	// Stronger keyword floor (embeddings depend on it)
	if (keywords.length < 8) return null;

	const cleanedKeywords = uniqLimit(
		keywords
			.slice(0, 16)
			.map((k) => (k.length > 40 ? k.slice(0, 40) : k)),
		16
	);

	if (tags.length < 1) {
		tags = deriveTagsFromKeywordsAndText(cleanedKeywords, fallbackText);
	} else {
		tags = cleanTags(tags).slice(0, 4);
	}

	return {
		area,
		feature: feature.length > 80 ? feature.slice(0, 80) : feature,
		keywords: cleanedKeywords,
		tags,
		summary: summary.length > 180 ? summary.slice(0, 180) : summary,
	};
}

async function normalizeForEmbedding(env: Env, source: string, content: string): Promise<NormalizedForEmbedding | null> {
	const prompt = [
		"You normalize user feedback for feature-based clustering and triage routing.",
		"Goal: remove emotional tone; keep concrete feature nouns, objects, failure modes, and exact tokens (files, products, error codes).",
		"Return ONLY valid JSON. No markdown. No extra keys.",
		"Schema:",
		'{ "area": "Billing|Auth|Deploy|Docs|Storage|AI|Performance|Permissions|Observability|Networking|Security|DeveloperExperience|Reliability|Other", "feature": "...", "keywords": ["..."], "tags": ["..."], "summary": "..." }',
		"",
		"Rules:",
		"- area MUST be exactly one enum value above",
		"- feature: 3 to 6 words, no punctuation at end",
		"- keywords: 8 to 14 items",
		"  - MUST include product nouns when present (Workers, Wrangler, D1, R2, KV, AI Search, etc.)",
		"  - MUST include config artifacts / exact tokens when present (wrangler.toml, wrangler.jsonc, bindings, routes, 403, 401, scope, JWT, SQL, index, 522, 525, 526, etc.)",
		"- tags: 1 to 4 items, selected from the highest-signal anchors (product + artifact + code). Prefer tokens like D1, R2, RBAC, TLS, WAF, 403, 522, wrangler.toml, missing-scopes, request-id, query-plans.",
		"  - Do NOT output generic words like issue/problem/error/improving/clarifying.",
		"  - Do NOT output the area name as a tag.",
		"- summary: 1 sentence, concrete, avoid feelings words. Describe what is broken/unclear.",
		"",
		"Area priority rules (IMPORTANT):",
		"- If mentions permission/scopes/403/RBAC/roles/access/admin → area MUST be Permissions (unless purely login identity without scopes, then Auth).",
		"- If mentions token/oauth/jwt/login/session/auth flow → area MUST be Auth (unless scopes/permissions are the main issue, then Permissions).",
		"- If mentions D1/R2/KV/SQL/query/index/migration/schema → area MUST be Storage.",
		"- If mentions logs/metrics/traces/monitoring/analytics/request id → area MUST be Observability.",
		"- If mentions latency/timeout/p95/p99/throughput/cold start → area MUST be Performance.",
		"- If mentions DNS/domains/TLS/certs/routing/origin/connectivity/522/525/526 → area MUST be Networking.",
		"- If mentions WAF/bots/rate limiting/DDoS/security policies → area MUST be Security.",
		"- If mentions local dev/CLI/tooling/onboarding/setup errors → area MUST be DeveloperExperience.",
		"- If mentions intermittent/platform outage/unstable/5xx → area MUST be Reliability.",
		"- If mentions deploy/wrangler/build/CI/CD/publish → area MUST be Deploy (only if no higher-priority rule applies).",
		"- If mentions docs/tutorial/guide/missing example → area MUST be Docs (only if no higher-priority rule applies).",
		"- If mentions AI Search/embeddings/vector/RAG/model/inference → area MUST be AI (only if no higher-priority rule applies).",
		"",
		`Channel source: ${source}`,
		`Feedback: ${content}`,
	].join("\n");

	const res: any = await env.AI.run("@cf/meta/llama-3.1-8b-instruct" as any, {
		messages: [
			{ role: "system", content: "You output strict JSON only." },
			{ role: "user", content: prompt },
		],
	});

	const text =
		res?.response ??
		res?.result?.response ??
		res?.choices?.[0]?.message?.content ??
		"";

	const parsed = extractJson(String(text));
	return normalizeEmbeddingJson(parsed, `${source} ${content}`);
}

// -------------------------
// Root-cause ladder
// -------------------------
async function generateRootCauseLadder(env: Env, quotes: string[]): Promise<RootCauseLadder> {
	const clipped = quotes.slice(0, 5);

	const prompt = [
		"You are a product manager assistant.",
		"Given a cluster of user feedback quotes, produce a decision-ready Root-Cause Ladder.",
		"",
		"Return ONLY valid JSON. No markdown. No extra keys. No commentary.",
		"The JSON MUST match exactly this schema:",
		'{ "symptom": "...", "cause": "...", "fixLever": "UI | Docs | Bug | Performance | Other", "confidence": "Low | Medium | High", "confidenceNote": "..." }',
		"",
		"Rules:",
		"- fixLever MUST be one of: UI, Docs, Bug, Performance, Other",
		"- confidence MUST be one of: Low, Medium, High",
		"- If confidence is Low, confidenceNote MUST explain what info would raise confidence.",
		"- If confidence is Medium or High, confidenceNote MUST be an empty string.",
		"",
		"Quotes:",
		...clipped.map((q, i) => `${i + 1}) ${q}`),
		"",
		"Now output the JSON object only.",
	].join("\n");

	const model = "@cf/meta/llama-3.1-8b-instruct";

	const res: any = await env.AI.run(model as any, {
		messages: [
			{ role: "system", content: "You return strict JSON only." },
			{ role: "user", content: prompt },
		],
	});

	const text = res?.response ?? res?.result?.response ?? res?.choices?.[0]?.message?.content ?? "";

	const parsed = extractJson(text);
	const normalized = normalizeLadder(parsed);

	if (normalized) {
		if (normalized.confidence !== "Low") normalized.confidenceNote = "";
		return normalized;
	}

	return {
		symptom: "Users are blocked or slowed down by recurring friction in this area.",
		cause: "The underlying cause is unclear from the available quotes; more context is needed.",
		fixLever: "Other",
		confidence: "Low",
		confidenceNote:
			"Add 1–2 more concrete examples, error messages, or steps-to-reproduce to raise confidence.",
	};
}

function renderLadderHtml(ladder: RootCauseLadder): string {
	const cn = ladder.confidence === "Low" ? ladder.confidenceNote || "" : "";
	return `
<section class="card ai-card">
  <h2 style="margin-top:0;">AI Insight: Root-Cause Ladder</h2>
  <div><strong>Symptom:</strong> ${escapeHtml(ladder.symptom)}</div>
  <div style="margin-top: 6px;"><strong>Cause:</strong> ${escapeHtml(ladder.cause)}</div>
  <div style="margin-top: 6px;"><strong>Fix Lever:</strong> ${escapeHtml(ladder.fixLever)}</div>
  <div style="margin-top: 6px;"><strong>Confidence:</strong> ${escapeHtml(ladder.confidence)}</div>
  ${
		ladder.confidence === "Low"
			? `<div style="margin-top: 6px;"><strong>Confidence Note:</strong> ${escapeHtml(cn)}</div>`
			: ""
	}
</section>
`;
}

// -------------------------
// Vector math
// -------------------------
function dot(a: number[], b: number[]): number {
	let s = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) s += a[i] * b[i];
	return s;
}

function norm(a: number[]): number {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * a[i];
	return Math.sqrt(s);
}

function cosineSim(a: number[], b: number[]): number {
	const denom = norm(a) * norm(b);
	if (!denom) return 0;
	return dot(a, b) / denom;
}

function updateCentroid(centroid: number[], memberCount: number, newVec: number[]): number[] {
	const n = memberCount;
	const out: number[] = new Array(Math.min(centroid.length, newVec.length));
	for (let i = 0; i < out.length; i++) {
		out[i] = (n * centroid[i] + newVec[i]) / (n + 1);
	}
	return out;
}


function parsePage(url: URL): number {
  const p = Number(url.searchParams.get("page") ?? "1");
  if (!Number.isFinite(p) || p < 1) return 1;
  return Math.floor(p);
}

function paginationHtml(basePath: string, page: number, total: number, pageSize: number): string {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const prev = page > 1 ? page - 1 : null;
  const next = page < totalPages ? page + 1 : null;

  const prevHref = prev ? `${basePath}?page=${prev}` : "";
  const nextHref = next ? `${basePath}?page=${next}` : "";

  return `
<div class="actions" style="justify-content:space-between; margin-top:14px;">
  <div class="muted">Page <b>${page}</b> of <b>${totalPages}</b> · ${total} total</div>
  <div class="actions" style="margin:0;">
    ${prev ? `<a class="btn-link btn-sm" href="${prevHref}">← Prev</a>` : `<span class="muted">← Prev</span>`}
    ${next ? `<a class="btn-link btn-sm" href="${nextHref}">Next →</a>` : `<span class="muted">Next →</span>`}
  </div>
</div>`;
}

// -------------------------
// Constants
// -------------------------
const CLUSTER_THRESHOLD = 0.75;

const CLUSTERS_LIMIT = 50;
const CLUSTER_PREVIEW_QUOTES = 2;
const CLUSTER_TITLE_QUOTE_COUNT = 3;

const AUTO_CLUSTER_LIMIT = 200;
const AUTO_JOIN_THRESHOLD = 0.87;
const MAX_CLUSTER_SIZE = 8;

const FEEDBACK_PAGE_SIZE = 20;
const CLUSTERS_PAGE_SIZE = 10;







// -------------------------
// Cluster title
// -------------------------


async function generateClusterTitle(env: Env, quotes: string[]): Promise<string> {
	const cleaned = quotes
		.map((q) => q.trim().replace(/\s+/g, " "))
		.filter(Boolean)
		.slice(0, CLUSTER_TITLE_QUOTE_COUNT)
		.map((q) => (q.length > 220 ? q.slice(0, 220) + "…" : q));

	const prompt = `
You are a product manager. Write a concise cluster title summarizing the theme of these user feedback quotes.
Rules:
- 6 to 10 words ONLY
- No quotes
- No punctuation at the end
- Be specific and user-centered

Quotes:
${cleaned.map((q, i) => `${i + 1}) ${q}`).join("\n")}
`.trim();

	const resp = (await env.AI.run("@cf/meta/llama-3.1-8b-instruct" as any, {
		messages: [
			{ role: "system", content: "You write short, specific titles." },
			{ role: "user", content: prompt },
		],
	})) as any;

	const text = resp?.response ?? resp?.result?.response ?? resp?.choices?.[0]?.message?.content ?? "";
	const title = String(text).trim().replace(/^["']|["']$/g, "");

	if (!title) return "Feedback theme";
	const wordCount = title.split(/\s+/).filter(Boolean).length;
	if (wordCount < 6) return title + " issues";
	if (wordCount > 10) return title.split(/\s+/).slice(0, 10).join(" ");
	return title;
}

// -------------------------
// Tag overlap gate
// -------------------------
function tagOverlapCount(a: string[], b: string[]): number {
	if (!a.length || !b.length) return 0;
	const set = new Set(b.map((x) => x.toLowerCase()));
	let n = 0;
	for (const x of a) {
		if (set.has(x.toLowerCase())) n++;
	}
	return n;
}

async function getClusterTags(env: Env, seedFeedbackId: number | null, clusterTagsJson: string | null): Promise<string[]> {
	const direct = cleanTags(parseJsonStringArray(clusterTagsJson));
	if (direct.length) return direct;

	if (seedFeedbackId) {
		const seed = await env.DB.prepare("SELECT tags_json FROM feedback WHERE id = ?")
			.bind(seedFeedbackId)
			.first<{ tags_json: string | null }>();
		const seedTags = cleanTags(parseJsonStringArray(seed?.tags_json ?? null));
		if (seedTags.length) return seedTags;
	}
	return [];
}

// -------------------------
// Auto-assign with centroid + area gate + tags gate
// -------------------------
async function autoAssignClusterByCentroid(
	env: Env,
	feedbackId: number,
	newVec: number[],
	newArea: Area,
	newTags: string[]
): Promise<{ clusterId: number; createdNew: boolean }> {
	const clustersRes = await env.DB.prepare(`
    SELECT id, centroid_json, member_count, seed_feedback_id, area, tags_json
    FROM clusters
    WHERE member_count > 0 AND centroid_json IS NOT NULL
    ORDER BY id DESC
    LIMIT ?
  `)
		.bind(AUTO_CLUSTER_LIMIT)
		.all<{
			id: number;
			centroid_json: string | null;
			member_count: number | null;
			seed_feedback_id: number | null;
			area: string | null;
			tags_json: string | null;
		}>();

	const clusters = clustersRes.results ?? [];

	let bestClusterId: number | null = null;
	let bestScore = -1;

	for (const c of clusters) {
		if (!c.centroid_json) continue;
		if ((c.member_count ?? 0) >= MAX_CLUSTER_SIZE) continue;

		// Area gate
		let clusterArea: Area | null = null;
		if (c.area && isArea(c.area)) clusterArea = c.area;
		else if (c.seed_feedback_id) {
			const seed = await env.DB.prepare("SELECT area FROM feedback WHERE id = ?")
				.bind(c.seed_feedback_id)
				.first<{ area: string | null }>();
			if (seed?.area && isArea(seed.area)) clusterArea = seed.area;
		}
		if (!clusterArea) continue;
		if (clusterArea !== newArea) continue;

		// Tags gate (secondary)
		const clusterTags = await getClusterTags(env, c.seed_feedback_id ?? null, c.tags_json);
		const cleanedNewTags = cleanTags(newTags);

		if (clusterTags.length && cleanedNewTags.length) {
			if (tagOverlapCount(cleanedNewTags, clusterTags) < 1) continue;
		}

		let centroid: number[] | null = null;
		try {
			const parsed = JSON.parse(c.centroid_json);
			if (Array.isArray(parsed) && parsed.length > 0) centroid = parsed;
		} catch {
			centroid = null;
		}
		if (!centroid) continue;

		const score = cosineSim(newVec, centroid);
		if (score > bestScore) {
			bestScore = score;
			bestClusterId = c.id;
		}
	}

	const shouldJoin =
		bestClusterId !== null && Number.isFinite(bestScore) && bestScore >= AUTO_JOIN_THRESHOLD;

	if (!shouldJoin) {
		const title = `Cluster from seed #${feedbackId}`;

		await env.DB.prepare(`
      INSERT INTO clusters (title, created_at, seed_feedback_id, centroid_json, member_count, area, tags_json)
      VALUES (?, datetime('now'), ?, ?, 1, ?, ?)
    `)
			.bind(title, feedbackId, JSON.stringify(newVec), newArea, JSON.stringify(cleanTags(newTags ?? [])))
			.run();

		const clusterIdRow = await env.DB.prepare("SELECT last_insert_rowid() as id").first<{ id: number }>();
		const clusterId = clusterIdRow?.id;
		if (!clusterId) throw new Error("Failed to create auto cluster");

		await env.DB.prepare("INSERT OR IGNORE INTO cluster_items (cluster_id, feedback_id) VALUES (?, ?)")
			.bind(clusterId, feedbackId)
			.run();

		return { clusterId, createdNew: true };
	}

	const clusterId = bestClusterId!;

	const exists = await env.DB.prepare(
		"SELECT 1 as ok FROM cluster_items WHERE cluster_id = ? AND feedback_id = ? LIMIT 1"
	)
		.bind(clusterId, feedbackId)
		.first<{ ok: number }>();

	if (exists?.ok) {
		return { clusterId, createdNew: false };
	}

	await env.DB.prepare("INSERT OR IGNORE INTO cluster_items (cluster_id, feedback_id) VALUES (?, ?)")
		.bind(clusterId, feedbackId)
		.run();

	const row = await env.DB.prepare("SELECT centroid_json, member_count FROM clusters WHERE id = ?")
		.bind(clusterId)
		.first<{ centroid_json: string; member_count: number }>();

	if (!row?.centroid_json) {
		await env.DB.prepare("UPDATE clusters SET centroid_json = ?, member_count = 1 WHERE id = ?")
			.bind(JSON.stringify(newVec), clusterId)
			.run();

		return { clusterId, createdNew: false };
	}

	let centroid: number[] | null = null;
	try {
		const parsed = JSON.parse(row.centroid_json);
		if (Array.isArray(parsed) && parsed.length > 0) centroid = parsed;
	} catch {
		centroid = null;
	}

	const n = Number(row.member_count ?? 0);
	if (!centroid || n <= 0) {
		await env.DB.prepare("UPDATE clusters SET centroid_json = ?, member_count = 1 WHERE id = ?")
			.bind(JSON.stringify(newVec), clusterId)
			.run();
		return { clusterId, createdNew: false };
	}

	const updated = updateCentroid(centroid, n, newVec);

	await env.DB.prepare("UPDATE clusters SET centroid_json = ?, member_count = ? WHERE id = ?")
		.bind(JSON.stringify(updated), n + 1, clusterId)
		.run();

	return { clusterId, createdNew: false };
}

// -------------------------
// Worker fetch
// -------------------------
export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);

		// -------------------------
		// GET /styles.css
		// -------------------------
		if (req.method === "GET" && url.pathname === "/styles.css") {
			return new Response(
				`
:root{
  --bg:#f8fafc;
  --card:#ffffff;
  --text:#111827;
  --muted:#6b7280;
  --border:#e5e7eb;
  --link:#2563eb;
  --chip:#f1f5f9;
  --ai-bg:#f0f7ff;
  --ai-border:#bfdbfe;
}

*{ box-sizing:border-box; }

body{
  margin:0;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;
  background:var(--bg);
  color:var(--text);
  line-height:1.4;
}

.muted{ color:var(--muted); }

a{ color:var(--link); text-decoration:none; }
a:hover{ text-decoration:underline; }

.container{
  max-width:980px;
  margin:0 auto;
  padding:24px 16px 64px;
}

.stack{ display:flex; flex-direction:column; gap:12px; }

.topbar{
  display:flex;
  justify-content:space-between;
  align-items:center;
  gap:12px;
  padding:14px 16px;
  border-bottom:1px solid var(--border);
  background:rgba(255,255,255,.7);
  backdrop-filter:blur(6px);
  position:sticky;
  top:0;
  z-index:10;
}

.brand{ font-weight:700; font-size:16px; }
.navlinks{ display:flex; gap:12px; font-size:14px; flex-wrap:wrap; }

h1{ font-size:22px; margin:18px 0 10px; }
h2{ font-size:16px; margin:18px 0 10px; }

.card{
  background:var(--card);
  border:1px solid var(--border);
  border-radius:10px;
  padding:14px;
  margin:12px 0;
}

.ai-card{
  background:var(--ai-bg);
  border-color:var(--ai-border);
}

.pill{
  display:inline-block;
  padding:2px 8px;
  font-size:12px;
  border-radius:999px;
  background:var(--chip);
  border:1px solid var(--border);
  color:var(--muted);
}

.content{
  white-space:pre-wrap;
  margin-top:6px;
}

.actions{
  display:flex;
  gap:10px;
  margin-top:10px;
  flex-wrap:wrap;
}

input, textarea{
  width:100%;
  padding:10px 10px;
  border:1px solid var(--border);
  border-radius:8px;
  font-size:14px;
  background:#fff;
}
textarea{ min-height:110px; }

button{
  border:1px solid var(--border);
  background:#fff;
  padding:10px 12px;
  border-radius:10px;
  font-size:14px;
  cursor:pointer;
}

.btn-primary{
  background:var(--link);
  color:#fff;
  border-color:var(--link);
}

.btn-danger{
  border-color:#ef4444;
  color:#ef4444;
  background:#fff;
}

.btn-danger:hover{
  background:#fff5f5;
}

.btn-sm{
  padding:8px 10px;
  font-size:13px;
  border-radius:10px;
}

/* ✅ make action rows line up nicely */
.actions{ display:flex; gap:10px; margin-top:10px; flex-wrap:wrap; align-items:center; }

/* ✅ make a link look like a button (for consistent action rows) */
.btn-link{
  display:inline-flex;
  align-items:center;
  padding:8px 10px;
  font-size:13px;
  border-radius:10px;
  border:1px solid var(--border);
  background:#fff;
  color:var(--link);
  text-decoration:none;
}

.btn-link:hover{
  text-decoration:none;
  background:#f8fafc;
}



`,
				{ headers: { "Content-Type": "text/css; charset=utf-8" } }
			);
		}

		// -------------------------
		// GET /
		// -------------------------
		if (req.method === "GET" && url.pathname === "/") {
      const page = parsePage(url);
    const offset = (page - 1) * FEEDBACK_PAGE_SIZE;

const countRow = await env.DB.prepare(
  "SELECT COUNT(*) as n FROM feedback WHERE resolved_at IS NULL"
).first<{ n: number }>();
const total = countRow?.n ?? 0;

// paged unresolved (oldest → newest)
const list = await env.DB.prepare(`
  SELECT id, source, content, created_at, area, tags_json, resolved_at
  FROM feedback
  WHERE resolved_at IS NULL
  ORDER BY id ASC
  LIMIT ? OFFSET ?
`).bind(FEEDBACK_PAGE_SIZE, offset).all<{
  id: number;
  source: string;
  content: string;
  created_at: string;
  area: string | null;
  tags_json: string | null;
  resolved_at: string | null;
}>();


const notice =
total < 2
  ? `<div class="card"><p><b>Demo note:</b> Add a few more feedback items to see “Find similar” results and richer clusters.</p></div>`
  : "";

    

			const rows =
				(list.results ?? [])
					.map((r) => {
						const area = r.area && isArea(r.area) ? r.area : "Other";
						const tags = cleanTags(parseJsonStringArray(r.tags_json)).slice(0, 4);
						const tagsPills = tags.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join(" ");

						return `
<li class="card">
  <div class="actions" style="justify-content:space-between;">
    <div class="actions" style="gap:8px; margin:0; flex-wrap:wrap;">
      <span class="pill">#${r.id}</span>
      <span class="pill">${escapeHtml(r.source)}</span>
      <span class="pill">${escapeHtml(area)}</span>
      ${tagsPills}
    </div>
    <small>${escapeHtml(r.created_at)}</small>
  </div>

  <div class="content">${escapeHtml(r.content)}</div>

<div class="actions">
  <a class="btn-link btn-sm" href="/similar?id=${r.id}">Find similar</a>

  <form method="POST" action="/feedback/resolve" style="margin:0;">
    <input type="hidden" name="id" value="${r.id}" />
    <button class="btn-danger btn-sm" type="submit">Resolved</button>
  </form>
</div>


</li>`;
					})
					.join("") || "";

			const inner = `
<h1>Feedback Ladder</h1>

<div class="card">
  <h2 style="margin-top:0;">Add Feedback</h2>
  <form method="POST" action="/feedback">
    <label>Source</label>
    <input name="source" required maxlength="80" />

    <div style="height:10px;"></div>

    <label>Content</label>
    <textarea name="content" required></textarea>

    <div class="actions">
      <button class="btn-primary" type="submit">Add Feedback</button>
    </div>
  </form>
</div>

${notice}

<h2>Latest Feedback</h2>
<ol style="list-style:none; padding-left:0; margin:0;">
  ${rows || `<li class="card"><i>No feedback yet.</i></li>`}
</ol>
${paginationHtml("/", page, total, FEEDBACK_PAGE_SIZE)}
`;

			return html(pageShell("Feedback Ladder", inner));
		}

		// -------------------------
		// POST /feedback
		// -------------------------
		if (req.method === "POST" && url.pathname === "/feedback") {
			const form = await req.formData();
			const source = String(form.get("source") ?? "").trim();
			const content = String(form.get("content") ?? "").trim();

			const contentNoSpaces = content.replace(/\s+/g, "");
			const uniqueChars = new Set(contentNoSpaces.toLowerCase()).size;

			if (content.length < 20 || contentNoSpaces.length < 15 || uniqueChars < 6) {
				return new Response("Feedback too short / low-signal. Please add a bit more detail.", { status: 400 });
			}

			if (!source || !content) {
				return new Response("Missing source or content", { status: 400 });
			}

			await env.DB.prepare("INSERT INTO feedback (source, content, created_at) VALUES (?, ?, datetime('now'))")
				.bind(source, content)
				.run();

			const idRow = await env.DB.prepare("SELECT last_insert_rowid() as id").first<{ id: number }>();
			const id = idRow?.id;
			if (!id) return new Response("Failed to get inserted id", { status: 500 });

			let area: Area = "Other";
			let tags: string[] = [];
			let embedText = `passage: Channel=${source}. Feedback=${content}`;

			try {
				const norm = await normalizeForEmbedding(env, source, content);
				if (norm) {
					area = norm.area;
					tags = cleanTags(norm.tags ?? []);
					embedText = `passage: area=${norm.area}. feature=${norm.feature}. tags=${tags.join(
						", "
					)}. keywords=${norm.keywords.join(", ")}. summary=${norm.summary}`;
				} else {
					area = guessAreaFallback(`${source} ${content}`);
					tags = deriveTagsFromKeywordsAndText([], `${source} ${content}`);
				}
			} catch (e: any) {
				console.log("normalizeForEmbedding failed:", e?.message ?? e);
				area = guessAreaFallback(`${source} ${content}`);
				tags = deriveTagsFromKeywordsAndText([], `${source} ${content}`);
			}

			// persist area + tags on feedback
			try {
				await env.DB.prepare("UPDATE feedback SET area = ?, tags_json = ? WHERE id = ?")
					.bind(area, JSON.stringify(tags ?? []), id)
					.run();
			} catch (e: any) {
				console.log("failed to store feedback.area/tags:", e?.message ?? e);
			}

			// ✅ Option A: quarantine "Other" — store only, no embeddings, no clustering
			if (area === "Other") {
				const obj = { id, source, content, created_at: new Date().toISOString() };
				await env.FEEDBACK_BUCKET.put(`${id}.json`, JSON.stringify(obj), {
					httpMetadata: { contentType: "application/json" },
				});
				return redirect("/");
			}

			// --- Embedding + clustering: best-effort (never hard-fail the request) ---
			let vector: number[] | null = null;

			try {
				const emb = (await env.AI.run("@cf/baai/bge-base-en-v1.5", {
					text: [embedText],
				})) as EmbeddingResponse;

				const v = emb?.data?.[0];
				if (v && Array.isArray(v) && v.length > 0) vector = v;
			} catch (e: any) {
				console.log("Embedding failed (non-fatal):", e);
				vector = null;
			}

			if (vector) {
				try {
					await env.DB.prepare(
						"INSERT OR REPLACE INTO feedback_embeddings (feedback_id, embedding_json) VALUES (?, ?)"
					)
						.bind(id, JSON.stringify(vector))
						.run();
				} catch (e: any) {
					console.log("failed to store embedding_json (non-fatal):", e?.message ?? e);
				}

				try {
					await autoAssignClusterByCentroid(env, id, vector, area, tags);
				} catch (e: any) {
					console.log("autoAssignClusterByCentroid failed (non-fatal):", e?.message ?? e);
				}
			} else {
				console.log("Skipping clustering: no embedding vector available.");
			}

			// Always write to R2 regardless of embedding/clustering
			const obj = { id, source, content, created_at: new Date().toISOString() };
			await env.FEEDBACK_BUCKET.put(`${id}.json`, JSON.stringify(obj), {
				httpMetadata: { contentType: "application/json" },
			});

			return redirect("/");
		}


    // -------------------------
// POST /feedback/resolve
// -------------------------
if (req.method === "POST" && url.pathname === "/feedback/resolve") {
  const form = await req.formData();
  const id = Number(form.get("id"));

  if (!Number.isFinite(id) || id <= 0) {
    return new Response("Missing or invalid id", { status: 400 });
  }

  await env.DB.prepare("UPDATE feedback SET resolved_at = datetime('now') WHERE id = ?")
    .bind(id)
    .run();

  return redirect(req.headers.get("referer") || "/");
}

// -------------------------
// POST /feedback/unresolve
// -------------------------
if (req.method === "POST" && url.pathname === "/feedback/unresolve") {
  const form = await req.formData();
  const id = Number(form.get("id"));

  if (!Number.isFinite(id) || id <= 0) {
    return new Response("Missing or invalid id", { status: 400 });
  }

  await env.DB.prepare("UPDATE feedback SET resolved_at = NULL WHERE id = ?")
    .bind(id)
    .run();

  return redirect(req.headers.get("referer") || "/");
}

// -------------------------
// POST /cluster/resolve
// -------------------------


if (req.method === "POST" && url.pathname === "/cluster/resolve") {
  const form = await req.formData();
  const id = Number(form.get("id"));

  if (!Number.isFinite(id) || id <= 0) {
    return new Response("Missing or invalid cluster id", { status: 400 });
  }

  await env.DB.prepare("UPDATE clusters SET resolved_at = datetime('now') WHERE id = ?")
    .bind(id)
    .run();

  return redirect(req.headers.get("referer") || "/clusters");
}

// -------------------------
// POST /cluster/unresolve
// -------------------------
if (req.method === "POST" && url.pathname === "/cluster/unresolve") {
  const form = await req.formData();
  const id = Number(form.get("id"));

  if (!Number.isFinite(id) || id <= 0) {
    return new Response("Missing or invalid cluster id", { status: 400 });
  }

  await env.DB.prepare("UPDATE clusters SET resolved_at = NULL WHERE id = ?")
    .bind(id)
    .run();

  return redirect(req.headers.get("referer") || "/clusters");
}





		// -------------------------
		// GET /similar?id=...
		// -------------------------
		if (req.method === "GET" && url.pathname === "/similar") {
			const idParam = url.searchParams.get("id");
			const id = Number(idParam);

			if (!idParam || !Number.isFinite(id) || id <= 0) {
				return new Response("Missing or invalid id", { status: 400 });
			}

			const seed = await env.DB.prepare(
				"SELECT id, source, content, created_at, area, tags_json FROM feedback WHERE id = ?"
			)
				.bind(id)
				.first<{ id: number; source: string; content: string; created_at: string; area: string | null; tags_json: string | null }>();

			if (!seed) return new Response("Feedback not found", { status: 404 });

      
      const seedArea: Area =
  seed.area && isArea(seed.area) ? seed.area : guessAreaFallback(`${seed.source} ${seed.content}`);

// ✅ Quarantine: don't run similarity for Other
if (seedArea === "Other") {
  const seedHtml = `
<div class="card">
  <div class="actions" style="justify-content:space-between;">
    <div><b>Seed</b> <span class="pill">#${seed.id} • ${escapeHtml(seed.source)}</span> <span class="pill">Other</span></div>
    <small>${escapeHtml(seed.created_at)}</small>
  </div>
  <div class="content">${escapeHtml(seed.content)}</div>
</div>
`;
  const inner = `
<h1>Find similar</h1>
${seedHtml}
<div class="card">
  <p class="muted" style="margin:0;">
    This feedback is categorized as <b>Other</b> and is excluded from similarity search.
  </p>
</div>
<div class="actions"><a href="/">Back</a></div>
`;
  return html(pageShell("Similar feedback", inner));
}


			let queryText = `query: ${seed.content}`;
			try {
				const norm = await normalizeForEmbedding(env, seed.source, seed.content);
				if (norm) {
					const t = cleanTags(norm.tags ?? []);
					queryText = `query: area=${norm.area}. tags=${t.join(", ")}. feature=${norm.feature}. keywords=${norm.keywords.join(
						", "
					)}. summary=${norm.summary}`;
				} else {
          const seedTags = cleanTags(parseJsonStringArray(seed.tags_json));
          queryText = `query: area=${seedArea}. tags=${seedTags.join(", ")}. Feedback=${seed.content}`;
				}
			} catch (e: any) {
				console.log("normalizeForEmbedding (similar) failed:", e?.message ?? e);

  const seedTags = cleanTags(parseJsonStringArray(seed.tags_json));
  queryText = `query: area=${seedArea}. tags=${seedTags.join(", ")}. Feedback=${seed.content}`;
			}

			const seedEmb = (await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: [queryText] })) as EmbeddingResponse;
			const seedVec = seedEmb?.data?.[0];
			if (!seedVec || !Array.isArray(seedVec) || seedVec.length === 0) {
				return new Response("Seed embedding failed", { status: 500 });
			}

      const candidates = await env.DB.prepare(`
        SELECT f.id as id, f.source as source, f.content as content, f.created_at as created_at,
               e.embedding_json as embedding_json
        FROM feedback f
        JOIN feedback_embeddings e ON e.feedback_id = f.id
        WHERE f.id != ?
          AND f.area = ?
        ORDER BY f.id DESC
        LIMIT 100
      `)
        .bind(id, seedArea)
        .all<{
          id: number;
          source: string;
          content: string;
          created_at: string;
          embedding_json: string;
        }>();
      

			const TOP_N = 5;
			const THRESH = CLUSTER_THRESHOLD;

			const scored: Array<{
				id: number;
				source: string;
				content: string;
				created_at: string;
				score: number;
			}> = [];

			for (const c of candidates.results ?? []) {
				let vec: number[] | null = null;
				try {
					vec = JSON.parse(c.embedding_json);
				} catch {
					vec = null;
				}
				if (!vec || !Array.isArray(vec) || vec.length === 0) continue;

				const score = cosineSim(seedVec, vec);
				scored.push({ id: c.id, source: c.source, content: c.content, created_at: c.created_at, score });
			}

			scored.sort((a, b) => b.score - a.score);

			const seedTags = cleanTags(parseJsonStringArray(seed.tags_json)).slice(0, 4);
			const seedTagPills = seedTags.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join(" ");

			const seedHtml = `
<div class="card">
  <div class="actions" style="justify-content:space-between;">
    <div><b>Seed</b> <span class="pill">#${seed.id} • ${escapeHtml(seed.source)}</span> <span class="pill">${escapeHtml(seedArea)}</span> ${seedTagPills}</div>
    <small>${escapeHtml(seed.created_at)}</small>
  </div>
  <div class="content">${escapeHtml(seed.content)}</div>
</div>
`;

			const CONFIDENT_TOP1 = 0.75;
			const bestAboveThresh = scored.find((x) => x.score >= THRESH)?.score ?? 0;

			if (bestAboveThresh < CONFIDENT_TOP1) {
				const inner = `
<h1>Find similar</h1>
${seedHtml}
<div class="card"><p><i>No confident matches yet.</i> Add more feedback, or lower the threshold.</p></div>
<div class="actions"><a href="/">Back</a></div>
`;
				return html(pageShell("Similar feedback", inner));
			}

			const filtered = scored.filter((x) => x.score >= THRESH).slice(0, TOP_N);
			if (filtered.length >= 2) {
				const gap = filtered[0].score - filtered[filtered.length - 1].score;
				if (gap > 0.12) filtered.length = Math.min(filtered.length, 3);
			}

			const resultsHtml =
				filtered.length === 0
					? `<div class="card"><p><i>No similar items above threshold yet.</i> Add more feedback or lower the threshold.</p></div>`
					: `<ol style="list-style:none; padding-left:0; margin:0;">
          ${filtered
						.map(
							(r) => `
<li class="card">
  <div class="actions" style="justify-content:space-between;">
    <div><b>#${r.id}</b> <span class="pill">${escapeHtml(r.source)}</span></div>
    <small>${escapeHtml(r.created_at)}</small>
  </div>
  <div class="content">${escapeHtml(r.content)}</div>
  <div class="actions">
    <small>similarity: <b>${r.score.toFixed(3)}</b> · threshold ${THRESH}</small>
  </div>
</li>
`
						)
						.join("")}
        </ol>`;

			const inner = `
<h1>Find similar</h1>
${seedHtml}

<div class="card">
  <p class="muted" style="margin:0;">
    Using cosine similarity on Workers AI embeddings. Top ${TOP_N} above threshold ${THRESH}.
  </p>
</div>

${resultsHtml}

<div class="actions"><a href="/">Back</a></div>
`;

			return html(pageShell("Similar feedback", inner));
		}

		// -------------------------
		// GET /clusters
		// -------------------------
		if (req.method === "GET" && url.pathname === "/clusters") {
      const page = parsePage(url);
      const offset = (page - 1) * CLUSTERS_PAGE_SIZE;

      const countRow = await env.DB.prepare(
        "SELECT COUNT(*) as n FROM clusters WHERE resolved_at IS NULL"
      ).first<{ n: number }>();
      const total = countRow?.n ?? 0;
      
      const clustersRes = await env.DB.prepare(
        "SELECT id, title, created_at, area, tags_json, resolved_at FROM clusters WHERE resolved_at IS NULL ORDER BY id ASC LIMIT ? OFFSET ?"
      )
        .bind(CLUSTERS_PAGE_SIZE, offset)
        .all<{
          id: number;
          title: string;
          created_at: string;
          area: string | null;
          tags_json: string | null;
          resolved_at: string | null;
        }>();
      
      

			const clusters = clustersRes.results ?? [];

			const enriched: Array<{
				id: number;
				title: string;
				created_at: string;
				area: string | null;
				tags_json: string | null;
				n: number;
				previews: string[];
			}> = [];

			for (const c of clusters) {
				const countRow = await env.DB.prepare("SELECT COUNT(*) as n FROM cluster_items WHERE cluster_id = ?")
					.bind(c.id)
					.first<{ n: number }>();

				const n = Number(countRow?.n ?? 0);

				const previewRes = await env.DB.prepare(
					`
      SELECT f.content
      FROM cluster_items ci
      JOIN feedback f ON f.id = ci.feedback_id
      WHERE ci.cluster_id = ?
      ORDER BY f.id DESC
      LIMIT ?
      `
				)
					.bind(c.id, CLUSTER_PREVIEW_QUOTES)
					.all<{ content: string }>();

				const previews = (previewRes.results ?? []).map((r) => r.content);

				let title = c.title ?? "";
				if (isPlaceholderClusterTitle(title)) {
					const titleQuotesRes = await env.DB.prepare(
						`
        SELECT f.content
        FROM cluster_items ci
        JOIN feedback f ON f.id = ci.feedback_id
        WHERE ci.cluster_id = ?
        ORDER BY f.id DESC
        LIMIT ?
        `
					)
						.bind(c.id, CLUSTER_TITLE_QUOTE_COUNT)
						.all<{ content: string }>();

					const titleQuotes = (titleQuotesRes.results ?? []).map((r) => r.content);

					if (titleQuotes.length > 0) {
						try {
							title = await generateClusterTitle(env, titleQuotes);
							await env.DB.prepare("UPDATE clusters SET title = ? WHERE id = ?").bind(title, c.id).run();
						} catch {
							title = c.title ?? "Cluster";
						}
					}
				}

				enriched.push({
					id: c.id,
					title,
					created_at: c.created_at,
					area: c.area ?? "Other",
					tags_json: c.tags_json ?? null,
					n,
					previews,
				});
			}

			const inner = `
<h1>Clusters</h1>
<div class="card">
  <p class="muted" style="margin:0;">
    Clusters group feedback with similar meaning to help surface root causes.
  </p>
</div>

${
	enriched.length === 0
		? `<div class="card"><p>No clusters yet. Add feedback to create clusters automatically.</p></div>`
		: `<div class="stack">
      ${enriched
				.map((c) => {
					const tags = cleanTags(parseJsonStringArray(c.tags_json)).slice(0, 4);
					const tagsPills = tags.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join(" ");

					const previewHtml =
						c.previews.length === 0
							? `<div class="muted"><em>No preview quotes found.</em></div>`
							: c.previews
									.map((q) => {
										const short = q.length > 180 ? q.slice(0, 180) + "…" : q;
										return `<div class="content">“${escapeHtml(short)}”</div>`;
									})
									.join("");

					return `
<div class="card">
  <div class="actions" style="justify-content:space-between;">
    <div style="flex:1;">
      <b>${escapeHtml(c.title)}</b>
      <span class="pill">#${c.id}</span>
      <span class="pill">${escapeHtml(c.area ?? "Other")}</span>
      ${tagsPills}
    </div>
    <small>${escapeHtml(c.created_at ?? "")}</small>
  </div>
  <div class="actions">
    <span class="pill">${c.n} item(s)</span>
  </div>
  ${previewHtml}
<div class="actions" style="align-items:center;">
  <a href="/cluster/${c.id}">View cluster</a>

  <form method="POST" action="/cluster/resolve" style="margin:0;">
    <input type="hidden" name="id" value="${c.id}" />
    <button class="btn-danger btn-sm" type="submit">Resolved</button>
  </form>
</div>
</div>`;
				})
				.join("")}
    </div>`
}
${paginationHtml("/clusters", page, total, CLUSTERS_PAGE_SIZE)}

`;

			return html(pageShell("Clusters", inner));
		}

		// -------------------------
		// GET /cluster/:id
		// -------------------------
		if (req.method === "GET" && url.pathname.startsWith("/cluster/")) {
			if (url.pathname === "/cluster/create") return new Response("Not Found", { status: 404 });

			const parts = url.pathname.split("/");
			const idStr = parts[2] ?? "";
			const clusterId = Number(idStr);

			if (!idStr || !Number.isFinite(clusterId) || clusterId <= 0) {
				return new Response("Missing or invalid cluster id", { status: 400 });
			}

			const cluster = await env.DB.prepare("SELECT id, title, created_at, area, tags_json, seed_feedback_id FROM clusters WHERE id = ?")
				.bind(clusterId)
				.first<{ id: number; title: string; created_at: string; area: string | null; tags_json: string | null; seed_feedback_id: number | null }>();

			if (!cluster) return new Response("Cluster not found", { status: 404 });

      const itemsRes = await env.DB.prepare(
        `
          SELECT f.id, f.source, f.content, f.created_at, f.area, f.tags_json, f.resolved_at
          FROM cluster_items ci
          JOIN feedback f ON f.id = ci.feedback_id
          WHERE ci.cluster_id = ?
            AND f.resolved_at IS NULL
          ORDER BY f.id DESC
        `
      )
        .bind(clusterId)
        .all<{
          id: number;
          source: string;
          content: string;
          created_at: string;
          area: string | null;
          tags_json: string | null;
          resolved_at: string | null;
        }>();
      

			const items = itemsRes.results ?? [];

			const centroidRow = await env.DB.prepare("SELECT centroid_json FROM clusters WHERE id = ?")
				.bind(clusterId)
				.first<{ centroid_json: string | null }>();

			let centroid: number[] | null = null;
			try {
				if (centroidRow?.centroid_json) {
					const parsed = JSON.parse(centroidRow.centroid_json);
					if (Array.isArray(parsed) && parsed.length > 0) centroid = parsed;
				}
			} catch {
				centroid = null;
			}

			let ladderItems = items.slice(0, 5);

			if (centroid) {
				const ids = items.map((x) => x.id);
				const placeholders = ids.map(() => "?").join(",");

				const embRes = await env.DB.prepare(
					`SELECT feedback_id, embedding_json FROM feedback_embeddings WHERE feedback_id IN (${placeholders})`
				)
					.bind(...ids)
					.all<{ feedback_id: number; embedding_json: string }>();

				const embMap = new Map<number, number[]>();
				for (const r of embRes.results ?? []) {
					try {
						const v = JSON.parse(r.embedding_json);
						if (Array.isArray(v) && v.length > 0) embMap.set(r.feedback_id, v);
					} catch {}
				}

				const scored = items
					.map((it) => {
						const v = embMap.get(it.id);
						const s = v ? cosineSim(v, centroid!) : -1;
						return { it, s };
					})
					.filter((x) => x.s >= 0)
					.sort((a, b) => b.s - a.s);

				ladderItems = scored.slice(0, 5).map((x) => x.it);
			}

			const ladderQuotes = ladderItems.map((f) => `Source=${f.source}. Feedback=${f.content}`);

			let ladderHtml = "";
			if (ladderQuotes.length === 0) {
				ladderHtml = `
<section class="card ai-card">
  <h2 style="margin-top:0;">AI Insight: Root-Cause Ladder</h2>
  <p>Not enough data yet. Add feedback items to this cluster to generate insights.</p>
</section>`;
			} else {
				try {
					const ladder = await generateRootCauseLadder(env, ladderQuotes);
					ladderHtml = renderLadderHtml(ladder);
				} catch (e: any) {
					console.log("generateRootCauseLadder error:", e);

					const fallback: RootCauseLadder = {
						symptom: "Users are blocked or slowed down by recurring friction in this area.",
						cause: "AI analysis temporarily unavailable; likely due to unclear workflow or missing guidance in product/docs.",
						fixLever: "Other",
						confidence: "Low",
						confidenceNote:
							"Retry later; if it persists, check Workers AI binding, limits, and logs for the underlying error.",
					};

					const errJson = {
						message: e?.message,
						name: e?.name,
						stack: e?.stack,
						cause: e?.cause,
						code: (e as any)?.code,
					};

					ladderHtml = `
${renderLadderHtml(fallback)}
<section class="card ai-card">
  <details>
    <summary class="muted" style="cursor:pointer;">Debug: AI error details</summary>
    <pre style="white-space:pre-wrap; margin-top:8px;">${escapeHtml(JSON.stringify(errJson, null, 2))}</pre>
  </details>
</section>`;
				}
			}

			const clusterTags = cleanTags(parseJsonStringArray(cluster.tags_json)).slice(0, 4);
			const clusterTagPills = clusterTags.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join(" ");

			const itemsHtml =
				items.length === 0
					? `<div class="card"><p>No items found for this cluster.</p></div>`
					: `<div class="stack">
        ${items
					.map((f) => {
						const t = cleanTags(parseJsonStringArray(f.tags_json)).slice(0, 4);
						const tp = t.map((x) => `<span class="pill">${escapeHtml(x)}</span>`).join(" ");
						const a = f.area && isArea(f.area) ? f.area : "Other";
            return `
            <div class="card">
              <div class="actions" style="justify-content:space-between;">
                <div class="actions" style="gap:8px; margin:0; flex-wrap:wrap;">
                  <span class="pill">#${f.id}</span>
                  <span class="pill">${escapeHtml(f.source)}</span>
                  <span class="pill">${escapeHtml(a)}</span>
                  ${tp}
                </div>
            
                <div class="actions" style="gap:8px; margin:0; align-items:center;">
                  <small>${escapeHtml(f.created_at)}</small>
            
<form method="POST" action="/feedback/resolve" style="margin:0;">
  <input type="hidden" name="id" value="${f.id}" />
  <button class="btn-danger btn-sm" type="submit">Resolved</button>
</form>

                </div>
              </div>
            
              <div class="content">${escapeHtml(f.content)}</div>
            </div>`;
            
					})
					.join("")}
      </div>`;

      const inner = `
<div class="actions">
  <a class="btn-link" href="/clusters">Back to clusters</a>
  <a class="btn-link" href="/">Home</a>

  <form method="POST" action="/cluster/resolve" style="margin:0;">
    <input type="hidden" name="id" value="${clusterId}" />
    <button class="btn-danger btn-sm" type="submit">Resolved</button>
  </form>
</div>

      
      <h1>${escapeHtml(cluster.title ?? "")} <span class="pill">#${clusterId}</span> <span class="pill">${escapeHtml(cluster.area ?? "Other")}</span> ${clusterTagPills}</h1>
      <div class="card">
        <small>Created: ${escapeHtml(cluster.created_at ?? "")}</small>
      </div>
      
      ${ladderHtml}
      
      <h2>Feedback items</h2>
      ${itemsHtml}
      `;
      

			return html(pageShell(`Cluster #${clusterId}`, inner));
		}

		// -------------------------
		// GET /r2/:key
		// -------------------------
		if (req.method === "GET" && url.pathname.startsWith("/r2/")) {
			const key = url.pathname.replace("/r2/", "");
			const obj = await env.FEEDBACK_BUCKET.get(key);
			if (!obj) return new Response("Not found", { status: 404 });
			return new Response(await obj.text(), { headers: { "Content-Type": "application/json" } });
		}

		return new Response("Not Found", { status: 404 });
	},
};
