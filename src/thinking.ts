/**
 * Thinking budget: adds a per-reply cap on thinking tokens to each provider request.
 *
 * Small models can think for tens of thousands of tokens in one reply and run out of output
 * room before calling a tool. A server that supports a thinking budget stops the thinking
 * phase at the cap and lets the model answer. Requests already carrying the field are left alone.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Settings, settingsForModel } from "./settings.ts";

/** The thinking budget for a model: its own override, then the global setting. */
export function thinkingBudgetFor(settings: Settings, modelId: string | undefined): number {
	return settingsForModel(settings, modelId).thinkingBudget ?? settings.thinking.budget;
}

/** A copy of `payload` with the budget field added, or undefined when nothing changes. */
export function withThinkingBudget(payload: unknown, field: string, budget: number): unknown {
	if (budget <= 0 || !field) return undefined;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
	const p = payload as Record<string, unknown>;
	// Only chat-style requests; and leave a budget pi or the user already set.
	if (!Array.isArray(p.messages) || field in p) return undefined;
	return { ...p, [field]: Math.floor(budget) };
}

export function registerThinking(pi: ExtensionAPI, settings: Settings): void {
	pi.on("before_provider_request", (event, ctx) =>
		withThinkingBudget(event.payload, settings.thinking.field, thinkingBudgetFor(settings, ctx.model?.id)),
	);
}
