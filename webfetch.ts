/**
 * WebFetch Extension for pi
 * 
 * Fetches content from URLs and returns clean markdown - extracting main content from
 * HTML pages while removing navigation, ads, sidebars, and other noise.
 * 
 * Features:
 * - Uses @mozilla/readability for clean content extraction
 * - Special handling for GitHub (raw API for READMEs, issues, PRs, files)
 * - Falls back to basic HTML parsing if readability fails
 * - Slash command `/webfetch <url> <path>` to fetch and save directly to a file
 * 
 * Usage:
 * 1. Copy to ~/.pi/agent/extensions/webfetch.ts or .pi/extensions/webfetch.ts
 * 2. Use the webfetch tool in your prompts, or /webfetch command in the editor
 */

import type { ExtensionAPI, TruncationResult } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { writeFileSync, mkdirSync } from "fs";
import { writeFile } from "fs/promises";
import { dirname, resolve } from "path";

// ============
// Configuration
// ============

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT = 30 * 1000;
const MAX_TIMEOUT = 120 * 1000;

// ============
// Types
// ============

interface WebFetchDetails {
	url: string;
	finalUrl?: string;
	title?: string;
	extractor: string;
	timeout: number;
	contentLength?: number;
	truncation?: TruncationResult;
	contentType?: string;
}

interface FetchResult {
	text: string;
	title?: string;
	extractor: string;
	contentType: string;
	finalUrl: string;
}

// ============
// Linkedom + Readability imports (lazy loaded)
// ============

type ParseHtmlFn = (html: string) => { document: Document };
type ReadabilityConstructor = new (
	document: Document,
	options: { charThreshold: number },
) => { parse: () => { content?: string; textContent?: string | null; title?: string | null } | null };

let readabilityDepsPromise: Promise<{ parseHTML: ParseHtmlFn; Readability: ReadabilityConstructor }> | undefined;

async function loadReadabilityDeps(): Promise<{ parseHTML: ParseHtmlFn; Readability: ReadabilityConstructor }> {
	if (!readabilityDepsPromise) {
		readabilityDepsPromise = Promise.all([
			import("linkedom") as Promise<{ parseHTML: ParseHtmlFn }>,
			import("@mozilla/readability") as Promise<{ Readability: ReadabilityConstructor }>,
		]).then(([linkedom, readability]) => ({
			parseHTML: linkedom.parseHTML,
			Readability: readability.Readability,
		}));
	}
	return readabilityDepsPromise;
}

// ============
// Content Extraction
// ============

/**
 * Extract clean content from HTML using Readability
 */
async function extractWithReadability(
	html: string,
	url: string,
	extractMode: "markdown" | "text",
): Promise<{ text: string; title?: string } | null> {
	try {
		const { parseHTML, Readability } = await loadReadabilityDeps();
		const { document } = parseHTML(html);
		
		// Set baseURI for relative link resolution (best effort)
		try {
			(document as { baseURI?: string }).baseURI = url;
		} catch {
			// Best effort
		}

		const reader = new Readability(document, { charThreshold: 0 });
		const parsed = reader.parse();
		
		if (!parsed?.content) {
			return null;
		}

		const title = parsed.title || undefined;
		
		if (extractMode === "text") {
			const text = normalizeWhitespace(stripInvisible(parsed.textContent ?? ""));
			return text ? { text, title } : null;
		}

		// Convert content HTML to markdown
		const rendered = htmlToMarkdown(parsed.content);
		const text = stripInvisibleUnicode(rendered.text);
		return text ? { text, title: title ?? rendered.title } : null;
	} catch {
		return null;
	}
}

/**
 * Fallback: basic HTML to markdown extraction
 */
function extractBasicHtml(html: string, extractMode: "markdown" | "text"): { text: string; title?: string } | null {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? normalizeWhitespace(stripTags(titleMatch[1])) : undefined;

	let text = html
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, "");

	// Convert links
	text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, body) => {
		const label = normalizeWhitespace(stripTags(body));
		if (!label) return href;
		return `[${label}](${href})`;
	});

	// Convert headers
	text = text.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, body) => {
		const prefix = "#".repeat(Math.max(1, Math.min(6, parseInt(level, 10))));
		const label = normalizeWhitespace(stripTags(body));
		return `\n${prefix} ${label}\n`;
	});

	// Convert list items
	text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, body) => {
		const label = normalizeWhitespace(stripTags(body));
		return label ? `\n- ${label}` : "";
	});

	// Break tags
	text = text.replace(/<(br|hr)\s*\/?>/gi, "\n");
	text = text.replace(/<\/(p|div|section|article|header|footer|table|tr|ul|ol)>/gi, "\n");

	// Strip remaining tags
	text = stripTags(text);
	text = normalizeWhitespace(text);

	if (extractMode === "text") {
		const textOnly = markdownToText(text);
		return textOnly ? { text: textOnly, title } : null;
	}

	return text ? { text, title } : null;
}

// ============
// GitHub Special Handling
// ============

interface GitHubRepoInfo {
	owner: string;
	repo: string;
	path: string;
	isRaw: boolean;
}

// Matches github.com repo URLs, capturing the file path for tree/blob/raw links
const GITHUB_URL_RE =
	/^https?:\/\/(?:www\.)?github\.com\/(?<owner>[^\/]+)\/(?<repo>[^\/]+?)(?:\/(?<kind>tree|blob|raw)\/[^\/]+(?:\/(?<path>.+))?)?(?:\/(?:issues|pull)\/(?<num>\d+))?\/?$/;

/**
 * Parse GitHub URL to extract repo info
 */
function parseGitHubUrl(url: string): GitHubRepoInfo | null {
	const match = url.match(GITHUB_URL_RE);
	if (!match?.groups) return null;
	const { owner, repo, kind, path } = match.groups;
	return {
		owner,
		repo,
		// Strip query strings and anchors from the file path
		path: path ? path.split(/[?#]/)[0] : "",
		isRaw: kind === "raw",
	};
}

/**
 * Fetch content from GitHub using raw API
 */
async function fetchGitHubContent(url: string): Promise<string | null> {
	const parsed = parseGitHubUrl(url);
	if (!parsed) return null;

	const { owner, repo, path } = parsed;

	// For tree/repo root, fetch README
	if (!path || path === "") {
		try {
			const repoResp = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
				headers: {
					"Accept": "application/vnd.github.v3+json",
					"User-Agent": "pi-coding-agent",
				},
			});
			if (!repoResp.ok) return null;
			const repoData = await repoResp.json() as { default_branch?: string };
			const defaultBranch = repoData.default_branch || "main";

			const readmeResp = await fetch(
				`https://api.github.com/repos/${owner}/${repo}/readme`,
				{
					headers: {
						"Accept": "application/vnd.github.v3.raw+json",
						"User-Agent": "pi-coding-agent",
					},
				}
			);
			if (readmeResp.ok) {
				return await readmeResp.text();
			}
		} catch {
			return null;
		}
		return null;
	}

	// For specific issues/PRs
	if (url.includes("/issues/")) {
		const issueNum = url.split("/issues/")[1]?.split("/")[0];
		if (issueNum) {
			const resp = await fetch(
				`https://api.github.com/repos/${owner}/${repo}/issues/${issueNum}`,
				{
					headers: {
						"Accept": "application/vnd.github.v3+json",
						"User-Agent": "pi-coding-agent",
					},
				}
			);
			if (resp.ok) {
				const data = await resp.json() as {
					title?: string;
					number?: number;
					user?: { login?: string };
					labels?: Array<{ name: string }>;
					state?: string;
					body?: string | null;
				};
				let md = `# ${data.title}\n\n`;
				md += `**#${data.number}** by ${data.user?.login || "unknown"}\n`;
				md += `Labels: ${data.labels?.map((l) => l.name).join(", ") || "none"}\n`;
				md += `State: ${data.state}\n\n`;
				md += `---\n\n`;
				md += data.body || "(no description)";
				return md;
			}
		}
		return null;
	}

	if (url.includes("/pull/")) {
		const prNum = url.split("/pull/")[1]?.split("/")[0];
		if (prNum) {
			const resp = await fetch(
				`https://api.github.com/repos/${owner}/${repo}/pulls/${prNum}`,
				{
					headers: {
						"Accept": "application/vnd.github.v3+json",
						"User-Agent": "pi-coding-agent",
					},
				}
			);
			if (resp.ok) {
				const data = await resp.json() as {
					title?: string;
					number?: number;
					user?: { login?: string };
					state?: string;
					draft?: boolean;
					base?: { ref?: string };
					head?: { ref?: string };
					labels?: Array<{ name: string }>;
					body?: string | null;
				};
				let md = `# ${data.title}\n\n`;
				md += `**PR #${data.number}** by ${data.user?.login || "unknown"}\n`;
				md += `State: ${data.state} | Draft: ${data.draft}\n`;
				md += `Base: ${data.base?.ref} ← Head: ${data.head?.ref}\n`;
				md += `Labels: ${data.labels?.map((l) => l.name).join(", ") || "none"}\n\n`;
				md += `---\n\n`;
				md += data.body || "(no description)";
				return md;
			}
		}
		return null;
	}

	// For raw file content
	if (parsed.isRaw || url.includes("/blob/")) {
		const filePath = path;
		if (filePath) {
			const resp = await fetch(
				`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`,
				{
					headers: {
						"Accept": "application/vnd.github.v3.raw+json",
						"User-Agent": "pi-coding-agent",
					},
				}
			);
			if (resp.ok) {
				const data = await resp.text();
				return `\`\`\`${getCodeLanguage(filePath)}\n${data}\n\`\`\``;
			}
		}
	}

	return null;
}

function getCodeLanguage(path: string): string {
	const ext = path.split(".").pop()?.toLowerCase();
	const langMap: Record<string, string> = {
		js: "javascript",
		ts: "typescript",
		jsx: "jsx",
		tsx: "tsx",
		py: "python",
		rb: "ruby",
		go: "go",
		rs: "rust",
		java: "java",
		kt: "kotlin",
		c: "c",
		cpp: "cpp",
		cs: "csharp",
		html: "html",
		css: "css",
		scss: "scss",
		json: "json",
		yaml: "yaml",
		yml: "yaml",
		md: "markdown",
		sh: "bash",
		bash: "bash",
	};
	return langMap[ext || ""] || "";
}

// ============
// HTML Utilities
// ============

function decodeEntities(value: string): string {
	return value
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
		.replace(/&#(\d+);/gi, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function stripTags(value: string): string {
	return decodeEntities(value.replace(/<[^>]+>/g, ""));
}

function normalizeWhitespace(value: string): string {
	return value
		.replace(/\r/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
}

function stripInvisible(value: string): string {
	return value
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/[\u00A0]/g, " ")
		.trim();
}

function stripInvisibleUnicode(value: string): string {
	return value.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
}

function markdownToText(markdown: string): string {
	let text = markdown;
	text = text.replace(/!\[[^\]]*]\([^)]+\)/g, "");
	text = text.replace(/\[([^\]]+)]\([^)]+\)/g, "$1");
	text = text.replace(/```[\s\S]*?```/g, (block) =>
		block.replace(/```[^\n]*\n?/g, "").replace(/```/g, ""),
	);
	text = text.replace(/`([^`]+)`/g, "$1");
	text = text.replace(/^#{1,6}\s+/gm, "");
	text = text.replace(/^\s*[-*+]\s+/gm, "");
	text = text.replace(/^\s*\d+\.\s+/gm, "");
	return normalizeWhitespace(text);
}

// Simple HTML to Markdown for content rendered from readability
function htmlToMarkdown(html: string): { text: string; title?: string } {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? normalizeWhitespace(stripTags(titleMatch[1])) : undefined;

	let text = html
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, "");

	// Links
	text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, body) => {
		const label = normalizeWhitespace(stripTags(body));
		if (!label) return href;
		return `[${label}](${href})`;
	});

	// Headers
	text = text.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, body) => {
		const prefix = "#".repeat(Math.max(1, Math.min(6, parseInt(level, 10))));
		const label = normalizeWhitespace(stripTags(body));
		return `\n${prefix} ${label}\n`;
	});

	// List items
	text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, body) => {
		const label = normalizeWhitespace(stripTags(body));
		return label ? `\n- ${label}` : "";
	});

	// Breaks
	text = text.replace(/<(br|hr)\s*\/?>/gi, "\n");
	text = text.replace(/<\/(p|div|section|article|header|footer|table|tr|ul|ol)>/gi, "\n");

	// Strip remaining tags
	text = stripTags(text);
	text = normalizeWhitespace(text);

	return { text, title };
}

// ============
// Shared fetch-and-extract helper (used by the webfetch tool and /webfetch command)
// ============

/**
 * Read the response body with a hard byte cap, so chunked responses
 * without a content-length header cannot stream past the limit.
 */
async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) {
		return response.text();
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error(`Response too large: exceeds ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Fetch a URL and extract its content as markdown (or text).
 * Handles GitHub URLs specially, uses Readability for HTML pages,
 * and falls back to basic HTML parsing.
 */
async function fetchAndExtract(
	url: string,
	extractMode: "markdown" | "text",
	signal?: AbortSignal,
	timeout: number = DEFAULT_TIMEOUT,
): Promise<FetchResult> {
	if (!url.startsWith("http://") && !url.startsWith("https://")) {
		throw new Error("URL must start with http:// or https://");
	}

	const headers = {
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
		"Accept": "text/markdown, text/x-markdown, text/html;q=0.9, */*;q=0.1",
		"Accept-Language": "en-US,en;q=0.9",
	};

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeout);
	// Always use the timeout controller so the timeout applies even when the
	// caller passes an external signal; AbortSignal.any also avoids listener leaks.
	const fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

	let response: Response;
	let finalUrl = url;
	try {
		response = await fetch(url, { signal: fetchSignal, headers });
		finalUrl = response.url || url;
	} catch (err: any) {
		clearTimeout(timeoutId);
		if (err.name === "AbortError") {
			throw new Error(signal?.aborted ? "Fetch aborted" : `Request timed out after ${timeout}ms`);
		}
		throw new Error(`Fetch failed: ${err.message}`);
	}
	clearTimeout(timeoutId);

	if (!response.ok) {
		throw new Error(`Request failed with status ${response.status}`);
	}

	const contentLength = response.headers.get("content-length");
	if (contentLength && parseInt(contentLength) > MAX_RESPONSE_SIZE) {
		throw new Error(`Response too large: ${contentLength} bytes (max ${MAX_RESPONSE_SIZE})`);
	}

	const contentType = response.headers.get("content-type") || "";
	const html = await readBodyLimited(response, MAX_RESPONSE_SIZE);

	let resultText: string;
	let title: string | undefined;
	let extractor = "none";

	// Try GitHub first
	if (url.includes("github.com")) {
		const githubContent = await fetchGitHubContent(url);
		if (githubContent) {
			resultText = githubContent;
			extractor = "github-api";
		}
	}

	// If not GitHub or GitHub fetch failed, try HTML extraction
	if (extractor === "none") {
		if (contentType.includes("text/html")) {
			const readable = await extractWithReadability(html, finalUrl, extractMode);
			if (readable?.text) {
				resultText = readable.text;
				title = readable.title;
				extractor = "readability";
			} else {
				const basic = extractBasicHtml(html, extractMode);
				if (basic?.text) {
					resultText = basic.text;
					title = basic.title;
					extractor = "basic-html";
				} else {
					throw new Error("Failed to extract content from page");
				}
			}
		} else if (contentType.includes("text/markdown") || contentType.includes("text/x-markdown")) {
			resultText = html;
			extractor = "raw";
		} else if (contentType.includes("application/json")) {
			try {
				resultText = JSON.stringify(JSON.parse(html), null, 2);
				extractor = "json";
			} catch {
				resultText = html;
				extractor = "raw";
			}
		} else {
			resultText = html;
			extractor = "raw";
		}
	}

	if (title && extractMode === "markdown" && !resultText.startsWith("# ")) {
		resultText = `# ${title}\n\n${resultText}`;
	}

	return { text: resultText, title, extractor, contentType, finalUrl };
}

// ============
// Main Extension
// ============

export default function webFetchExtension(pi: ExtensionAPI) {
	// ---- Custom Tool (for LLM use, unchanged) ----
	pi.registerTool({
		name: "webfetch",
		label: "Web Fetch",
		description: "Fetch content from URLs.",
		parameters: Type.Object({
			url: Type.String({ description: "The URL to fetch content from" }),
			extractMode: Type.Optional(Type.Union([
				Type.Literal("markdown"),
				Type.Literal("text"),
			], { description: "Output format", default: "markdown" })),
			timeout: Type.Optional(Type.Number({ description: "Optional timeout in seconds (max 120)" })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			const { url, extractMode = "markdown", timeout: timeoutParam } = params;

			// Validate URL
			if (!url.startsWith("http://") && !url.startsWith("https://")) {
				throw new Error("URL must start with http:// or https://");
			}

			const timeout = Math.min((timeoutParam ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT);

			const headers = {
				"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
				"Accept": "text/markdown, text/x-markdown, text/html;q=0.9, */*;q=0.1",
				"Accept-Language": "en-US,en;q=0.9",
			};

			// Fetch with timeout
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), timeout);
			// Always use the timeout controller so the timeout applies even when the
			// caller passes an external signal; AbortSignal.any also avoids listener leaks.
			const fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

			let response: Response;
			let finalUrl = url;
			try {
				response = await fetch(url, { signal: fetchSignal, headers });
				finalUrl = response.url || url;
			} catch (err: any) {
				clearTimeout(timeoutId);
				if (err.name === "AbortError") {
					throw new Error(signal?.aborted ? "Fetch aborted" : `Request timed out after ${timeout}ms`);
				}
				throw new Error(`Fetch failed: ${err.message}`);
			}
			clearTimeout(timeoutId);

			if (!response.ok) {
				throw new Error(`Request failed with status ${response.status}`);
			}

			const contentLength = response.headers.get("content-length");
			if (contentLength && parseInt(contentLength) > MAX_RESPONSE_SIZE) {
				throw new Error(`Response too large: ${contentLength} bytes (max ${MAX_RESPONSE_SIZE})`);
			}

			const contentType = response.headers.get("content-type") || "";
			const html = await readBodyLimited(response, MAX_RESPONSE_SIZE);

			let resultText: string;
			let title: string | undefined;
			let extractor = "none";

			// Try GitHub first
			if (url.includes("github.com")) {
				const githubContent = await fetchGitHubContent(url);
				if (githubContent) {
					resultText = githubContent;
					extractor = "github-api";
				} else {
					// Fall through to HTML extraction
					extractor = "none";
				}
			}

			// If not GitHub or GitHub fetch failed, try HTML extraction
			if (extractor === "none") {
				if (contentType.includes("text/html")) {
					// Try readability first
					const readable = await extractWithReadability(html, finalUrl, extractMode);
					if (readable?.text) {
						resultText = readable.text;
						title = readable.title;
						extractor = "readability";
					} else {
						// Fall back to basic extraction
						const basic = extractBasicHtml(html, extractMode);
						if (basic?.text) {
							resultText = basic.text;
							title = basic.title;
							extractor = "basic-html";
						} else {
							throw new Error("Failed to extract content from page");
						}
					}
				} else if (contentType.includes("text/markdown") || contentType.includes("text/x-markdown")) {
					// Already markdown
					resultText = html;
					extractor = "raw";
				} else if (contentType.includes("application/json")) {
					try {
						resultText = JSON.stringify(JSON.parse(html), null, 2);
						extractor = "json";
					} catch {
						resultText = html;
						extractor = "raw";
					}
				} else {
					// Plain text or unknown
					resultText = html;
					extractor = "raw";
				}
			}

			// Add title if we have one and we're in markdown mode
			if (title && extractMode === "markdown" && !resultText.startsWith("# ")) {
				resultText = `# ${title}\n\n${resultText}`;
			}

			// Apply truncation
			const truncation = truncateHead(resultText, {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});

			const details: WebFetchDetails = {
				url,
				finalUrl,
				title,
				extractor,
				timeout,
				contentLength: resultText.length,
				contentType,
			};

			let outputText = truncation.content;
			if (truncation.truncated) {
				details.truncation = truncation;
				
				// Save full content to /tmp so LLM can continue reading from where it left off
				const slug = url.replace(/[^a-zA-Z0-9]/g, "_").substring(0, 50);
				const random = Math.random().toString(36).substring(2, 8);
				const tmpPath = `/tmp/webfetch_${slug}_${random}.md`;
				
				try {
					writeFileSync(tmpPath, resultText, "utf-8");
					
					// Calculate where omitted content starts (line number)
					const omittedStartLine = truncation.content.split("\n").length + 1;
					const omittedBytes = truncation.totalBytes - truncation.outputBytes;
					
					outputText += `\n\n[Full output saved to ${tmpPath}]`;
					outputText += `\n[Omitted ${formatSize(omittedBytes)} bytes, continuation starts at line ${omittedStartLine}]`;
					outputText += `\n[Use read tool with offset: ${omittedStartLine} to continue]`;
				} catch (err) {
					// Fallback: just show truncated notice
					const truncatedBytes = truncation.totalBytes - truncation.outputBytes;
					outputText += `\n\n[Output truncated: ${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)} (${truncatedBytes} bytes omitted)]`;
				}
			}

			// Store extractor in details for display
			details.extractor = extractor;

			return {
				content: [{ type: "text", text: outputText }],
				details,
			};
		},

		// Custom rendering of tool call
		renderCall(args, theme) {
			const text = theme.fg("toolTitle", theme.bold("webfetch ")) +
				theme.fg("accent", `"${args.url}"`);
			return new Text(text, 0, 0);
		},

		// Custom rendering of tool result
		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as WebFetchDetails | undefined;

			if (isPartial) {
				return new Text(theme.fg("warning", "Fetching..."), 0, 0);
			}

			if (!details) {
				return new Text(theme.fg("dim", "No content"), 0, 0);
			}

			let text = theme.fg("success", "Fetched");
			
			if (details.extractor && details.extractor !== "none" && details.extractor !== "raw") {
				text += theme.fg("dim", ` (${details.extractor})`);
			}
			
			if (details.title) {
				text += theme.fg("dim", `: ${details.title.substring(0, 40)}${details.title.length > 40 ? "..." : ""}`);
			}

			if (details.truncation?.truncated) {
				text += theme.fg("warning", " (truncated)");
			}

			// In expanded view, show first few lines
			if (expanded) {
				const content = result.content[0];
				if (content?.type === "text") {
					const lines = content.text.split("\n").slice(0, 5);
					for (const line of lines) {
						text += `\n${theme.fg("dim", line.substring(0, 80))}`;
					}
					if (content.text.split("\n").length > 5) {
						text += `\n${theme.fg("muted", "... (truncated)")}`;
					}
				}
			}

			return new Text(text, 0, 0);
		},
	});

	// ---- Custom Command (for direct user use: /webfetch <url> <output-path>) ----
	pi.registerCommand("webfetch", {
		description: "Fetch a URL and save the content as markdown to a file. Usage: /webfetch <url> <output-path>",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(
					"Usage: /webfetch <url> <output-path>\n  Example: /webfetch https://example.com ./docs/example.md",
					"error",
				);
				return;
			}

			// First token is the URL, everything after is the output path
			const firstSpace = trimmed.indexOf(" ");
			if (firstSpace === -1) {
				ctx.ui.notify(
					"Missing output path. Usage: /webfetch <url> <output-path>\n  Example: /webfetch https://example.com ./docs/example.md",
					"error",
				);
				return;
			}

			const url = trimmed.slice(0, firstSpace);
			const outputPath = trimmed.slice(firstSpace + 1).trim();

			if (!outputPath) {
				ctx.ui.notify("Missing output path. Usage: /webfetch <url> <output-path>", "error");
				return;
			}

			if (!url.startsWith("http://") && !url.startsWith("https://")) {
				ctx.ui.notify(`Invalid URL: "${url}". URL must start with http:// or https://`, "error");
				return;
			}

			const resolvedPath = resolve(ctx.cwd, outputPath);

			ctx.ui.notify(`Fetching ${url} ...`, "info");

			try {
				const result = await fetchAndExtract(url, "markdown", ctx.signal);

				// Ensure the parent directory exists
				mkdirSync(dirname(resolvedPath), { recursive: true });

				// Write the file
				await writeFile(resolvedPath, result.text, "utf-8");

				const size = result.text.length;
				const extractorLabel =
					result.extractor !== "none" && result.extractor !== "raw"
						? ` (${result.extractor})`
						: "";

				ctx.ui.notify(`Saved${extractorLabel} to ${outputPath} (${formatSize(size)})`, "success");
			} catch (err: any) {
				ctx.ui.notify(`Failed: ${err.message}`, "error");
			}
		},
	});
}
