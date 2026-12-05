import { Modal, Setting, setIcon, type App } from "obsidian";
import { MOVE_STEPS, type MoveActivity, type MoveFlow, type MoveState, type MoveStep, type StepState } from "../app/MoveFlow";
import { errorMessage } from "../net/errors";
import { ROOT_FOLDER_NAME } from "../sync/SyncEngine";

/** What the move window needs from the plugin. */
export interface MoveHost {
	readonly app: App;
	openSettings(tab?: string): void;
	/** The old plugin is still installed (the last screen offers to uninstall it). */
	legacyPluginInstalled(): Promise<boolean>;
	/** Uninstalls the old plugin; false when Obsidian offers no way to. */
	uninstallLegacyPlugin(): Promise<boolean>;
}

const STEP_LABELS: Record<MoveStep, string> = {
	disable: "Turn off Google Drive Sync",
	"sign-in": "Sign in to Google",
	folder: "Find this vault on Google Drive",
	import: "Bring over the old plugin's files",
	clean: "Remove lastSync and the old plugin's logs",
	upload: "Sync with Synx",
};

const STEP_MARKS: Record<StepState, string> = {
	waiting: "",
	active: "",
	done: "✓",
	skipped: "–",
	warning: "!",
	failed: "×",
};

const STEP_STATE_TEXT: Record<StepState, string> = {
	waiting: "not started",
	active: "in progress",
	done: "done",
	skipped: "skipped",
	warning: "done, see the notes",
	failed: "stopped",
};

const TITLES: Record<MoveState["stage"], string> = {
	ready: "Move to Synx",
	running: "Moving to Synx",
	failed: "The move stopped",
	done: "Your vault is in Synx",
};

const INTRO =
	"Synx found the Google Drive Sync plugin in this vault and can take over from it in one go. The only thing you do is sign in to Google with a short code.";

/** The Synx logo's arrows, as in docs/assets/logo.svg. */
const LOGO_PATHS = ["M26 48A22 22 0 0 1 64.85 33.86", "M65.8 22.9L64.85 33.86L53.9 32.9", "M70 48A22 22 0 0 1 31.15 62.14", "M30.2 73.1L31.15 62.14L42.1 63.1"];

/** Activities that wait for the user: the transfer animation rests meanwhile. */
const WAITING: ReadonlySet<MoveActivity["kind"]> = new Set(["code", "disable-by-hand", "join", "confirm-import", "token"]);

/**
 * The move from Google Drive Sync, in one window. The flow runs in the
 * plugin: closing the window does not stop it, and opening it again shows
 * where it is. Parts that change often (progress) are updated in place, so
 * the animation keeps running smoothly; the rest is rebuilt when its content
 * changes.
 */
export class MoveModal extends Modal {
	private unsubscribe: (() => void) | null = null;
	private hero!: HTMLElement;
	private ring!: HTMLElement;
	/** What the window is about, above the steps: shown before the start only. */
	private lead!: HTMLElement;
	private stepItems = new Map<MoveStep, HTMLElement>();
	private body!: HTMLElement;
	private footer!: HTMLElement;
	private bar: HTMLElement | null = null;
	private barText: HTMLElement | null = null;
	/** What the body and footer show now: rebuilt only when this changes. */
	private shown = "";
	private clean = true;
	private tokenDraft = "";

	constructor(
		app: App,
		private readonly host: MoveHost,
		private readonly flow: MoveFlow,
		private readonly onClosed: () => void,
	) {
		super(app);
	}

	override onOpen(): void {
		this.modalEl.addClass("synx-move-modal");
		const { contentEl } = this;
		this.clean = this.flow.state().clean;
		this.buildHero(contentEl);
		this.lead = contentEl.createDiv({ cls: "synx-move-lead" });
		const steps = contentEl.createEl("ol", { cls: "synx-move-steps", attr: { "aria-label": "Steps of the move" } });
		for (const step of MOVE_STEPS) {
			const item = steps.createEl("li", { cls: "synx-move-step" });
			item.createSpan({ cls: "synx-move-mark", attr: { "aria-hidden": "true" } });
			item.createSpan({ cls: "synx-move-step-label", text: STEP_LABELS[step] });
			item.createSpan({ cls: "synx-move-step-state" });
			this.stepItems.set(step, item);
		}
		this.body = contentEl.createDiv({ cls: "synx-move-body", attr: { "aria-live": "polite" } });
		this.footer = contentEl.createDiv({ cls: "synx-move-footer" });
		this.unsubscribe = this.flow.subscribe(() => this.render());
		this.render();
	}

	override onClose(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.contentEl.empty();
		this.onClosed();
	}

	// ------------------------------------------------------------------ rendering

	private render(): void {
		const state = this.flow.state();
		this.setTitle(TITLES[state.stage]);
		this.renderHero(state);
		this.renderSteps(state);
		const key = shownKey(state);
		if (key !== this.shown) {
			this.shown = key;
			this.bar = null;
			this.barText = null;
			this.lead.empty();
			if (state.stage === "ready") this.lead.createEl("p", { text: INTRO });
			this.body.empty();
			this.footer.empty();
			this.renderBody(state);
			this.renderFooter(state);
		}
		this.updateProgress(state.activity);
	}

	private buildHero(parent: HTMLElement): void {
		this.hero = parent.createDiv({ cls: "synx-move-hero", attr: { "aria-hidden": "true" } });
		const old = this.hero.createDiv({ cls: "synx-move-device synx-move-old" });
		setIcon(old.createDiv({ cls: "synx-move-icon" }), "cloud");
		old.createDiv({ cls: "synx-move-label", text: "Google Drive Sync" });
		const track = this.hero.createDiv({ cls: "synx-move-track" });
		for (let i = 0; i < 4; i++) track.createSpan({ cls: "synx-move-packet" });
		const synx = this.hero.createDiv({ cls: "synx-move-device synx-move-new" });
		const badge = synx.createDiv({ cls: "synx-move-badge" });
		this.ring = badge.createDiv({ cls: "synx-move-ring" });
		logo(badge.createDiv({ cls: "synx-move-icon synx-move-logo" }));
		setIcon(badge.createDiv({ cls: "synx-move-check" }), "check");
		synx.createDiv({ cls: "synx-move-label", text: "Synx" });
	}

	private renderHero(state: MoveState): void {
		const activity = state.activity;
		const waiting = state.stage === "running" && activity !== null && WAITING.has(activity.kind);
		const phase = state.stage === "running" ? (waiting ? "is-waiting" : "is-running") : `is-${state.stage}`;
		for (const cls of ["is-ready", "is-running", "is-waiting", "is-failed", "is-done"]) this.hero.toggleClass(cls, cls === phase);
	}

	private renderSteps(state: MoveState): void {
		for (const step of MOVE_STEPS) {
			const item = this.stepItems.get(step);
			if (!item) continue;
			const value = state.steps[step];
			for (const cls of ["is-waiting", "is-active", "is-done", "is-skipped", "is-warning", "is-failed"]) item.toggleClass(cls, cls === `is-${value}`);
			// Before the start, the clean step follows the switch below.
			item.toggleClass("is-off", step === "clean" && state.stage === "ready" && !this.clean);
			const mark = item.querySelector(".synx-move-mark");
			if (mark) mark.textContent = STEP_MARKS[value];
			const text = item.querySelector(".synx-move-step-state");
			if (text) text.textContent = state.stage === "ready" ? "" : `(${STEP_STATE_TEXT[value]})`;
		}
	}

	private renderBody(state: MoveState): void {
		switch (state.stage) {
			case "ready":
				return this.renderIntro();
			case "running":
				if (state.activity) this.renderActivity(state.activity);
				return;
			case "failed":
				this.body.createDiv({ cls: "synx-feedback synx-feedback-error synx-move-error", text: state.error ?? "Something went wrong." });
				this.body.createEl("p", { cls: "synx-muted", text: "The finished steps stay done: Try again goes on from the step that stopped." });
				return;
			case "done":
				return this.renderSummary(state);
		}
	}

	private renderIntro(): void {
		const { body } = this;
		new Setting(body)
			.setName("Also remove the old plugin's traces")
			.setDesc("The lastSync line it added to every note, and its journal and log files. Only that line is removed from each note; the files go to the trash.")
			.addToggle((toggle) =>
				toggle.setValue(this.clean).onChange((value) => {
					this.clean = value;
					this.renderSteps(this.flow.state());
				}),
			);
		body.createEl("p", {
			cls: "synx-muted",
			text: "Nothing is overwritten or deleted: different versions of a file are kept side by side. The old plugin's folder on Google Drive stays as it is.",
		});
	}

	private renderActivity(activity: MoveActivity): void {
		const { body } = this;
		switch (activity.kind) {
			case "working":
				body.createDiv({ cls: "synx-move-working", text: activity.text });
				return;
			case "progress": {
				this.barText = body.createDiv({ cls: "synx-move-working", text: activity.text });
				const bar = body.createDiv({ cls: "synx-move-bar" });
				this.bar = bar.createDiv({ cls: "synx-move-bar-fill" });
				return;
			}
			case "code":
				return this.renderCode(activity);
			case "disable-by-hand":
				body.createEl("p", {
					text: "Synx could not turn off Google Drive Sync by itself. Turn it off in Settings → Community plugins; the move goes on by itself once it is off.",
				});
				this.buttons(body, [{ text: "Open community plugins", cta: true, onClick: () => this.host.openSettings("community-plugins") }]);
				return;
			case "join": {
				const created = activity.createdTime ? new Date(activity.createdTime) : null;
				const when = created && Number.isFinite(created.getTime()) ? ` (created ${created.toLocaleDateString()})` : "";
				body.createEl("p", {
					text:
						activity.files > 0
							? `${ROOT_FOLDER_NAME}/${activity.name} already exists on Google Drive${when} and holds ${activity.files} files. Another device has probably moved this vault already.`
							: `${ROOT_FOLDER_NAME}/${activity.name} already exists on Google Drive${when}, and Google Drive cannot tell yet whether it holds files.`,
				});
				body.createEl("p", {
					text: "Sync this device with it? Nothing is deleted: files that differ are kept as two copies. That device brought the old plugin's files over, so they are not imported again here.",
				});
				this.buttons(body, [
					{ text: "Not now", onClick: () => this.flow.answerJoin(false) },
					{ text: "Sync with this folder", cta: true, onClick: () => this.flow.answerJoin(true) },
				]);
				return;
			}
			case "confirm-import":
				body.createEl("p", {
					text: "This vault already syncs with Synx. Files you deleted or renamed since then are still in the old plugin's folder, and the import brings them back (renamed ones under their old name).",
				});
				this.buttons(body, [
					{ text: "Skip the import", onClick: () => this.flow.answerImport(false) },
					{ text: "Import", cta: true, onClick: () => this.flow.answerImport(true) },
				]);
				return;
			case "token":
				return this.renderToken(activity);
		}
	}

	private renderCode(activity: Extract<MoveActivity, { kind: "code" }>): void {
		const { body } = this;
		body.createEl("p", { text: "Open Google's page, sign in with the Google account Synx should use, and enter this code:" });
		const code = body.createDiv({ cls: "synx-move-code", text: activity.userCode });
		code.setAttr("aria-label", `Code ${activity.userCode.split("").join(" ")}`);
		const copy = { text: "Copy code", onClick: () => void this.copyCode(activity.userCode, copyButton) };
		const buttons = this.buttons(body, [copy, { text: "Open Google page", cta: true, onClick: () => window.open(activity.verificationUrl) }]);
		const copyButton = buttons[0];
		const until = new Date(activity.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		body.createEl("p", { cls: "synx-muted", text: `Synx goes on by itself once you allow access. The code works until ${until}.` });
	}

	private async copyCode(code: string, button: HTMLButtonElement | undefined): Promise<void> {
		let copied: boolean;
		try {
			await navigator.clipboard.writeText(code);
			copied = true;
		} catch {
			copied = false;
		}
		if (!button) return;
		button.setText(copied ? "Copied ✓" : "Clipboard unavailable");
		window.setTimeout(() => button.setText("Copy code"), 2000);
	}

	private renderToken(activity: Extract<MoveActivity, { kind: "token" }>): void {
		const { body } = this;
		if (activity.message) body.createDiv({ cls: "synx-feedback synx-feedback-error", text: activity.message });
		body.createEl("p", {
			text: activity.canReuse
				? "To bring over the old plugin's files, Synx needs its sign-in. Paste a new token from the old plugin's sign-in page, or leave the field empty to try the stored one again."
				: "To bring over the old plugin's files, Synx needs its sign-in, and this device does not have it. Open the old plugin's sign-in page, sign in with the Google account the old plugin used, copy the token it shows and paste it here.",
		});
		if (activity.server) {
			body.createEl("p", { cls: "synx-muted", text: `The token goes to ${activity.server}, the old plugin's sign-in server, only to read the old files.` });
		}
		const input = body.createEl("input", { cls: "synx-move-token", attr: { type: "password", autocomplete: "off", placeholder: "Old sign-in token" } });
		input.value = this.tokenDraft;
		const buttons: ButtonSpec[] = [{ text: "Skip the import", onClick: () => this.submitToken(null) }];
		const page = activity.signInUrl;
		if (page) buttons.push({ text: "Open old sign-in page", onClick: () => window.open(page) });
		buttons.push({ text: "Continue", cta: true, onClick: () => this.submitToken(input.value) });
		const made = this.buttons(body, buttons);
		const continueButton = made[made.length - 1];
		const update = (): void => {
			this.tokenDraft = input.value;
			if (continueButton) continueButton.disabled = !activity.canReuse && !input.value.trim();
		};
		input.addEventListener("input", update);
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && (activity.canReuse || input.value.trim())) this.submitToken(input.value);
		});
		update();
	}

	private submitToken(value: string | null): void {
		// The token is handed over once and never kept in the window.
		this.tokenDraft = "";
		this.flow.answerToken(value === null ? { skip: true } : { token: value });
	}

	private renderSummary(state: MoveState): void {
		const list = this.body.createEl("ul", { cls: "synx-move-summary" });
		for (const line of state.summary) list.createEl("li", { cls: `is-${line.tone}`, text: line.text });
		if (state.steps.import === "done" || state.steps.import === "warning") {
			this.body.createEl("p", {
				cls: "synx-muted",
				text: "The old plugin's folder on Google Drive stays as it was. Delete it yourself once you have checked your files.",
			});
		}
	}

	private renderFooter(state: MoveState): void {
		const { footer } = this;
		switch (state.stage) {
			case "ready":
				this.buttons(footer, [
					{ text: "Later", onClick: () => this.close() },
					{ text: "Move to Synx", cta: true, onClick: () => this.flow.start(this.clean) },
				]);
				return;
			case "running":
				footer.createDiv({ cls: "synx-muted synx-move-hint", text: "You can close this window: the move goes on, and the Synx panel brings it back." });
				this.buttons(footer, [{ text: "Hide", onClick: () => this.close() }]);
				return;
			case "failed":
				this.buttons(footer, [
					{ text: "Close", onClick: () => this.close() },
					{ text: "Open settings", onClick: () => this.host.openSettings() },
					{ text: "Try again", cta: true, onClick: () => this.flow.retry() },
				]);
				return;
			case "done":
				this.renderDoneFooter();
				return;
		}
	}

	private renderDoneFooter(): void {
		const { footer } = this;
		const status = footer.createDiv({ cls: "synx-muted synx-move-hint" });
		const row = footer.createDiv({ cls: "synx-move-buttons" });
		const done = row.createEl("button", { text: "Done", cls: "mod-cta" });
		done.addEventListener("click", () => this.close());
		void this.host.legacyPluginInstalled().then((installed) => {
			if (!installed || !row.isConnected) return;
			const uninstall = createEl("button", { text: "Uninstall Google Drive Sync" });
			row.prepend(uninstall);
			uninstall.addEventListener("click", () => {
				uninstall.disabled = true;
				status.setText("Uninstalling Google Drive Sync…");
				this.host
					.uninstallLegacyPlugin()
					.then((removed) => {
						if (removed) {
							status.setText("Google Drive Sync is uninstalled.");
							uninstall.remove();
						} else {
							status.setText("Obsidian did not let Synx uninstall it. Uninstall Google Drive Sync in Settings → Community plugins.");
							uninstall.disabled = false;
						}
					})
					.catch((error: unknown) => {
						status.setText(`Could not uninstall it: ${errorMessage(error)}`);
						uninstall.disabled = false;
					});
			});
		});
	}

	private updateProgress(activity: MoveActivity | null): void {
		const determinate = activity?.kind === "progress" && activity.total > 0;
		const ratio = determinate ? Math.min(1, activity.done / activity.total) : 0;
		this.hero.toggleClass("is-determinate", determinate);
		setProgress(this.ring, ratio);
		if (activity?.kind !== "progress") return;
		if (this.barText) this.barText.setText(activity.text);
		if (this.bar) {
			this.bar.toggleClass("is-indeterminate", !determinate);
			setProgress(this.bar, ratio);
		}
	}

	private buttons(parent: HTMLElement, specs: readonly ButtonSpec[]): HTMLButtonElement[] {
		const row = parent.createDiv({ cls: "synx-move-buttons" });
		return specs.map((spec) => {
			const button = row.createEl("button", { text: spec.text, cls: spec.cta ? "mod-cta" : "" });
			button.addEventListener("click", spec.onClick);
			return button;
		});
	}
}

interface ButtonSpec {
	text: string;
	cta?: boolean;
	onClick: () => void;
}

/** What the body shows, without the progress counts (those are updated in place). */
function shownKey(state: MoveState): string {
	const activity = state.activity;
	const shown = activity?.kind === "progress" ? { kind: "progress" } : activity;
	return JSON.stringify([state.stage, shown, state.error, state.summary.length]);
}

/** The share done, 0 to 1, for the ring and the bar (CSS reads it). */
function setProgress(el: HTMLElement, ratio: number): void {
	el.style.setProperty("--synx-move-progress", String(ratio));
}

function logo(parent: HTMLElement): void {
	const svg = parent.createSvg("svg", { attr: { viewBox: "0 0 96 96", focusable: "false" } });
	svg.createSvg("rect", { cls: "synx-move-logo-bg", attr: { width: "96", height: "96", rx: "22" } });
	const arrows = svg.createSvg("g", { cls: "synx-move-logo-arrows" });
	for (const d of LOGO_PATHS) arrows.createSvg("path", { attr: { d } });
	svg.createSvg("circle", { cls: "synx-move-logo-dot", attr: { cx: "48", cy: "48", r: "5.5" } });
}
