import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings.ts";
import {
	desiredActive,
	isAllowed,
	matchesPattern,
	schemaTokens,
	searchable,
	signature,
} from "../src/tools/catalog.ts";
import { registerTools, toolHints } from "../src/tools/index.ts";
import { rankTools, tokenize } from "../src/tools/rank.ts";
import { type FakeTool, fakePi } from "./fake-pi.ts";

const obj = (props: Record<string, string>, required: string[] = []) => ({
	type: "object",
	properties: Object.fromEntries(
		Object.entries(props).map(([k, d]) => [k, { type: "string", description: d }]),
	),
	required,
});

const BUILTINS: FakeTool[] = ["read", "bash", "edit", "write", "grep", "find", "ls"].map((name) => ({
	name,
	description: `${name} tool`,
}));
const EXTRA_BUILTINS: FakeTool[] = [
	{ name: "powershell", description: "Run PowerShell", defaultActive: false },
];
const COMMUNITY: FakeTool[] = [
	{
		name: "web_fetch",
		description: "Fetch a web page and return it as markdown",
		parameters: obj({ url: "Page URL" }, ["url"]),
		promptGuidelines: ["Use web_fetch for URLs the user gives you.", "Prefer markdown output."],
		sourceInfo: { source: "npm:pi-web" },
	},
	{
		name: "todo_write",
		description: "Write the task list",
		parameters: obj({ items: "Tasks" }),
		sourceInfo: { source: "npm:pi-todo" },
	},
];
const MCP: FakeTool[] = [
	{
		name: "mcp__jira__create_issue",
		description: "Create a Jira issue",
		parameters: obj({ project: "Project key", summary: "Title", body: "Details" }, ["project", "summary"]),
		exposure: "deferred",
		namespace: { name: "mcp__jira", description: "Jira" },
	},
	{
		name: "mcp__jira__search_issues",
		description: "Search Jira issues with JQL",
		parameters: obj({ jql: "Query" }, ["jql"]),
		exposure: "deferred",
		namespace: { name: "mcp__jira", description: "Jira" },
	},
	{ name: "mcp__jira__delete_issue", description: "Delete a Jira issue", exposure: "hidden" },
];

describe("catalog helpers", () => {
	it("matches exact names and * patterns", () => {
		expect(matchesPattern("read", "read")).toBe(true);
		expect(matchesPattern("reader", "read")).toBe(false);
		expect(matchesPattern("mcp__github__search_code", "mcp__github__search_*")).toBe(true);
		expect(matchesPattern("mcp__github__get_file", "mcp__github__search_*")).toBe(false);
		expect(matchesPattern("a.b", "a.*")).toBe(true);
		expect(matchesPattern("axb", "a.b")).toBe(false);
		expect(isAllowed("mcp__x__y", ["read", "mcp__x__*"])).toBe(true);
	});

	it("declares allowlisted and loaded tools, never hidden ones", () => {
		const tools = [
			{ name: "read", exposure: "direct" as const },
			{ name: "web_fetch", exposure: "direct" as const },
			{ name: "mcp__a__b", exposure: "deferred" as const },
			{ name: "secret", exposure: "hidden" as const },
		];
		expect(desiredActive(tools, ["read", "secret"], new Set(["mcp__a__b"]))).toEqual(["read", "mcp__a__b"]);
	});

	it("searches only tools that are off, never hidden, model-only or itself", () => {
		const tools = [
			{ name: "read", exposure: "direct" as const },
			{ name: "web_fetch", exposure: "direct" as const },
			{ name: "codemode", exposure: "model-only" as const },
			{ name: "tool_search", exposure: "model-only" as const },
			{ name: "mcp__a__b", exposure: "codemode" as const },
			{ name: "secret", exposure: "hidden" as const },
		];
		expect(searchable(tools as never, ["read"]).map((t) => t.name)).toEqual(["web_fetch", "mcp__a__b"]);
	});

	it("builds signatures and estimates schema size", () => {
		const tool = { name: "x", description: "d", parameters: obj({ a: "", b: "" }, ["a"]) };
		expect(signature(tool as never)).toBe("x(a, b?)");
		expect(signature({ name: "y", parameters: {} } as never)).toBe("y()");
		expect(schemaTokens(tool as never)).toBe(Math.ceil(JSON.stringify(tool).length / 4));
	});
});

describe("rankTools", () => {
	const docs = [
		{ name: "web_fetch", text: "Fetch a web page and return markdown" },
		{ name: "mcp__jira__create_issue", text: "Create a Jira issue", namespaceText: "mcp__jira Jira" },
		{ name: "mcp__jira__search_issues", text: "Search issues with JQL", namespaceText: "mcp__jira Jira" },
		{ name: "notes", text: "Keep notes. Notes about issues, web pages, issues and more issues" },
	];

	it("tokenizes identifiers and plurals", () => {
		expect(tokenize("searchIssues the web_pages")).toEqual(["search", "issue", "web", "page"]);
	});

	it("puts name and full-coverage matches first", () => {
		expect(rankTools("create issue", docs, 3)[0]?.name).toBe("mcp__jira__create_issue");
		expect(rankTools("fetch web page", docs, 3)[0]?.name).toBe("web_fetch");
	});

	it("ranks an exact tool name first", () => {
		expect(rankTools("search_issues", docs, 3)[0]?.name).toBe("mcp__jira__search_issues");
	});

	it("returns nothing for empty queries or no matches", () => {
		expect(rankTools("the of", docs, 3)).toEqual([]);
		expect(rankTools("kubernetes", docs, 3)).toEqual([]);
	});
});

describe("allowlist and catalog hooks", () => {
	const setup = (tools: Partial<typeof DEFAULT_SETTINGS.tools> = {}) => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { tools });
		const pi = fakePi([...BUILTINS, ...EXTRA_BUILTINS, ...COMMUNITY, ...MCP]);
		registerTools(pi.api, settings);
		const search = pi.tools.get("tool_search");
		if (!search?.execute) throw new Error("tool_search not registered");
		const run = async (query: string) =>
			(await search.execute?.("id", { query })) as {
				content: { text: string }[];
				details: { loaded: string[]; matches: string[] };
			};
		return { pi, run };
	};

	it("declares only the allowlist at session start", async () => {
		const { pi } = setup();
		expect(pi.active()).toContain("web_fetch");
		await pi.emit("session_start", { reason: "startup" });
		expect(pi.active().sort()).toEqual(
			["bash", "edit", "find", "grep", "ls", "read", "tool_search", "write"].sort(),
		);
	});

	it("turns off tools registered or re-enabled later, without touching an unchanged set", async () => {
		const { pi } = setup();
		await pi.emit("session_start", { reason: "startup" });
		const calls = pi.setCalls();
		await pi.emit("before_agent_start", {});
		await pi.emit("turn_start", {});
		expect(pi.setCalls()).toBe(calls);

		pi.register({ name: "late_tool", description: "Registered after startup" });
		expect(pi.active()).toContain("late_tool");
		await pi.emit("turn_start", {});
		expect(pi.active()).not.toContain("late_tool");
	});

	it("loads the best matches and keeps them for the session", async () => {
		const { pi, run } = setup({ maxLoad: 1, maxResults: 3 });
		await pi.emit("session_start", { reason: "startup" });
		const result = await run("create jira issue");
		expect(result.details.loaded).toEqual(["mcp__jira__create_issue"]);
		expect(result.details.matches).toContain("mcp__jira__search_issues");
		expect(result.content[0]?.text).toContain("mcp__jira__create_issue(project, summary, body?)");
		expect(result.content[0]?.text).toContain("Other matches, not loaded");
		expect(pi.active()).toContain("mcp__jira__create_issue");

		await pi.emit("turn_start", {});
		await pi.emit("before_agent_start", {});
		expect(pi.active()).toContain("mcp__jira__create_issue");
		expect(pi.active()).not.toContain("mcp__jira__search_issues");
	});

	it("loads only matches that score close enough to the best one", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, {});
		const pi = fakePi([
			...BUILTINS,
			{ name: "web_search", description: "Search the web and return result pages", exposure: "deferred" },
			{
				name: "list_mcp_resources",
				description:
					"Lists resources provided by MCP servers, such as files or database schemas. Prefer resources over web search when possible.",
				exposure: "deferred",
			},
		]);
		registerTools(pi.api, settings);
		await pi.emit("session_start", { reason: "startup" });
		const result = (await pi.tools.get("tool_search")?.execute?.("id", { query: "search the web" })) as {
			details: { loaded: string[]; matches: string[] };
		};
		expect(result.details.loaded).toEqual(["web_search"]);
		expect(result.details.matches).toEqual(["list_mcp_resources"]);
		expect(pi.active()).not.toContain("list_mcp_resources");
	});

	it("finds community tools the allowlist turned off, but never hidden tools", async () => {
		const { pi, run } = setup();
		await pi.emit("session_start", { reason: "startup" });
		expect((await run("fetch a web page")).details.loaded[0]).toBe("web_fetch");
		expect((await run("delete issue")).details.loaded).not.toContain("mcp__jira__delete_issue");
	});

	it("keeps tools that a tool call turned on itself, but not ones turned on outside a call", async () => {
		const { pi } = setup();
		await pi.emit("session_start", { reason: "startup" });
		expect(pi.active()).not.toContain("web_fetch");
		// A package re-enables a tool between runs: the next check turns it off again.
		pi.api.setActiveTools([...pi.api.getActiveTools(), "todo_write"]);
		await pi.emit("turn_start", {});
		expect(pi.active()).not.toContain("todo_write");
		// A tool call (like pi-web-access's web_enable) turns web_fetch on: it stays on.
		await pi.emit("tool_execution_start", { toolCallId: "c1", toolName: "web_enable" });
		pi.api.setActiveTools([...pi.api.getActiveTools(), "web_fetch"]);
		await pi.emit("tool_execution_end", { toolCallId: "c1", toolName: "web_enable", isError: false });
		await pi.emit("turn_start", {});
		await pi.emit("before_agent_start", {});
		expect(pi.active()).toContain("web_fetch");
	});

	it("keeps hints of tools outside the allowlist out of the system prompt, and shows them on load", async () => {
		const { pi, run } = setup();
		await pi.emit("session_start", { reason: "startup" });
		const options = {
			toolSnippets: { read: "Read file contents", web_fetch: "Fetch pages" } as Record<string, string>,
			toolGuidelines: { read: ["Use read"], web_fetch: ["Use web_fetch for URLs"] } as Record<
				string,
				string[]
			>,
		};
		await pi.emit("before_agent_start", { systemPromptOptions: options });
		expect(options.toolSnippets).toMatchObject({ read: "Read file contents", web_fetch: "", todo_write: "" });
		expect(options.toolGuidelines).toMatchObject({
			read: ["Use read"],
			web_fetch: [],
			mcp__jira__create_issue: [],
		});
		// Allowlisted tools keep theirs, including tool_search's own snippet.
		expect(options.toolSnippets.tool_search).toBeUndefined();

		const text = (await run("fetch a web page")).content[0]?.text ?? "";
		expect(text).toContain(
			"Notes for web_fetch:\n- Fetch pages\n- Use web_fetch for URLs the user gives you.\n- Prefer markdown output.",
		);
		// A loaded tool's hints still stay out of the prompt on later runs.
		await pi.emit("before_agent_start", { systemPromptOptions: options });
		expect(options.toolGuidelines.web_fetch).toEqual([]);
	});

	it("shows a snippet-only tool's snippet on load, unless it repeats the description", () => {
		const snippets = new Map([
			["web_search", "web_search: search the web (use for current facts)"],
			["fetch", "Fetch a page"],
		]);
		expect(
			toolHints(
				[
					{ name: "web_search", description: "Search the web" },
					{ name: "fetch", description: "Fetch a page" },
				],
				snippets,
			),
		).toBe("Notes for web_search:\n- web_search: search the web (use for current facts)");
	});

	it("leaves tool hints in the prompt when moveHints is off", async () => {
		const { pi, run } = setup({ moveHints: false });
		await pi.emit("session_start", { reason: "startup" });
		const options = { toolSnippets: { web_fetch: "Fetch pages" }, toolGuidelines: {} };
		await pi.emit("before_agent_start", { systemPromptOptions: options });
		expect(options.toolSnippets.web_fetch).toBe("Fetch pages");
		expect((await run("fetch a web page")).content[0]?.text).not.toContain("Notes for");
	});

	it("reports no matches plainly", async () => {
		const { pi, run } = setup();
		await pi.emit("session_start", { reason: "startup" });
		const result = await run("kubernetes");
		expect(result.content[0]?.text).toBe("No matching tools found.");
		await expect(run("  ")).rejects.toThrow("query must not be empty");
	});

	it("starts a new session with only the allowlist, but keeps loaded tools on resume", async () => {
		const { pi, run } = setup();
		await pi.emit("session_start", { reason: "startup" });
		await run("create jira issue");
		await pi.emit("session_start", { reason: "resume" });
		expect(pi.active()).toContain("mcp__jira__create_issue");
		await pi.emit("session_start", { reason: "new" });
		expect(pi.active()).not.toContain("mcp__jira__create_issue");
	});

	it("keeps a package tool that was loaded before a resume, but not on a new session", async () => {
		const { pi, run } = setup();
		await pi.emit("session_start", { reason: "startup" });
		await run("write the task list");
		expect(pi.active()).toContain("todo_write");
		await pi.emit("session_start", { reason: "resume" });
		expect(pi.active()).toContain("todo_write");
		await pi.emit("session_start", { reason: "new" });
		expect(pi.active()).not.toContain("todo_write");
	});

	it("leaves pi's tools alone when disabled", async () => {
		const settings = mergeSettings(DEFAULT_SETTINGS, { tools: { enabled: false } });
		const pi = fakePi([...BUILTINS, ...COMMUNITY]);
		registerTools(pi.api, settings);
		expect(pi.tools.has("tool_search")).toBe(false);
		expect(pi.handlers.size).toBe(0);
	});
});
