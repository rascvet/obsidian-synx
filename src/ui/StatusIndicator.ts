import { setIcon, setTooltip } from "obsidian";
import type { SyncStatus } from "../sync/SyncController";
import { PHASE_ICON, attentionNeeded, clockTime, phaseLabel, phaseSeverity } from "./format";

const SEVERITY_CLASSES = ["synx-ok", "synx-warning", "synx-error"];

function describe(status: SyncStatus): string {
	if (status.phase === "syncing" && status.progress) return `Syncing ${status.progress.done}/${status.progress.total}`;
	if (status.phase === "idle" && status.lastSyncAt) return `Synced ${clockTime(status.lastSyncAt)}`;
	return phaseLabel(status);
}

/**
 * The always-visible state: a status bar item (desktop) and a ribbon icon
 * (every platform). Both open the sync panel. No pop-up notifications:
 * anything that needs the user stays visible here (badge, colour) until solved.
 *
 * Updated on every progress tick, so it only touches what changed: replacing
 * the icon would restart its spinning animation each time.
 */
export class StatusIndicator {
	private readonly barIcon: HTMLElement | null;
	private readonly barText: HTMLElement | null;
	private readonly icons = new WeakMap<HTMLElement, string>();
	private lastText = "";
	private lastTooltip = "";

	constructor(
		private readonly ribbon: HTMLElement,
		private readonly bar: HTMLElement | null,
	) {
		ribbon.addClass("synx-indicator");
		if (bar) {
			bar.addClass("synx-indicator", "synx-statusbar", "mod-clickable");
			// Reachable and announced from the keyboard like a button (the plugin handles Enter and Space).
			bar.setAttr("role", "button");
			bar.setAttr("tabindex", "0");
			this.barIcon = bar.createSpan({ cls: "synx-statusbar-icon", attr: { "aria-hidden": "true" } });
			this.barText = bar.createSpan({ cls: "synx-statusbar-text" });
		} else {
			this.barIcon = null;
			this.barText = null;
		}
	}

	/** `settingsProblem`: the settings file cannot be read (outside the status, but it needs the user too). */
	update(status: SyncStatus, settingsProblem = false): void {
		const text = describe(status);
		const attention = attentionNeeded(status, settingsProblem);
		const tooltip = attention ? `Synx: ${text} – needs your attention` : `Synx: ${text}`;
		this.decorate(this.ribbon, this.ribbon, status, attention);
		if (this.bar && this.barIcon) this.decorate(this.bar, this.barIcon, status, attention);
		if (text !== this.lastText) {
			this.lastText = text;
			this.barText?.setText(text);
		}
		this.label(tooltip);
	}

	/** Sync could not even be set up: says so in place of a status. */
	showFailure(message: string): void {
		const text = "Not syncing";
		for (const [el, iconEl] of [[this.ribbon, this.ribbon], [this.bar, this.barIcon]] as const) {
			if (!el || !iconEl) continue;
			setIcon(iconEl, PHASE_ICON.blocked);
			this.icons.set(iconEl, PHASE_ICON.blocked);
			el.removeClasses(SEVERITY_CLASSES);
			el.addClass("synx-error", "synx-attention");
		}
		this.lastText = text;
		this.barText?.setText(text);
		this.label(`Synx: ${message}`);
	}

	private label(tooltip: string): void {
		if (tooltip === this.lastTooltip) return;
		this.lastTooltip = tooltip;
		this.ribbon.setAttr("aria-label", tooltip);
		if (this.bar) {
			setTooltip(this.bar, tooltip, { placement: "top" });
			// What a screen reader announces when the item gets focus.
			this.bar.setAttr("aria-label", tooltip);
		}
	}

	private decorate(el: HTMLElement, iconEl: HTMLElement, status: SyncStatus, attention: boolean): void {
		const icon = PHASE_ICON[status.phase];
		if (this.icons.get(iconEl) !== icon) {
			this.icons.set(iconEl, icon);
			setIcon(iconEl, icon);
		}
		el.toggleClass("synx-spinning", status.phase === "syncing");
		el.toggleClass("synx-attention", attention);
		const severity = `synx-${phaseSeverity(status)}`;
		if (!el.hasClass(severity)) {
			el.removeClasses(SEVERITY_CLASSES);
			el.addClass(severity);
		}
	}
}
