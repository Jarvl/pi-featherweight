import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	envNamesIn,
	eventsToKeep,
	GATEWAY_SCRIPT,
	imageFor,
	instanceFromTask,
	lastStop,
	parseFlatYaml,
	patchStats,
	planGateway,
	pointAtGateway,
	predictionName,
	providerBaseUrls,
	readInstanceReport,
	rewriteLocalHosts,
	type SweResult,
	swePrompt,
	sweSummary,
	taskOrder,
	touchesTests,
} from "../bench/swe-lib.ts";

const TASK_YAML = `base_commit: b1d6b35e146aea83b171c1b921178bbaae2795ed
created_at: '2019-09-17T14:33:44Z'
datasets:
- SWE-bench/SWE-bench
- SWE-bench/SWE-bench_Verified
difficulty: <15 min fix
eval_type: pass_and_fail
image: swebench/sweb.eval.x86_64.django_1776_django-11790:latest
instance_id: django__django-11790
log_parser: parse_log_django
repo: django/django
split: test
version: '3.1'
note: 'it''s quoted'
`;

describe("SWE-bench task files", () => {
	it("reads flat task.yaml values and lists", () => {
		const y = parseFlatYaml(TASK_YAML);
		expect(y.version).toBe("3.1");
		expect(y.datasets).toEqual(["SWE-bench/SWE-bench", "SWE-bench/SWE-bench_Verified"]);
		expect(y.difficulty).toBe("<15 min fix");
		expect(y.note).toBe("it's quoted");
	});

	it("builds the instance the grader needs", () => {
		const inst = instanceFromTask({
			taskYaml: TASK_YAML,
			evalSh: "#!/bin/bash\necho hi\n",
			testsJson: JSON.stringify({ FAIL_TO_PASS: ["a"], PASS_TO_PASS: ["b", "c"] }),
			problem: "Bug",
		});
		expect(inst).toMatchObject({
			instance_id: "django__django-11790",
			repo: "django/django",
			version: "3.1",
			image: "swebench/sweb.eval.x86_64.django_1776_django-11790:latest",
			log_parser: "parse_log_django",
			eval_type: "pass_and_fail",
			FAIL_TO_PASS: ["a"],
			PASS_TO_PASS: ["b", "c"],
			problem_statement: "Bug",
		});
		expect(() =>
			instanceFromTask({ taskYaml: "repo: x\n", evalSh: "", testsJson: "{}", problem: "" }),
		).toThrow(/instance_id/);
	});

	it("names images the way SWE-bench publishes them", () => {
		expect(imageFor("sphinx-doc__sphinx-8475")).toBe(
			"swebench/sweb.eval.x86_64.sphinx-doc_1776_sphinx-8475:latest",
		);
	});

	it("orders tasks so each repository takes turns, and the first 20 of the mini set are 10 + 10", () => {
		expect(taskOrder(["b__b-2", "a__a-1", "a__a-2", "a__a-3", "b__b-1"])).toEqual([
			"a__a-1",
			"b__b-1",
			"a__a-2",
			"b__b-2",
			"a__a-3",
		]);
		const mini = JSON.parse(readFileSync("bench/swe/mini.json", "utf8")) as { ids: string[] };
		expect(mini.ids).toHaveLength(50);
		const first = taskOrder(mini.ids).slice(0, 20);
		expect(first.filter((id) => id.startsWith("django__")).length).toBe(10);
	});
});

describe("SWE-bench runs", () => {
	it("names predictions per model, setup and run, safely for paths", () => {
		expect(predictionName("qwen3.5", "stock", 2)).toBe("qwen3.5__stock__run2");
		expect(predictionName("a/b c", "featherweight", 1)).toBe("a-b-c__featherweight__run1");
	});

	it("puts the issue in the prompt and asks not to edit tests", () => {
		const p = swePrompt("  The form drops maxlength.\n");
		expect(p).toContain("<issue>\nThe form drops maxlength.\n</issue>");
		expect(p).toMatch(/do not edit or add test files/);
	});

	it("counts a patch and finds test files in it", () => {
		const patch = [
			"diff --git a/django/forms.py b/django/forms.py",
			"--- a/django/forms.py",
			"+++ b/django/forms.py",
			"@@ -1 +1,2 @@",
			"-x",
			"+y",
			"+z",
			"diff --git a/tests/auth_tests/test_forms.py b/tests/auth_tests/test_forms.py",
			"--- a/tests/auth_tests/test_forms.py",
			"+++ b/tests/auth_tests/test_forms.py",
			"@@ -1 +1 @@",
			"-a",
			"+b",
			"diff --git a/sphinx/test_util.py b/sphinx/test_util.py",
		].join("\n");
		expect(patchStats(patch)).toEqual({ files: 3, added: 3, removed: 2 });
		expect(touchesTests(patch)).toEqual(["tests/auth_tests/test_forms.py", "sphinx/test_util.py"]);
		expect(patchStats("")).toEqual({ files: 0, added: 0, removed: 0 });
	});

	it("reads the grader's per-task report", () => {
		expect(readInstanceReport(JSON.stringify({ x: { resolved: true } }), "x")).toBe(true);
		expect(readInstanceReport(JSON.stringify({ x: { resolved: false } }), "x")).toBe(false);
		expect(readInstanceReport("{}", "x")).toBeUndefined();
		expect(readInstanceReport("not json", "x")).toBeUndefined();
	});

	it("summarizes resolved runs per model and setup, and per task", () => {
		const base = {
			changed: [],
			outOfScope: [],
			wallSec: 100,
			calls: 10,
			promptTotal: 50_000,
			promptPeak: 9_000,
			outputTotal: 900,
			cacheHit: 0.9,
			toolCalls: 9,
			toolErrors: 0,
			compactions: 0,
			answer: "",
			at: "",
			pass: false,
			patchAdded: 1,
			patchRemoved: 1,
			testFiles: [],
		};
		const rs: SweResult[] = [
			{ ...base, model: "m", setup: "stock", task: "t1", run: 1, patchFiles: 1, resolved: true },
			{
				...base,
				model: "m",
				setup: "stock",
				task: "t1",
				run: 2,
				patchFiles: 0,
				resolved: false,
				gradeNote: "empty patch",
			},
			{ ...base, model: "m", setup: "featherweight", task: "t1", run: 1, patchFiles: 1 },
			{
				...base,
				model: "m",
				setup: "featherweight",
				task: "t1",
				run: 2,
				patchFiles: 1,
				reason: "timeout",
				resolved: false,
			},
		];
		const s = sweSummary(rs);
		expect(s).toContain("| m | stock | (all tasks) | 1/2 |");
		expect(s).toContain("| m | featherweight | (all tasks) | 0/2 |");
		expect(s).toContain("| t1 | 0/2 (1 ungraded) | 1/2 |");
		expect(s).toContain("1 runs are not graded yet");
		expect(s).toContain("1 of 4 runs ended with no change");
		expect(s).toContain("1 runs hit the time limit");
		expect(s).not.toContain("| m | stock | t1 |");
		expect(s).not.toContain("at a time on their server");
		const parallel = sweSummary([{ ...rs[0], remoteLanes: 2 }]);
		expect(parallel).toContain("Remote models ran up to 2 at a time on their server");
	});
});

describe("SWE-bench setup and debugging", () => {
	it("finds the key variables models.json reads, in both forms", () => {
		const text = JSON.stringify({
			$schema: "https://example.com/models.schema.json",
			providers: {
				a: { apiKey: "$LLAMA_API_KEY" },
				b: { apiKey: "${STUDIO_API_KEY}", headers: { "X-Org": "org-${ORG_ID}" } },
				c: { apiKey: "local" },
			},
		});
		expect(envNamesIn(text)).toEqual(["LLAMA_API_KEY", "STUDIO_API_KEY", "ORG_ID"]);
	});

	it("points this machine's URLs at the Docker host, and leaves others alone", () => {
		const r = rewriteLocalHosts(
			JSON.stringify({
				a: "http://127.0.0.1:9931/v1",
				b: "http://localhost/v1",
				c: "http://100.64.1.2:8080/v1",
				d: "http://localhost.example.com/v1",
				e: "https://0.0.0.0:443",
			}),
		);
		expect(JSON.parse(r.text)).toEqual({
			a: "http://host.docker.internal:9931/v1",
			b: "http://host.docker.internal/v1",
			c: "http://100.64.1.2:8080/v1",
			d: "http://localhost.example.com/v1",
			e: "https://host.docker.internal:443",
		});
		expect(r.changed).toEqual(["127.0.0.1", "localhost", "0.0.0.0"]);
	});

	it("keeps a run's events without the repeated streaming updates, and reads how it ended", () => {
		const ev = (type: string, extra: Record<string, unknown> = {}) => ({ t: 1, event: { type, ...extra } });
		const events = [
			ev("agent_start"),
			ev("message_start"),
			ev("message_update"),
			ev("message_update"),
			ev("message_end", { message: { role: "assistant", stopReason: "toolUse" } }),
			ev("message_start"),
			ev("message_update"),
			ev("message_end", {
				message: { role: "assistant", stopReason: "error", errorMessage: "fetch failed" },
			}),
			ev("message_end", { message: { role: "toolResult" } }),
		];
		expect(eventsToKeep(events).map((e) => e.event.type)).toEqual([
			"agent_start",
			"message_start",
			"message_update",
			"message_end",
			"message_start",
			"message_update",
			"message_end",
			"message_end",
		]);
		expect(lastStop(events)).toEqual({ stopReason: "error", error: "fetch failed" });
		expect(lastStop([])).toEqual({});
	});
});

describe("SWE-bench network isolation", () => {
	const models = JSON.stringify({
		$schema: "https://example.com/models.schema.json",
		providers: {
			studio: { baseUrl: "http://studio.tail1234.ts.net:18095/v1" },
			local: { baseUrl: "http://host.docker.internal:9951/v1" },
			again: { baseUrl: "http://host.docker.internal:9951/other" },
			bad: { baseUrl: 42 },
		},
	});

	it("gives each model server its own gateway port, and only model servers", () => {
		const urls = ["http://host.docker.internal:9931", ...providerBaseUrls(models)];
		const e = planGateway(urls);
		expect(e).toEqual([
			{ port: 20001, host: "host.docker.internal", targetPort: 9931 },
			{ port: 20002, host: "studio.tail1234.ts.net", targetPort: 18095 },
			{ port: 20003, host: "host.docker.internal", targetPort: 9951 },
		]);
		expect(planGateway(["https://api.example.com/v1"])).toEqual([
			{ port: 20001, host: "api.example.com", targetPort: 443 },
		]);
	});

	it("points model URLs at the gateway and leaves every other URL alone", () => {
		const e = planGateway(["http://host.docker.internal:9931", ...providerBaseUrls(models)]);
		const out = JSON.parse(pointAtGateway(models, e));
		expect(out.providers.studio.baseUrl).toBe("http://fw-swe-gw:20002/v1");
		expect(out.providers.local.baseUrl).toBe("http://fw-swe-gw:20003/v1");
		expect(out.providers.again.baseUrl).toBe("http://fw-swe-gw:20003/other");
		expect(out.$schema).toBe("https://example.com/models.schema.json");
		expect(pointAtGateway("http://host.docker.internal:9931", e)).toBe("http://fw-swe-gw:20001");
	});

	it("ships a gateway script that only forwards the planned ports", () => {
		expect(GATEWAY_SCRIPT).toContain('readFileSync("/fwb/gateway.json"');
		expect(GATEWAY_SCRIPT).toContain("net.connect(e.targetPort, e.host)");
	});
});
