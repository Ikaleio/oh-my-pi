/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The autoresearch dashboard on the extension UI: the widget above the
 * composer (collapsed line or expanded card) and the
 * `ctrl+shift+x` sheet overlay. The runtime mutates in place; every
 * `updateWidget` replaces the widget, and {@link DashboardController.requestRender}
 * redraws an open sheet.
 */
import { nativeRendering, signal } from "@oh-my-pi/pi-tui";
import type { ExtensionUIContext } from "../extensibility/extensions";
import {
	type AutoresearchDashboardRuntime,
	AutoresearchSheet,
	AutoresearchWidget,
	autoresearchSheet,
	shouldShowDashboard,
} from "../ui/apps/autoresearch";
import { sheetView } from "../ui/overlays/sheet";

const WIDGET_KEY = "autoresearch";

/** Widget and overlay capabilities of an extension context. */
export interface AutoresearchDashboardHost {
	readonly hasUI: boolean;
	readonly ui: Pick<ExtensionUIContext, "setWidget" | "custom">;
}

/** Dashboard lifecycle and rendering controls. */
export interface DashboardController {
	clear(ctx: AutoresearchDashboardHost): void;
	/** Redraw an open sheet after the runtime changed. */
	requestRender(): void;
	showOverlay(ctx: AutoresearchDashboardHost, runtime: AutoresearchDashboardRuntime): Promise<void>;
	updateWidget(ctx: AutoresearchDashboardHost, runtime: AutoresearchDashboardRuntime): void;
}

/** Create a dashboard backed by the host's widget and overlay surfaces. */
export function createDashboardController(): DashboardController {
	type Sheet = { close(): void; refresh(): void };
	let overlay: Sheet | undefined;
	function clear(ctx: AutoresearchDashboardHost): void {
		overlay?.close();
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	}
	return {
		clear,
		requestRender() {
			overlay?.refresh();
		},
		updateWidget(ctx, runtime) {
			if (!ctx.hasUI) return;
			if (!shouldShowDashboard(runtime)) return clear(ctx);
			ctx.ui.setWidget(WIDGET_KEY, () => <AutoresearchWidget runtime={runtime} />);
		},
		async showOverlay(ctx, runtime) {
			if (overlay || !ctx.hasUI || !shouldShowDashboard(runtime)) return;
			const revision = signal(0);
			let current: Sheet | undefined;
			try {
				await ctx.ui.custom<void>(
					(ui, _theme, _keybindings, done) => {
						const close = () => {
							if (overlay === current) overlay = undefined;
							done(undefined);
						};
						current = { close, refresh: () => revision.update(n => n + 1) };
						overlay = current;
						return sheetView(
							nativeRendering(),
							autoresearchSheet(runtime, revision),
							<AutoresearchSheet
								runtime={runtime}
								terminalRows={ui.size().rows}
								revision={revision}
								onClose={close}
							/>,
						);
					},
					{ overlay: true },
				);
			} finally {
				if (overlay === current) overlay = undefined;
			}
		},
	};
}
