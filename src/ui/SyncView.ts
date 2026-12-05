import { ItemView, setIcon, type WorkspaceLeaf } from "obsidian";
import { OAUTH_CLIENT_REASON, errorMessage } from "../net/errors";
import { needsAttention, type SyncStatus } from "../sync/SyncController";
import { ROOT_FOLDER_NAME } from "../sync/SyncEngine";
import type { SyncHost } from "./host";
import {
	PHASE_ICON,
	attentionNeeded,
	clockTime,
	conflictKind,
	describeWarning,
	joinPrompt,
	phaseLabel,
	phaseSeverity,
	relativeTime,
	summarizeCounts,
	type ConflictKind,
} from "./format";

export const SYNC_VIEW_TYPE = "synx-panel";

/** Status changes arrive on every progress tick: rebuild the panel at most this often. */
const RENDER_DELAY_MS = 200;
/** Long lists (thousands of too-large files after lowering the limit) are cut here. */
const MAX_ROWS = 200;
/** Fields that change during a cycle without changing anything but the progress line. */
const PROGRESS_FIELDS = new Set<keyof SyncStatus>(["progress", "message", "nextSyncAt"]);

function progressText(status: SyncStatus): string {
	return status.progress ? `${status.progress.done} of ${status.progress.total}` : "Checking for changes…";
}

/**
 * How each kind of conflict copy is explained. A recovered copy holds another
 * device's edits, which this device's upload had replaced on Google Drive: it
 * must not read like a stale draft of this device that is safe to delete.
 */
const CONFLICT_TEXT: Record<ConflictKind, { title: (n: number) => string; detail: string; dismissAll: string }> = {
	"local-copy": {
		title: (n) => `${n} ${n === 1 ? "conflict" : "conflicts"} resolved by keeping both versions`,
		detail: "The version from Google Drive stayed in place; this device's version was saved next to it.",
		dismissAll: "Dismiss all conflict notices",
	},
	recovered: {
		title: (n) => `${n} ${n === 1 ? "version" : "versions"} from another device recovered`,
		detail:
			"Another device changed these files at the same time, and this device's upload replaced its version on Google Drive. " +
			"Synx got the other device's version back from Google Drive's version history and saved it next to this device's version. " +
			"The copy holds the other device's edits: compare the two before you delete it.",
		dismissAll: "Dismiss all notices about recovered versions",
	},
};

/**
 * The sync panel: current state, everything that needs the user (with the
 * action right next to it), warnings and recent activity. This replaces
 * pop-up notifications entirely.
 *
 * Progress ticks only update the progress line in place; anything else
 * rebuilds the panel, throttled, keeping the sections the user expanded.
 * A live region outside the rebuilt part announces phase changes to screen
 * readers (there are no pop-ups to do it).
 */
export class SyncView extends ItemView {
	private unsubscribe: (() => void) | null = null;
	private flash: { text: string; at: number } | null = null;
	/** The status the panel shows (also after in-place progress updates). */
	private shown: SyncStatus | null = null;
	private progressEl: HTMLElement | null = null;
	private renderTimer: number | null = null;
	/** Collapsible sections the user expanded; they stay open across rebuilds. */
	private readonly openSections = new Set<string>();
	/** Rebuilt on every render. */
	private bodyEl: HTMLElement | null = null;
	/** Persistent, visually hidden: what is written here is announced. */
	private liveEl: HTMLElement | null = null;
	private announced = "";

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: SyncHost,
	) {
		super(leaf);
	}

	getViewType(): string {
		return SYNC_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Synx";
	}

	override getIcon(): string {
		return "cloud";
	}

	protected override async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("synx-panel");
		// A live region only announces changes once it is already in the page.
		this.liveEl = this.contentEl.createDiv({ cls: "synx-sr-only", attr: { role: "status", "aria-live": "polite" } });
		this.bodyEl = this.contentEl.createDiv();
		this.unsubscribe = this.host.subscribe((status, hostChanged) => this.onStatus(status, hostChanged));
		// Keep relative times fresh.
		this.registerInterval(window.setInterval(() => this.requestRender(), 30_000));
		this.render();
		await Promise.resolve();
	}

	protected override async onClose(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
		this.renderTimer = null;
		await Promise.resolve();
	}

	/** Shows the outcome of a command inline, in place of a pop-up. */
	showMessage(text: string): void {
		this.flash = { text, at: Date.now() };
		this.render();
	}

	private onStatus(status: SyncStatus, hostChanged: boolean): void {
		if (!hostChanged && this.patchProgress(status)) return;
		this.requestRender();
	}

	/** Updates only the progress line when nothing else changed; false when a rebuild is needed. */
	private patchProgress(next: SyncStatus): boolean {
		const prev = this.shown;
		if (!prev || !this.progressEl || prev.phase !== "syncing" || next.phase !== "syncing") return false;
		for (const key of Object.keys(next) as (keyof SyncStatus)[]) {
			if (!PROGRESS_FIELDS.has(key) && prev[key] !== next[key]) return false;
		}
		this.progressEl.setText(progressText(next));
		this.shown = next;
		return true;
	}

	private requestRender(): void {
		if (this.renderTimer !== null) return;
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			this.render();
		}, RENDER_DELAY_MS);
	}

	private render(): void {
		if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
		this.renderTimer = null;
		const root = this.bodyEl;
		if (!root) return;
		const status = this.host.getStatus();
		this.shown = status;
		this.progressEl = null;
		const scroll = this.contentEl.scrollTop;
		root.empty();
		this.renderHeader(root, status);
		this.renderActions(root, status);
		this.renderAttention(root, status);
		this.renderWarnings(root, status);
		this.renderActivity(root, status);
		this.contentEl.scrollTop = scroll;
		this.announce(status);
	}

	/** Announces the phase (and whether the user is needed) when it changed; never progress ticks. */
	private announce(status: SyncStatus): void {
		const attention = attentionNeeded(status, this.host.settingsProblem() !== null);
		const label = phaseLabel(status);
		const key = `${status.phase}|${label}|${attention}|${status.reason ?? ""}`;
		if (key === this.announced) return;
		const first = this.announced === "";
		this.announced = key;
		// Opening the panel is not news.
		if (first) return;
		const detail = status.message && status.message !== label && status.phase !== "syncing" ? `: ${status.message}` : "";
		this.liveEl?.setText(`Synx: ${label}${detail}${attention ? ". Needs your attention." : ""}`);
	}

	private renderHeader(root: HTMLElement, status: SyncStatus): void {
		const header = root.createDiv({ cls: `synx-header synx-${phaseSeverity(status)}` });
		const icon = header.createDiv({ cls: "synx-header-icon", attr: { "aria-hidden": "true" } });
		setIcon(icon, PHASE_ICON[status.phase]);
		icon.toggleClass("synx-spinning", status.phase === "syncing");
		const text = header.createDiv({ cls: "synx-header-text" });
		const label = phaseLabel(status);
		text.createDiv({ cls: "synx-phase", text: label });
		const line = text.createDiv({ cls: "synx-muted" });
		if (status.phase === "syncing") {
			this.progressEl = line.createSpan({ text: progressText(status) });
			if (status.lastSyncAt) line.appendText(` · Last synced ${relativeTime(status.lastSyncAt)}`);
		} else {
			const details: string[] = [];
			if (status.message && status.message !== label) details.push(status.message);
			if (status.lastSyncAt) details.push(`Last synced ${relativeTime(status.lastSyncAt)}`);
			if (status.nextSyncAt) details.push(`next check ${relativeTime(status.nextSyncAt)}`);
			if (details.length) line.setText(details.join(" · "));
			else line.remove();
		}
		const account = this.host.account();
		if (account?.emailAddress) text.createDiv({ cls: "synx-muted", text: account.emailAddress });
		if (this.flash && Date.now() - this.flash.at < 60_000) {
			root.createDiv({ cls: "synx-flash", text: this.flash.text });
		}
	}

	private renderActions(root: HTMLElement, status: SyncStatus): void {
		const { controller } = this.host;
		const row = root.createDiv({ cls: "synx-actions" });
		const syncButton = row.createEl("button", { cls: "mod-cta", text: "Sync now" });
		const blocked = status.phase === "blocked";
		syncButton.disabled = blocked || status.phase === "syncing" || !this.host.isLoggedIn();
		syncButton.addEventListener("click", () => void controller.syncNow());

		const paused = controller.isPaused();
		const pauseButton = row.createEl("button", { text: paused ? "Resume" : "Pause" });
		pauseButton.disabled = blocked;
		pauseButton.addEventListener("click", () => (paused ? controller.resume() : controller.pause()));

		// File names are replaced by pseudonyms: the log can go into a public bug report as is.
		const logButton = row.createEl("button", { text: "Copy debug log", attr: { "aria-label": "Copy debug log (file names hidden)" } });
		logButton.addEventListener("click", () => {
			void this.host.copyDebugLog().then((ok) => {
				logButton.setText(ok ? "Copied ✓" : "Clipboard unavailable");
				window.setTimeout(() => logButton.setText("Copy debug log"), 2000);
			});
		});
	}

	private renderAttention(root: HTMLElement, status: SyncStatus): void {
		const importPending = this.host.legacyImportPending();
		const clientProblem = status.reason === OAUTH_CLIENT_REASON;
		const settingsProblem = this.host.settingsProblem();
		const moving = this.host.moveActive();
		if (!needsAttention(status) && status.phase !== "logged-out" && !importPending && !clientProblem && settingsProblem === null && !moving) return;
		const section = this.section(root, "Needs your attention");
		const { controller } = this.host;

		if (moving) {
			const item = this.item(section, "info", "The move from Google Drive Sync is not finished", "Open it to see where it stands.");
			this.button(item, "Show the move", () => this.host.openMove(), true);
		}

		if (status.phase === "blocked") this.renderBlocked(section, status);
		else if (settingsProblem !== null) {
			// The file broke while sync was running: it keeps the settings it had, and nothing is saved over the file.
			const item = this.item(section, "error", "Synx's settings file could not be read", settingsProblem);
			this.button(item, "Open settings", () => this.host.openSettings(), true);
		}
		if (importPending) {
			const pluginOn = this.host.legacyPluginEnabled();
			const started = this.host.legacyImportStarted();
			const item = this.item(
				section,
				"info",
				started ? "Some files from Google Drive Sync are not in Synx yet" : "Files from Google Drive Sync are not in Synx yet",
				pluginOn
					? "Bring them over once Google Drive Sync is disabled, so nothing is left behind in the old plugin's folder."
					: started
						? "The last import left files behind; settings list them and say why."
						: "Bring them over once so nothing is left behind in the old plugin's folder. Size limits and exclusions apply per device.",
			);
			if (!moving) this.button(item, "Move to Synx", () => this.host.openMove(), true);
			this.button(item, "Open settings", () => this.host.openSettings());
			this.button(item, "Not needed", () => {
				this.host.dismissLegacyImport().catch((error: unknown) => this.showMessage(`Could not save that: ${errorMessage(error)}`));
			});
		}
		if (status.phase === "logged-out") {
			const item = this.item(section, "error", "Not signed in to Google Drive");
			this.button(item, "Open settings", () => this.host.openSettings(), true);
		}
		if (status.phase === "auth-error") {
			// Signing in again replaces the sign-in; nothing has to be signed out first.
			const item = this.item(section, "error", status.message, "Sign in again with a new code; the code is shown in settings.");
			this.button(
				item,
				"Sign in again",
				() => {
					void this.host.startSignIn();
					this.host.openSettings();
				},
				true,
			);
		}
		if (clientProblem) {
			const item = this.item(section, "error", status.message, "This is not something you can fix in settings.");
			this.button(item, "Copy debug log", () => void this.host.copyDebugLog());
		}
		if (status.phase === "needs-setup") this.renderSetup(section, status);
		if (status.heldDeletions.length) {
			const reason =
				status.holdReason === "incomplete-snapshot"
					? "Part of the vault looked missing, so deletions were paused to be safe."
					: "This many deletions at once needs your confirmation.";
			const item = this.item(section, "warning", `${status.heldDeletions.length} deletions are on hold`, reason);
			this.button(item, "Review", () => this.host.reviewDeletions(), true);
		}
		const serious = status.problems.filter((p) => p.kind === "loop" || p.count >= 3);
		for (const problem of serious.slice(0, MAX_ROWS)) {
			const title = problem.kind === "loop" ? "Paused: keeps changing after every download" : `Failing: ${problem.message}`;
			const item = this.item(section, "warning", problem.path, `${title}. Next try ${relativeTime(problem.retryAt)}.`);
			this.button(item, "Retry now", () => controller.retryProblems(problem.path), false, `Retry ${problem.path} now`);
		}
		if (serious.length > MAX_ROWS) {
			const item = this.item(section, "warning", `…and ${serious.length - MAX_ROWS} more files that keep failing`);
			this.button(item, "Retry all now", () => controller.retryProblems());
		}
		// Recovered versions first: deleting one of those loses another device's work.
		for (const kind of ["recovered", "local-copy"] as const) this.renderConflicts(section, status, kind);
	}

	/** The conflict copies of one kind, each with a link to open it and a way to dismiss the notice. */
	private renderConflicts(section: HTMLElement, status: SyncStatus, kind: ConflictKind): void {
		const conflicts = status.conflicts.filter((conflict) => conflictKind(conflict) === kind);
		if (!conflicts.length) return;
		const { controller } = this.host;
		const text = CONFLICT_TEXT[kind];
		const item = this.item(section, kind === "recovered" ? "warning" : "info", text.title(conflicts.length), text.detail);
		// "Dismiss all" of one kind leaves the notices of the other kind.
		const dismissAll = (): void => {
			if (conflicts.length === status.conflicts.length) controller.dismissConflict();
			else for (const conflict of conflicts) controller.dismissConflict(conflict.copy);
		};
		this.button(item, "Dismiss all", dismissAll, false, text.dismissAll);
		const list = item.createEl("ul", { cls: "synx-list" });
		for (const conflict of conflicts.slice(0, MAX_ROWS)) {
			const li = list.createEl("li");
			const link = li.createEl("a", { text: conflict.copy, href: "#" });
			link.addEventListener("click", (event) => {
				event.preventDefault();
				this.openCopy(conflict.copy);
			});
			const where = kind === "recovered" ? `another device's version of ${conflict.path}` : `this device's version of ${conflict.path}`;
			li.createSpan({ cls: "synx-muted", text: ` · ${where} · ${clockTime(conflict.at)}` });
			const dismiss = li.createEl("button", {
				cls: "clickable-icon synx-dismiss",
				attr: { "aria-label": `Dismiss the notice about ${conflict.copy}` },
			});
			setIcon(dismiss, "x");
			dismiss.addEventListener("click", () => controller.dismissConflict(conflict.copy));
		}
	}

	private renderBlocked(section: HTMLElement, status: SyncStatus): void {
		if (this.host.settingsProblem() !== null) {
			const item = this.item(section, "error", status.message);
			this.button(item, "Open settings", () => this.host.openSettings(), true);
		} else if (this.host.startupFailed()) {
			const item = this.item(section, "error", status.message, "Nothing is synced until it starts.");
			this.button(item, "Try again", () => this.host.retryStartup(), true);
			this.button(item, "Copy debug log", () => void this.host.copyDebugLog());
		} else {
			const item = this.item(section, "error", status.message, "Sync starts on its own once that is done.");
			// The old plugin is what blocks: the move turns it off and takes over from it.
			if (this.host.legacyPluginEnabled() && !this.host.moveActive()) this.button(item, "Move to Synx", () => this.host.openMove(), true);
			this.button(item, "Open community plugins", () => this.host.openSettings("community-plugins"));
		}
	}

	/** The vault is not linked yet: join an existing folder, or create one (in settings). */
	private renderSetup(section: HTMLElement, status: SyncStatus): void {
		const join = joinPrompt(status, ROOT_FOLDER_NAME);
		if (join) {
			const item = this.item(section, "warning", "Sync with the existing folder?", join.text);
			this.button(
				item,
				"Sync with this folder",
				() => {
					this.host.approveJoin(join.folderId).catch((error: unknown) => this.showMessage(`Could not save that: ${errorMessage(error)}`));
				},
				true,
			);
			this.button(item, "Use a different name", () => this.host.openSettings(undefined, "folder-name"));
			return;
		}
		const item = this.item(section, "error", status.message || "The vault is not linked to Google Drive yet");
		this.button(item, "Open settings", () => this.host.openSettings(), true);
	}

	/**
	 * Opens a conflict copy by its exact path. Not as link text: that would
	 * parse "#", "^" and "|" in the name and create an empty note when the
	 * copy was renamed or deleted meanwhile.
	 */
	private openCopy(path: string): void {
		const file = this.app.vault.getFileByPath(path);
		if (!file) {
			this.host.controller.dismissConflict(path);
			this.showMessage(`"${path}" no longer exists (renamed or deleted), so it was removed from the list.`);
			return;
		}
		this.app.workspace
			.getLeaf("tab")
			.openFile(file)
			.catch((error: unknown) => this.showMessage(`Could not open "${path}": ${errorMessage(error)}`));
	}

	private renderWarnings(root: HTMLElement, status: SyncStatus): void {
		const rows = status.warnings.map(describeWarning).filter((w): w is { path: string; text: string } => w !== null);
		const minor = status.problems.filter((p) => p.kind === "failing" && p.count < 3);
		const total = rows.length + status.tooLarge.length + minor.length;
		if (!total) return;
		const details = this.collapsible(root, "not-synced", `Not synced right now (${total})`);
		const list = details.createEl("ul", { cls: "synx-list" });
		const all: { path: string; text: string }[] = [
			...rows,
			...status.tooLarge.slice(0, MAX_ROWS).map((path) => ({ path, text: "Larger than the size limit in settings" })),
			...minor.slice(0, MAX_ROWS).map((p) => ({ path: p.path, text: `Retrying ${relativeTime(p.retryAt)}: ${p.message}` })),
		];
		for (const row of all.slice(0, MAX_ROWS)) this.listRow(list, row.path, row.text);
		if (total > MAX_ROWS) list.createEl("li", { cls: "synx-muted", text: `…and ${total - MAX_ROWS} more` });
	}

	private renderActivity(root: HTMLElement, status: SyncStatus): void {
		if (!status.activity.length) return;
		const section = this.section(root, "Recent activity");
		const list = section.createEl("ul", { cls: "synx-list synx-activity" });
		for (const entry of status.activity) {
			const li = list.createEl("li");
			li.createSpan({ cls: "synx-time", text: clockTime(entry.at) });
			if (entry.error) li.createSpan({ cls: "synx-error-text", text: entry.error });
			else li.createSpan({ text: summarizeCounts(entry.counts ?? {}, entry.conflicts ?? 0) });
		}
	}

	// ------------------------------------------------------------------ building blocks

	private section(root: HTMLElement, title: string): HTMLElement {
		const section = root.createDiv({ cls: "synx-section" });
		section.createDiv({ cls: "synx-section-title", text: title });
		return section;
	}

	/** A collapsible section that remembers whether the user expanded it. */
	private collapsible(root: HTMLElement, key: string, summary: string): HTMLDetailsElement {
		const details = root.createEl("details", { cls: "synx-section" });
		details.open = this.openSections.has(key);
		details.createEl("summary", { text: summary });
		details.addEventListener("toggle", () => {
			if (details.open) this.openSections.add(key);
			else this.openSections.delete(key);
		});
		return details;
	}

	private item(parent: HTMLElement, severity: "error" | "warning" | "info", title: string, detail?: string): HTMLElement {
		const item = parent.createDiv({ cls: `synx-item synx-item-${severity}` });
		item.createDiv({ cls: "synx-item-title", text: title });
		if (detail) item.createDiv({ cls: "synx-muted", text: detail });
		return item;
	}

	/** `label`: what a screen reader announces when the visible text alone would be ambiguous in a list. */
	private button(parent: HTMLElement, text: string, onClick: () => void, cta = false, label?: string): void {
		const button = parent.createEl("button", { text, cls: cta ? "mod-cta" : "", ...(label ? { attr: { "aria-label": label } } : {}) });
		button.addEventListener("click", onClick);
	}

	private listRow(list: HTMLElement, path: string, text: string): void {
		const li = list.createEl("li");
		li.createDiv({ cls: "synx-path", text: path });
		li.createDiv({ cls: "synx-muted", text });
	}
}
