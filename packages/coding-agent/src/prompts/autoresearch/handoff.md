Autoresearch briefing: prepare the initial handoff for this question.

Original user request:
{{ original | fence }}

Use `research_control` with `action: "handoff"` and a concise `text` drawn from relevant conversation context. Preserve the user's goal, corrections, constraints and standing permissions with their scope. Default to personal use; do not invent compliance requirements or turn agent precautions into user instructions. Separate actual requirements and their sources from observations and your own interpretations. Omit unrelated chat. Ask only if a missing decision genuinely blocks handoff; otherwise hand off once and return to the user without waiting for research results.
