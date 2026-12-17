import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { padTo, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { keyLabel } from "../../../keys/hints";
import { keyLabels, propsOf } from "../../panels/common";

export type AutoresearchTerm = {
	readonly rows: TspSpan[][];
};

export type AutoresearchSheetTerm = AutoresearchTerm & {
	readonly title: TspSpan[];
	readonly viewport: number;
	readonly offset: number;
};

/** Body rows of a sheet on a screen `terminalRows` tall (the rest is head, foot and margin). */
export function overlayViewportRows(terminalRows: number): number {
	return Math.max(4, terminalRows - 4);
}

function widgetPainter(node: UiNode, cx: PaintContext): Block {
	const { rows } = propsOf<{ term: AutoresearchTerm }>(node).term;
	const { theme, width } = cx;
	const expanded = node.kind === "card";
	const lines = rows.map(row => truncate(renderSpans(row, theme), width));
	const toggle = keyLabel(theme, "ctrl+x");
	if (expanded) {
		const details = keyLabel(theme, "ctrl+shift+x");
		lines.push(truncate(theme.fg("dim", `${toggle} collapse  ${details} details`), width));
	} else {
		const hint = `  ${toggle} expand`;
		if (visibleWidth(lines[0]) + visibleWidth(hint) <= width) lines[0] += theme.fg("dim", hint);
	}
	return { rows: lines };
}

for (const kind of ["row", "card"] as const) defineRolePainter(kind, "omp.widget.autoresearch", widgetPainter);

defineRolePainter("col", "omp.app.autoresearch", (node, cx): Block => {
	const { rows: body, title, offset, viewport: height } = propsOf<{ term: AutoresearchSheetTerm }>(node).term;
	const { theme, width } = cx;
	const max = Math.max(0, body.length - height);
	const first = Math.min(offset, max);
	const size = max ? Math.max(1, Math.floor((height * height) / body.length)) : 0;
	const start = max ? Math.round((first / max) * (height - size)) : 0;
	const columns = max ? Math.max(0, width - 1) : width;
	const rows = [truncate(renderSpans(title, theme), width)];
	for (let i = 0; i < height; i++) {
		const spans = body[first + i];
		let line = spans ? truncate(renderSpans(spans, theme), columns) : "";
		if (max && width > 0) {
			const bar = i >= start && i < start + size ? theme.fg("accent", "█") : theme.fg("dim", "│");
			line = `${padTo(line, columns)}${bar}`;
		}
		rows.push(line);
	}
	const hints = keyLabels(theme, ["up", "down"]);
	const keys = ["pageUp", "pageDown", "g", "shift+g", "escape"].map(key => keyLabel(theme, key)).join(" ");
	const hint = theme.fg("dim", ` ${hints} j/k ${keys} q `);
	rows.push(theme.fg("borderMuted", "-".repeat(Math.max(0, width - visibleWidth(hint)))) + truncate(hint, width));
	return { rows };
});
