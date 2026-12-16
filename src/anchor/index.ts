/**
 * The Anchor: its placement, which is the last step of the Request rewrite (see
 * `../request/index.ts`), and the `plan` tool.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type BudgetContext, tokenBudget } from "../budget/index.ts";
import { type UnreadTracker, unreadLine } from "../caps/unread.ts";
import { contextTokens } from "../fill.ts";
import type { Settings } from "../settings.ts";
import { type Message, PLAN_TOOL_NAME, parsePlan, planProgress } from "../transcript.ts";
import { buildAnchor } from "./anchor.ts";

export const PLAN_DESCRIPTION =
	"Write or update your plan for the task. Send every step each time, marking each one todo, doing or done. " +
	"The plan is shown back to you after the newest tool result once the context is well filled, and again when it changes.";

/** Plan calls in a row, with no other tool between them, before the next one is refused. */
export const PLAN_STREAK_LIMIT = 3;

interface ToolResultLike {
	role: string;
	toolCallId?: string;
	content?: unknown;
}

/**
 * Where anchors were placed in this session: tool call id of the result each one follows, its
 * text and the assistant turn that owns that result.
 */
export class AnchorPlacements {
	private placed = new Map<string, { text: string; turn: number }>();
	private lastText = "";
	private lastTurns = Number.NEGATIVE_INFINITY;

	clear(): void {
		this.placed.clear();
		this.lastText = "";
		this.lastTurns = Number.NEGATIVE_INFINITY;
	}

	get size(): number {
		return this.placed.size;
	}

	/**
	 * Forgets the copies owned by turns before `thinkingBefore`, which `apply` leaves out. When
	 * that was every copy, the next `offer` places one whatever its text, so a Request past the
	 * fill level is not left without an Anchor.
	 */
	dropBefore(thinkingBefore: number): void {
		if (this.placed.size === 0) return;
		for (const [id, p] of this.placed) if (p.turn < thinkingBefore) this.placed.delete(id);
		if (this.placed.size === 0) this.clear();
	}

	/**
	 * Places `text` after the result `id` when it differs from the last anchor or `refreshTurns`
	 * turns have passed since it. Returns whether it was placed.
	 */
	offer(id: string, text: string, turns: number, refreshTurns: number): boolean {
		if (this.placed.has(id)) return false;
		if (text === this.lastText && turns - this.lastTurns < Math.max(1, refreshTurns)) return false;
		this.placed.set(id, { text, turn: turns - 1 });
		this.lastText = text;
		this.lastTurns = turns;
		return true;
	}

	/** A copy of `messages` with every placed anchor appended to its tool result. */
	apply<M extends ToolResultLike>(messages: readonly M[]): M[] | undefined {
		if (this.placed.size === 0) return undefined;
		let changed = false;
		const out = messages.map((m) => {
			if (m.role !== "toolResult" || !m.toolCallId) return m;
			const p = this.placed.get(m.toolCallId);
			if (!p) return m;
			changed = true;
			const content = Array.isArray(m.content)
				? m.content
				: typeof m.content === "string"
					? [{ type: "text", text: m.content }]
					: [];
			return { ...m, content: [...content, { type: "text", text: p.text }] };
		});
		return changed ? out : undefined;
	}
}

/** Registers the `plan` tool, which keeps the Plan the Anchor restates. */
export function registerPlanTool(pi: ExtensionAPI, settings: Settings): void {
	const cfg = settings.anchor;
	if (!cfg.enabled || !cfg.planTool) return;

	// Small models can get stuck re-sending the plan instead of working. Track the last plan
	// saved and how many plan calls came in a row.
	let saved = "";
	let streak = 0;
	pi.on("session_start", () => {
		saved = "";
		streak = 0;
	});
	pi.on("before_agent_start", () => {
		streak = 0;
	});
	pi.on("tool_execution_end", (event) => {
		if (event.toolName !== PLAN_TOOL_NAME) streak = 0;
	});
	pi.registerTool({
		name: PLAN_TOOL_NAME,
		label: PLAN_TOOL_NAME,
		description: PLAN_DESCRIPTION,
		promptSnippet: "Write or update the plan for the task",
		parameters: Type.Object({
			steps: Type.Array(
				Type.Object({
					text: Type.String(),
					status: Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done")]),
				}),
			),
		}),
		async execute(_id, params) {
			const steps = parsePlan(params) ?? [];
			if (steps.length === 0) throw new Error("steps must list at least one step");
			streak++;
			if (streak > PLAN_STREAK_LIMIT)
				throw new Error(
					`Not saved: ${PLAN_TOOL_NAME} was called ${streak} times in a row without any other work. The current plan stands. Do the step marked doing with your other tools now, and update the plan only when a step's status changes.`,
				);
			const progress = planProgress(steps);
			const key = JSON.stringify(steps);
			const doing = steps.find((s) => s.status === "doing") ?? steps.find((s) => s.status === "todo");
			const next = doing ? ` Next: ${doing.text}` : "";
			if (key === saved)
				return {
					content: [
						{
							type: "text",
							text: `Plan unchanged (${progress}). Do not call ${PLAN_TOOL_NAME} again until a step's status changes.${next}`,
						},
					],
					details: { steps },
				};
			saved = key;
			return {
				content: [{ type: "text", text: `Plan saved (${progress}).${next}` }],
				details: { steps },
			};
		},
	});
}

export interface Anchor {
	/** Forgets every placement, as at the start of a session or after a Handoff. */
	reset(): void;
	/**
	 * A copy of `messages` with every Anchor placed so far appended to its tool result, or
	 * undefined when there is none. A new Anchor is placed after the newest result first, when one
	 * is due. Copies in Turns before `thinkingBefore`, where Masking strips thinking, are left out.
	 */
	apply<M extends Message>(
		messages: readonly M[],
		turns: number,
		thinkingBefore: number,
		ctx: BudgetContext,
	): M[] | undefined;
}

export function createAnchor(settings: Settings, unread?: UnreadTracker): Anchor {
	const cfg = settings.anchor;
	// The anchor is appended to the newest tool result and kept there on later requests, so the
	// prompt stays append-only and llama.cpp reuses its cache. A fresh anchor at the very end of
	// every request would make the server reprocess the previous reply each time.
	const placements = new AnchorPlacements();
	return {
		reset: () => placements.clear(),
		apply(messages, turns, thinkingBefore, ctx) {
			placements.dropBefore(thinkingBefore);
			const last = messages.at(-1);
			if (last?.role === "toolResult" && last.toolCallId) {
				const budget = tokenBudget(settings, ctx);
				if (contextTokens(messages) >= cfg.minFill * budget.window) {
					const text = buildAnchor(messages, {
						maxChars: budget.chars(cfg.maxFraction),
						planTool: cfg.planTool,
						unread: unread ? unreadLine(unread.list()) : undefined,
						taskChars: cfg.taskChars,
						// The anchor sits right after the newest result, so an error there is already in view.
						lastError: false,
					});
					if (text) placements.offer(last.toolCallId, text, turns, cfg.refreshTurns);
				}
			}
			return placements.apply(messages);
		},
	};
}
