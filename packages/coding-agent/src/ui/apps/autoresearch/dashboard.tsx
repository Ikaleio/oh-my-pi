/** @jsxImportSource @oh-my-pi/pi-tui */
import { computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspScrollBy, TspSpan } from "@oh-my-pi/pi-wire";
import { ActionButton, Hints } from "../../overlays/panels/common";
import type { SheetAttributes } from "../../overlays/sheet";
import {
	type AutoresearchSheetTerm,
	type AutoresearchTerm,
	overlayViewportRows,
} from "../../styles/apps/autoresearch/look";
import { type AutoresearchDashboardRuntime, dashboardRows, dashboardTitle } from "./model";

const WIDGET_ROLE = "omp.widget.autoresearch";

export interface AutoresearchWidgetProps {
	readonly runtime: AutoresearchDashboardRuntime;
}

export function AutoresearchWidget({ runtime }: AutoresearchWidgetProps): JSXNode {
	const expanded = runtime.dashboardExpanded;
	const rows = dashboardRows(runtime, expanded ? "expanded" : "collapsed");
	if (!rows.length) return null;
	const term: AutoresearchTerm = { rows };
	if (!expanded) {
		return (
			<row gap="sm" role={WIDGET_ROLE} term={term}>
				<text spans={rows[0]} truncate="end" />
				<Hints hints={[{ keys: ["ctrl", "x"], label: "expand" }]} />
			</row>
		);
	}
	return (
		<card role={WIDGET_ROLE} head={rows[0]} term={term}>
			{rows.map((spans, index) => index > 0 && <text spans={spans} truncate="end" />)}
			<Hints
				hints={[
					{ keys: ["ctrl", "x"], label: "collapse" },
					{ keys: ["ctrl", "shift", "x"], label: "details" },
				]}
			/>
		</card>
	);
}

export function autoresearchSheet(runtime: AutoresearchDashboardRuntime, revision: () => number): SheetAttributes {
	return {
		role: "omp.overlay.autoresearch",
		anchor: "bottom",
		size: "lg",
		head: (): TspSpan[] => {
			revision();
			return dashboardTitle(runtime);
		},
	};
}

export interface AutoresearchSheetProps {
	readonly runtime: AutoresearchDashboardRuntime;
	readonly onClose: () => void;
	readonly terminalRows?: number;
	/** Bumped when the root's project changed in place. */
	readonly revision?: () => number;
}

const SCROLL_KEYS: Readonly<Record<string, TspScrollBy>> = {
	up: "line-up",
	k: "line-up",
	down: "line-down",
	j: "line-down",
	pageUp: "page-up",
	pageDown: "page-down",
	g: "start",
	"shift+g": "end",
};

export function AutoresearchSheet(props: AutoresearchSheetProps): JSXNode {
	const viewport = overlayViewportRows(props.terminalRows ?? 40);
	const scroll = signal<{ by: TspScrollBy; n: number } | undefined>(undefined);
	const offset = signal(0);
	const body = computed(() => {
		props.revision?.();
		return { rows: dashboardRows(props.runtime, "sheet"), title: dashboardTitle(props.runtime) };
	});
	const onKey = (key: KeyEvent): boolean => {
		if (key.id === "escape" || key.id === "q") {
			props.onClose();
			return true;
		}
		const by = SCROLL_KEYS[key.id];
		if (!by) return false;
		const max = Math.max(0, body().rows.length - viewport);
		const step = by === "page-up" || by === "page-down" ? Math.max(1, viewport - 1) : 1;
		const next =
			by === "start"
				? 0
				: by === "end"
					? max
					: Math.min(max, offset.peek()) + (by === "line-up" || by === "page-up" ? -step : step);
		offset.set(Math.max(0, Math.min(max, next)));
		scroll.set({ by, n: (scroll.peek()?.n ?? 0) + 1 });
		return true;
	};
	const term = (): AutoresearchSheetTerm => ({ ...body(), viewport, offset: offset() });
	return (
		<col
			role="omp.app.autoresearch"
			scroll={scroll}
			term={term}
			onKey={onKey}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			{() => body().rows.map(spans => <text spans={spans} truncate="end" />)}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}
