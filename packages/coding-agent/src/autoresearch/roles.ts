import { type } from "@oh-my-pi/omptype";
import { prompt } from "@oh-my-pi/pi-utils";
import hypothesizerMd from "../prompts/agents/research-hypothesizer.md" with { type: "text" };
import leaderMd from "../prompts/agents/research-leader.md" with { type: "text" };
import reviewerMd from "../prompts/agents/research-reviewer.md" with { type: "text" };
import researcherMd from "../prompts/agents/researcher.md" with { type: "text" };
import assignmentTemplate from "../prompts/autoresearch/assignment.md" with { type: "text" };
import coordinatorTemplate from "../prompts/autoresearch/coordinator.md" with { type: "text" };
import handoffTemplate from "../prompts/autoresearch/handoff.md" with { type: "text" };
import protocolTemplate from "../prompts/autoresearch/protocol.md" with { type: "text" };
import { parseAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";

const probe = type({
	stage: '"explore" | "confirm"',
	ifTrue: "string",
	ifFalse: "string",
	test: "string",
	"+": "reject",
}).or({
	stage: '"survey"',
	coverage: "string",
	test: "string",
	"+": "reject",
});
const progress = type({
	kind: '"none" | "coverage" | "finding" | "refutation" | "counterexample" | "measurement_limit" | "replication"',
	change: "string",
	source: "string",
	ready: "boolean",
	"+": "reject",
});
// A decision can move the user closer to an answer without discovering anything new.
const impact = {
	best: "string",
	gap: "string",
	kind: '"none" | "eliminate" | "redirect" | "unblock" | "prototype" | "improve" | "verify"',
	milestone: "string",
	change: "string",
	source: "string",
	"+": "reject",
} as const;
const delivery = type({
	...impact,
	next: '"explore" | "build" | "verify" | "pivot" | "retire" | "blocked" | "submit"',
	onPass: "string",
	onFail: "string",
}).or({ ...impact, next: '"survey"', value: "string" });
const study = type({
	role: '"researcher" | "research-hypothesizer"',
	intent: "string",
	"build?": type({ target: "string", acceptance: "string", "+": "reject" }),
	"probe?": probe,
	writes: "string[]",
	parents: "string[]",
	"+": "reject",
});
const group = type({
	"wake?": '"any" | "all"',
	work: study.array(),
	"+": "reject",
});
const decision = type({
	"progress?": progress,
	"delivery?": delivery,
	"leads?": type({
		source: "string",
		action: '"pursue" | "defer" | "close"',
		reason: "string",
		"+": "reject",
	}).array(),
	state: "string",
	action: '"dispatch" | "wait" | "review" | "finish" | "stalled" | "ask"',
	groups: group.array(),
	cancel: "string[]",
	text: "string",
	evidence: "string[]",
	"+": "reject",
});
const report = type({
	"receipt?": type({ artifact: "string", check: "string", passed: "boolean", "+": "reject" }),
	"probe?": probe,
	"surprise?": "string",
	summary: "string",
	observations: "string",
	interpretation: "string",
	evidence: "string[]",
	status: '"completed" | "blocked"',
	"+": "reject",
});
const review = type({
	"delay?": "string",
	verdict: '"accepted" | "qualified" | "insufficient" | "rejected"',
	reason: "string",
	evidence: "string[]",
	required: "string",
	"+": "reject",
});

export type Study = typeof study.infer;
export type Decision = typeof decision.infer;
export type Report = typeof report.infer;
export type Review = typeof review.infer;

// The agent's yield contract and journal replay must validate the same payload.
export const decisionSchema = decision.toJsonSchema();
export const reportSchema = report.toJsonSchema();
export const reviewSchema = review.toJsonSchema();

const roles = {
	// Both fields are optional for historical entries, but required on every new Leader turn.
	"research-leader": {
		text: leaderMd,
		output: { ...decisionSchema, required: [...(decisionSchema.required as string[]), "progress", "delivery"] },
	},
	"research-hypothesizer": {
		text: hypothesizerMd,
		output: {
			...reportSchema,
			if: { properties: { status: { const: "completed" } } },
			then: { required: ["probe"] },
		},
	},
	researcher: { text: researcherMd, output: reportSchema },
	"research-reviewer": { text: reviewerMd, output: reviewSchema },
};
export type ResearchRole = keyof typeof roles;

// Cache only the private, assignment-independent definitions, never a project's instructions.
const definitions: Partial<Record<ResearchRole, AgentDefinition>> = {};

export function researchAgent(role: ResearchRole, intent: string, writes: string[]): AgentDefinition {
	const { text, output } = roles[role];
	const agent = (definitions[role] ??= parseAgent(`embedded:${role}.md`, text, "bundled"));
	return {
		...agent,
		output,
		systemPrompt: prompt.render(protocolTemplate, { rolePrompt: agent.systemPrompt, intent, writes }),
	};
}

export function assignment(materials: string): string {
	return prompt.render(assignmentTemplate, { materials });
}

export function coordinator(goal: string, workspace: string, active: string): string {
	return prompt.render(coordinatorTemplate, { goal, workspace, active });
}

export function handoff(original: string): string {
	return prompt.render(handoffTemplate, { original });
}
