import { PluginSettingTab, Setting, type ButtonComponent, type Plugin } from "obsidian";
import type { LegacyImportInfo, LegacyImportOutcome } from "../app/LegacyMigration";
import { OAUTH_CLIENT_REASON, errorMessage } from "../net/errors";
import type { LastSyncRemoval } from "../obsidian/legacyCleanup";
import type { TokenStorageKind } from "../obsidian/secrets";
import { MAX_FILE_SIZE_MB, POLL_INTERVAL, type PluginSettings } from "../settings/types";
import { effectiveRemoteName, parseWholeNumber, remoteNameProblem } from "../settings/values";
import { parseExclusionText } from "../sync/exclusions";
import { ROOT_FOLDER_NAME } from "../sync/SyncEngine";
import type { RemoteBinding } from "../sync/StateStore";
import { joinPrompt, relativeTime } from "./format";
import type { SettingsFocus, SyncHost } from "./host";
import { confirm, destructive } from "./modals";

export type ActionResult = { ok: true } | { ok: false; message: string };

export interface SettingsHost extends SyncHost {
	readonly settings: Readonly<PluginSettings>;
	readonly vaultName: string;
	/**
	 * Saves `patch`, then applies it to the running sync. When it cannot be
	 * saved it throws and nothing changes: what the tab shows, what is on disk
	 * and what sync uses never disagree.
	 */
	updateSettings(patch: Partial<PluginSettings>): Promise<void>;
	/** Where this device keeps the sign-in. */
	tokenStorage(): TokenStorageKind;
	/** False when this build has no Google OAuth client. */
	signInAvailable(): boolean;
	cancelSignIn(): void;
	/** Forgets the sign-in on this device only; other devices stay signed in. */
	signOut(): Promise<void>;
	/** Withdraws Synx's access at Google (every device of the account), then signs out here. */
	disconnectGoogle(): Promise<ActionResult>;
	binding(): RemoteBinding | null;
	createRemoteVault(): Promise<ActionResult>;
	/** Names of the vault folders in the Synx folder on Google Drive that this build can see. */
	listRemoteVaults(): Promise<{ ok: true; names: string[] } | { ok: false; message: string }>;
	resetSyncState(): Promise<void>;
	legacyImportInfo(): LegacyImportInfo;
	/** Copies the old plugin's files into the vault; `token` is a freshly pasted old sign-in token, if any. */
	importLegacyFiles(token: string | null, onProgress: (done: number, total: number) => void): Promise<LegacyImportOutcome>;
	/** Throws while the old plugin is enabled. */
	cleanLegacyFiles(): Promise<number>;
	/** Throws while the old plugin is enabled. */
	removeLegacyLastSync(): Promise<LastSyncRemoval>;
	/** The field to focus, once: settings were opened for it. */
	consumeSettingsFocus(): SettingsFocus | null;
	/** Reads data.json again after the user fixed it; throws while it still cannot be used. */
	reloadSettingsFile(): Promise<void>;
	/** Replaces an unreadable data.json with the default settings. */
	resetSettingsFile(): Promise<void>;
}

type Kind = "ok" | "error" | "progress";
type Say = (text: string, kind?: Kind) => void;
type Section = "problem" | "account" | "remote" | "legacy" | "sync" | "advanced";
type BooleanSetting = "autoSync" | "syncAttachments" | "confirmMassDeletion" | "debugLogging";
type NumberSetting = "pollIntervalSec" | "maxFileSizeMB";

const SECTIONS: readonly Section[] = ["problem", "account", "remote", "legacy", "sync", "advanced"];
const NUMBER_BOUNDS: Record<NumberSetting, { min: number; max: number }> = { pollIntervalSec: POLL_INTERVAL, maxFileSizeMB: MAX_FILE_SIZE_MB };
const UNSAVED = "Unsaved changes";

/** Elements that can hold the focus, in document order. */
const FOCUSABLE = "input, textarea, select, button, a[href], [tabindex]";

/** Where the focus was inside an element about to be rebuilt, to put it back on the same control. */
interface FocusSpot {
	index: number;
	tag: string;
	caret: number | null;
}

/** A text field. By tag name: settings can be open in another window, whose classes differ. */
function isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
	return el.tagName === "INPUT" || el.tagName === "TEXTAREA";
}

function focusSpot(root: HTMLElement): FocusSpot | null {
	const active = activeDocument.activeElement;
	if (!active || !root.contains(active)) return null;
	const index = Array.from(root.querySelectorAll(FOCUSABLE)).indexOf(active);
	if (index < 0) return null;
	let caret: number | null = null;
	try {
		if (isTextField(active)) caret = active.selectionStart;
	} catch {
		// Number inputs have no caret position.
	}
	return { index, tag: active.tagName, caret };
}

function restoreFocus(root: HTMLElement, spot: FocusSpot | null): void {
	if (!spot) return;
	const target = root.querySelectorAll<HTMLElement>(FOCUSABLE)[spot.index];
	// A different control at that place (the section changed shape): better no focus than the wrong one.
	if (target?.tagName !== spot.tag) return;
	target.focus();
	if (spot.caret === null || !isTextField(target)) return;
	try {
		const at = Math.min(spot.caret, target.value.length);
		target.setSelectionRange(at, at);
	} catch {
		// Number inputs have no caret position.
	}
}

/** What the Sync and Advanced sections show; they re-render when it changes, whoever changed it. */
function shownSettings(s: Readonly<PluginSettings>): { sync: string; advanced: string } {
	return {
		sync: JSON.stringify([s.autoSync, s.pollIntervalSec, s.syncAttachments, s.maxFileSizeMB, s.excludedPaths, s.confirmMassDeletion]),
		advanced: JSON.stringify([s.debugLogging]),
	};
}

/**
 * Runs a button's action with the button disabled. A failure is shown next
 * to the button instead of vanishing (no pop-ups), and the button always
 * comes back.
 */
async function guard(button: ButtonComponent, say: Say, task: () => Promise<void>): Promise<void> {
	button.setDisabled(true);
	try {
		await task();
	} catch (error) {
		say(errorMessage(error), "error");
	} finally {
		button.setDisabled(false);
	}
}

function invalidNumber(key: NumberSetting): string {
	const { min, max } = NUMBER_BOUNDS[key];
	return `Enter a whole number from ${min} to ${max}.`;
}

/** "a, b, c and 4 more" */
function listSome(items: readonly string[], max = 3): string {
	const shown = items.slice(0, max).join(", ");
	return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

/** Where the old sign-in token goes, said before it is sent. */
function serverText(server: Extract<LegacyImportInfo["server"], { ok: true }>): string {
	const which = server.custom ? "the token server the old plugin was set up with" : "the old plugin's own server";
	const plain = server.encrypted ? "" : " The connection is not encrypted: anyone on that network can read the token.";
	return `To reach the old files, the old sign-in is sent to ${server.host} (${which}).${plain}`;
}

/**
 * Synx settings. Every section re-renders on its own while the tab is open
 * when what it shows changes (a sign-in confirmed on a phone, a folder found,
 * the settings file reloaded or changed on another device), so the user never
 * has to close and reopen settings, and never edits a value that is no longer
 * in use. Text typed into a field survives those re-renders: drafts live on
 * the tab, not in the DOM. A change made with the tab's own controls does not
 * re-render its section: the control shows the new value already, and the
 * focus stays where it is.
 */
export class SyncSettingsTab extends PluginSettingTab {
	private unsubscribe: (() => void) | null = null;
	private readonly sections = new Map<Section, HTMLElement>();
	/** What each section was rendered from; a section re-renders when this changes. */
	private shown: Record<Section | "layout", string> | null = null;
	/** Inline messages by setting, kept across re-renders until the tab is closed. */
	private readonly notes = new Map<string, { text: string; kind: Kind }>();
	private readonly noteEls = new Map<string, HTMLElement>();

	private folderDraft: string | null = null;
	private folderInput: HTMLInputElement | null = null;
	/**
	 * Exclusion rules typed but not applied yet, and the saved rules they were
	 * typed over (`base`): when those change elsewhere meanwhile, the draft is
	 * not applied on its own, since it would drop the new rules.
	 */
	private exclusionsDraft: { text: string; base: string } | null = null;
	private exclusionsMarker: HTMLElement | null = null;
	/** Numbers typed but not applied yet (applied when the field is left, on Enter, or when settings close). */
	private readonly numberDrafts = new Map<NumberSetting, string>();
	private legacyTokenDraft = "";
	private importRunning = false;
	private importDetailsOpen = false;
	/** Folders found on Google Drive after "Show existing folders". */
	private remoteFolders: string[] | null = null;

	constructor(
		plugin: Plugin,
		private readonly host: SettingsHost,
	) {
		super(host.app, plugin);
	}

	override display(): void {
		this.renderSections();
	}

	/**
	 * Builds the whole tab. `display()` is Obsidian's to call, and deprecated
	 * since 1.13, so a rebuild from within the tab (a layout change) calls this.
	 */
	private renderSections(): void {
		const { containerEl, host } = this;
		containerEl.empty();
		containerEl.addClass("synx-settings");
		this.sections.clear();
		this.noteEls.clear();
		this.folderInput = null;
		this.unsubscribe ??= host.subscribe(() => this.onHostChange());
		const importPending = host.legacyImportPending();
		this.section("problem");
		this.section("account");
		this.section("remote");
		// Until the old plugin's files are brought over, that matters more than tuning.
		if (importPending) this.section("legacy");
		this.section("sync");
		this.section("advanced");
		if (!importPending) this.section("legacy");
		this.shown = this.signatures();
		this.applyPendingFocus();
	}

	override hide(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.shown = null;
		this.notes.clear();
		// Closing settings right after typing (Escape, the mobile back button) removes the
		// focused field without a blur or change event: what was typed is applied here.
		void this.applyExclusions(false);
		for (const [key, text] of this.numberDrafts) if (parseWholeNumber(text, NUMBER_BOUNDS[key]) !== null) void this.applyNumber(key, text);
		// A number that could not be used is not shown again as if it were in use.
		this.numberDrafts.clear();
		this.folderDraft = null;
		this.legacyTokenDraft = "";
		this.remoteFolders = null;
		super.hide();
	}

	/** Focuses the field the plugin opened settings for (the join prompt's "Use a different name"). */
	applyPendingFocus(): void {
		if (this.host.consumeSettingsFocus() === "folder-name") this.focusFolder(true);
	}

	// ------------------------------------------------------------------ re-rendering

	private section(key: Section): void {
		const el = this.containerEl.createDiv({ cls: "synx-settings-section" });
		this.sections.set(key, el);
		this.renderSection(key, el);
	}

	private renderSection(key: Section, el: HTMLElement): void {
		if (key === "problem") this.renderProblem(el);
		else if (key === "account") this.renderAccount(el);
		else if (key === "remote") this.renderRemote(el);
		else if (key === "sync") this.renderSync(el);
		else if (key === "advanced") this.renderAdvanced(el);
		else this.renderLegacy(el);
	}

	/** Rebuilds one section; the focus stays on the same control (someone may be typing there). */
	private rerender(key: Section): void {
		const el = this.sections.get(key);
		if (!el) return;
		const spot = focusSpot(el);
		el.empty();
		this.renderSection(key, el);
		if (this.shown) this.shown[key] = this.signatures()[key];
		restoreFocus(el, spot);
	}

	/**
	 * A control of the tab is about to save `patch`. It shows the new value
	 * already, so the change it causes must not rebuild its section (the
	 * control would lose the focus): the sections count as showing it.
	 */
	private expectSaved(patch: Partial<PluginSettings>): void {
		if (!this.shown) return;
		const next = shownSettings({ ...this.host.settings, ...patch });
		this.shown.sync = next.sync;
		this.shown.advanced = next.advanced;
	}

	/** That save failed: the sections count as showing the settings in use again (the control went back, or holds a draft). */
	private settledSaved(): void {
		if (!this.shown) return;
		const now = shownSettings(this.host.settings);
		this.shown.sync = now.sync;
		this.shown.advanced = now.advanced;
	}

	private signatures(): Record<Section | "layout", string> {
		const { host } = this;
		const status = host.getStatus();
		const loggedIn = host.isLoggedIn();
		const legacy = host.legacyImportInfo();
		return {
			...shownSettings(host.settings),
			layout: JSON.stringify([host.legacyImportPending()]),
			problem: host.settingsProblem() ?? "",
			account: JSON.stringify([
				host.signInState(),
				loggedIn,
				status.phase === "auth-error" ? status.message : null,
				status.reason === OAUTH_CLIENT_REASON ? status.message : null,
				host.account()?.emailAddress ?? null,
				host.tokenStorage(),
			]),
			remote: JSON.stringify([loggedIn, status.reason, status.details, host.binding(), host.settings.remoteVaultName]),
			// The details are not compared line by line: this runs on every progress tick, and they only change with the summary.
			legacy: JSON.stringify([
				legacy.state,
				legacy.summary,
				legacy.details.length,
				legacy.hasToken,
				legacy.tokenRefused,
				legacy.pluginEnabled,
				legacy.synced,
				legacy.server,
				legacy.signInUrl,
				this.importRunning,
				host.moveActive(),
				host.moveWanted(),
			]),
		};
	}

	/** Status or plugin state changed: re-render what depends on it, keeping drafts and the rest of the tab. */
	private onHostChange(): void {
		const shown = this.shown;
		if (!shown || !this.containerEl.isConnected) return;
		const next = this.signatures();
		if (next.layout !== shown.layout) {
			this.renderSections();
			return;
		}
		for (const key of SECTIONS) {
			if (next[key] === shown[key]) continue;
			shown[key] = next[key];
			this.rerender(key);
		}
	}

	// ------------------------------------------------------------------ building blocks

	/** Inline, persistent feedback under a setting (no pop-ups); survives re-renders. */
	private feedback(setting: Setting, key: string): Say {
		const el = setting.descEl.createDiv({ cls: "synx-feedback" });
		this.noteEls.set(key, el);
		this.paintNote(key);
		return (text, kind = "ok") => this.note(key, text, kind);
	}

	private note(key: string, text: string, kind: Kind = "ok"): void {
		if (text) this.notes.set(key, { text, kind });
		else this.notes.delete(key);
		this.paintNote(key);
	}

	/**
	 * Feedback is announced by screen readers (there are no pop-ups to do it):
	 * progress and results politely, errors at once. A user who hears a toggle
	 * flip back also hears why.
	 */
	private paintNote(key: string): void {
		const el = this.noteEls.get(key);
		if (!el) return;
		const note = this.notes.get(key);
		const error = note?.kind === "error";
		el.setAttr("role", error ? "alert" : "status");
		el.setAttr("aria-live", error ? "assertive" : "polite");
		el.setText(note?.text ?? "");
		el.className = `synx-feedback synx-feedback-${note?.kind ?? "ok"}`;
	}

	/** A toggle that saves at once; when saving fails it flips back and says why. */
	private toggle(setting: Setting, key: BooleanSetting): void {
		const say = this.feedback(setting, key);
		setting.addToggle((t) => {
			let reverting = false;
			t.setValue(this.host.settings[key]).onChange((value) => {
				if (reverting) return;
				const patch: Partial<PluginSettings> = {};
				patch[key] = value;
				this.expectSaved(patch);
				this.host.updateSettings(patch).then(
					() => say(""),
					(error: unknown) => {
						this.settledSaved();
						say(`Not saved: ${errorMessage(error)}`, "error");
						reverting = true;
						t.setValue(this.host.settings[key]);
						reverting = false;
					},
				);
			});
		});
	}

	/**
	 * A whole-number field. Typing only validates; the value is applied when
	 * the field is left or Enter is pressed, so typing "100" does not apply 1
	 * and 10 on the way (each would start a sync with that value), and when
	 * settings close (see `hide`).
	 */
	private numberField(setting: Setting, key: NumberSetting): void {
		const say = this.feedback(setting, key);
		const bounds = NUMBER_BOUNDS[key];
		setting.addText((t) => {
			t.inputEl.type = "number";
			t.inputEl.min = String(bounds.min);
			t.inputEl.max = String(bounds.max);
			t.setValue(this.numberDrafts.get(key) ?? String(this.host.settings[key])).onChange((text) => {
				this.numberDrafts.set(key, text);
				if (parseWholeNumber(text, bounds) === null) say(invalidNumber(key), "error");
				else say("");
			});
			t.inputEl.addEventListener("change", () => {
				const text = this.numberDrafts.get(key);
				if (text !== undefined) void this.applyNumber(key, text);
			});
		});
	}

	/** Applies a typed number; one that cannot be used or saved stays in the field (until settings close), with the reason. */
	private async applyNumber(key: NumberSetting, text: string): Promise<void> {
		const value = parseWholeNumber(text, NUMBER_BOUNDS[key]);
		if (value === null) return this.note(key, invalidNumber(key), "error");
		// Compared with what is in use: after a failed save, entering the value again retries it.
		if (value === this.host.settings[key]) {
			if (this.numberDrafts.get(key) === text) this.numberDrafts.delete(key);
			return this.note(key, "");
		}
		const patch: Partial<PluginSettings> = {};
		patch[key] = value;
		this.expectSaved(patch);
		try {
			await this.host.updateSettings(patch);
			if (this.numberDrafts.get(key) === text) this.numberDrafts.delete(key);
			this.note(key, "");
		} catch (error) {
			this.settledSaved();
			this.note(key, `Not saved: ${errorMessage(error)}`, "error");
		}
	}

	// ------------------------------------------------------------------ settings file

	private renderProblem(el: HTMLElement): void {
		const { host } = this;
		const problem = host.settingsProblem();
		if (problem === null) return;
		new Setting(el).setName("Configuration file").setHeading();
		const setting = new Setting(el).setName("Synx's settings could not be read").setDesc(problem);
		const say = this.feedback(setting, "problem");
		setting
			.addButton((b) =>
				b
					.setButtonText("Reload settings file")
					.setCta()
					.onClick(() =>
						guard(b, say, async () => {
							say("Reading…", "progress");
							await host.reloadSettingsFile();
							say("");
						}),
					),
			)
			.addButton((b) =>
				destructive(b.setButtonText("Reset settings")).onClick(async () => {
					const ok = await confirm(host.app, {
						title: "Reset Synx's settings?",
						body:
							"The settings file is replaced with the default settings. The exclusion rules, the folder name and every other setting in it are gone; the copy made of the broken file, if there is one, stays next to it.\n\n" +
							"Sync then runs right away with the default settings and no exclusion rules. If some files must not be uploaded, copy the rules from the broken file into a fixed one and reload it instead.",
						confirmText: "Reset settings",
						danger: true,
					});
					if (!ok) return;
					await guard(b, say, async () => {
						await host.resetSettingsFile();
						say("");
					});
				}),
			);
	}

	// ------------------------------------------------------------------ account

	private renderAccount(el: HTMLElement): void {
		const { host } = this;
		new Setting(el).setName("Account").setHeading();
		const status = host.getStatus();
		if (status.reason === OAUTH_CLIENT_REASON) {
			const problem = new Setting(el).setName("Google sign-in does not work in this build");
			problem.descEl.createDiv({ cls: "synx-feedback synx-feedback-error", text: status.message, attr: { role: "alert" } });
		}
		const setting = new Setting(el).setName("Google account");
		if (!host.signInAvailable()) {
			setting.setDesc(
				"This build of Synx has no Google sign-in configured. Install a release build, or see the README to build with your own Google Cloud client.",
			);
			return;
		}

		const signIn = host.signInState();
		if (signIn.phase === "code") {
			setting.setDesc("Open the Google page, sign in, and enter this code. Synx is waiting for you to confirm it.");
			const box = setting.descEl.createDiv({ cls: "synx-device-code" });
			box.createDiv({ cls: "synx-device-code-value", text: signIn.userCode });
			box.createDiv({ cls: "synx-muted", text: `${signIn.verificationUrl} · the code expires ${relativeTime(signIn.expiresAt)}` });
			setting
				.addButton((b) =>
					b
						.setButtonText("Open Google page")
						.setCta()
						.onClick(() => window.open(signIn.verificationUrl)),
				)
				.addButton((b) =>
					b.setButtonText("Copy code").onClick(async () => {
						try {
							await navigator.clipboard.writeText(signIn.userCode);
							b.setButtonText("Copied ✓");
						} catch {
							b.setButtonText("Clipboard unavailable");
						}
						window.setTimeout(() => b.setButtonText("Copy code"), 2000);
					}),
				)
				.addButton((b) => b.setButtonText("Cancel").onClick(() => host.cancelSignIn()));
			return;
		}
		if (signIn.phase === "starting") {
			setting.setDesc("Getting a code from Google…");
			setting.addButton((b) => b.setButtonText("Cancel").onClick(() => host.cancelSignIn()));
			return;
		}

		if (!host.isLoggedIn()) {
			setting.setDesc(
				"Sign in with a short code that you confirm on Google's own page, in any browser on any device. Synx only gets access to the files it creates.",
			);
			if (signIn.error) setting.descEl.createDiv({ cls: "synx-feedback synx-feedback-error", text: signIn.error, attr: { role: "alert" } });
			setting.addButton((b) =>
				b
					.setButtonText("Sign in with Google")
					.setCta()
					.onClick(() => void host.startSignIn()),
			);
			return;
		}

		if (status.phase === "auth-error") {
			// Signing in again replaces the sign-in: nothing has to be signed out first.
			setting.setDesc("Google no longer accepts this device's sign-in. Sign in again to continue syncing.");
			setting.descEl.createDiv({ cls: "synx-feedback synx-feedback-error", text: signIn.error ?? status.message, attr: { role: "alert" } });
			const say = this.feedback(setting, "account");
			setting.addButton((b) =>
				b
					.setButtonText("Sign in again")
					.setCta()
					.onClick(() => void host.startSignIn()),
			);
			this.signOutButton(setting, say);
			return;
		}

		const account = host.account();
		setting.setDesc(account?.emailAddress ? `Signed in as ${account.emailAddress}.` : "Signed in.");
		this.signOutButton(setting, this.feedback(setting, "account"));
		this.storageNote(setting);

		const disconnect = new Setting(el)
			.setName("Disconnect Synx from your Google account")
			.setDesc(
				"Withdraws Synx's access at Google. Every device signed in to Synx with this account stops syncing until it signs in again. Your files stay where they are.",
			);
		const sayDisconnect = this.feedback(disconnect, "disconnect");
		disconnect.addButton((b) =>
			destructive(b.setButtonText("Disconnect")).onClick(async () => {
				const ok = await confirm(host.app, {
					title: "Disconnect Synx from your Google account?",
					body:
						"Google withdraws Synx's access to your Google Drive. Every device that syncs with this account stops syncing until it signs in again, not only this one.\n\n" +
						"Your files stay where they are, on every device and on Google Drive. To stop syncing on this device only, sign out instead.",
					confirmText: "Disconnect",
					danger: true,
				});
				if (!ok) return;
				await guard(b, sayDisconnect, async () => {
					sayDisconnect("Disconnecting…", "progress");
					const result = await host.disconnectGoogle();
					sayDisconnect(result.ok ? "" : result.message, "error");
				});
			}),
		);
	}

	private signOutButton(setting: Setting, say: Say): void {
		const { host } = this;
		setting.addButton((b) =>
			b.setButtonText("Sign out").onClick(async () => {
				const ok = await confirm(host.app, {
					title: "Sign out on this device?",
					body: "Sync stops on this device. Your other devices stay signed in and keep syncing. Your files stay where they are, here and on Google Drive.",
					confirmText: "Sign out",
				});
				if (!ok) return;
				await guard(b, say, async () => {
					say("Signing out…", "progress");
					await host.signOut();
					say("");
				});
			}),
		);
	}

	private storageNote(setting: Setting): void {
		const kind = this.host.tokenStorage();
		if (kind === "secret-storage") return;
		const text =
			kind === "memory"
				? "This device could not store the sign-in, so it lasts until Obsidian closes. Obsidian 1.11.4 or later keeps it in its secure storage."
				: "The sign-in is kept in Obsidian's storage on this device, outside the vault. Obsidian 1.11.4 or later keeps it in its secure storage instead.";
		setting.descEl.createDiv({ cls: "synx-muted", text });
	}

	// ------------------------------------------------------------------ remote vault

	private renderRemote(el: HTMLElement): void {
		const { host } = this;
		new Setting(el).setName("Google Drive folder").setHeading();
		const binding = host.binding();
		const status = host.getStatus();
		const linked = binding?.vaultFolderName ?? null;
		const current = effectiveRemoteName(host.settings.remoteVaultName, host.vaultName, linked);
		const folder = new Setting(el)
			.setName("Folder name")
			.setDesc(
				binding
					? `Linked to "${ROOT_FOLDER_NAME}/${binding.vaultFolderName}" on Google Drive. Every device syncing this vault must use the same name.`
					: `Every device syncing this vault must use the same name. Empty means "${current}".`,
			);
		const say = this.feedback(folder, "folder");
		folder
			.addText((t) => {
				this.folderInput = t.inputEl;
				t.setPlaceholder(linked ?? host.vaultName)
					.setValue(this.folderDraft ?? host.settings.remoteVaultName)
					.onChange((value) => {
						this.folderDraft = value;
					});
			})
			.addButton((b) =>
				b.setButtonText("Apply").onClick(() =>
					guard(b, say, () => this.applyFolderName((this.folderDraft ?? host.settings.remoteVaultName).trim())),
				),
			);

		const join = joinPrompt(status, ROOT_FOLDER_NAME);
		if (join) {
			const prompt = new Setting(el).setName("Sync with the existing folder?").setDesc(join.text);
			const sayJoin = this.feedback(prompt, "join");
			prompt
				.addButton((b) =>
					b
						.setButtonText("Sync with this folder")
						.setCta()
						.onClick(() =>
							guard(b, sayJoin, async () => {
								await host.approveJoin(join.folderId);
								sayJoin("Agreed. The next sync links this vault to the folder.");
							}),
						),
				)
				.addButton((b) => b.setButtonText("Use a different name").onClick(() => this.focusFolder(true)));
		}

		// Only for a folder that is really missing: a sign-in or client problem is not fixed by creating one.
		if (host.isLoggedIn() && status.reason === "remote-vault-missing") this.renderCreate(el, current, binding);
	}

	private renderCreate(el: HTMLElement, name: string, binding: RemoteBinding | null): void {
		const { host } = this;
		const create = new Setting(el)
			.setName("Create the folder")
			.setDesc(
				`No folder "${ROOT_FOLDER_NAME}/${name}" was found on Google Drive. Create it on the first device only; other devices then find it by name. ` +
					"If another device already syncs this vault under a different name, use that name instead.",
			);
		const say = this.feedback(create, "create");
		create
			.addButton((b) =>
				b
					.setButtonText("Create and upload this vault")
					.setCta()
					.onClick(async () => {
						let body = "This vault's files are uploaded to it. Do this on one device; on the others, just sign in.";
						if (binding && binding.vaultFolderName !== name) {
							body =
								`This device is linked to "${ROOT_FOLDER_NAME}/${binding.vaultFolderName}" now. Creating "${ROOT_FOLDER_NAME}/${name}" links it there instead: ` +
								"what this device remembers about earlier syncs is reset and this vault's files are uploaded to the new folder. Nothing is deleted. Other devices keep syncing with the old folder.";
						} else if (binding) {
							body = `"${ROOT_FOLDER_NAME}/${name}" was deleted or moved to the trash on Google Drive. A new folder is created and this vault's files are uploaded to it. Nothing is deleted here.`;
						}
						const ok = await confirm(host.app, { title: `Create "${ROOT_FOLDER_NAME}/${name}" on Google Drive?`, body, confirmText: "Create and upload" });
						if (!ok) return;
						await guard(b, say, async () => {
							say("Creating…", "progress");
							const result = await host.createRemoteVault();
							say(result.ok ? "" : result.message, "error");
						});
					}),
			)
			.addButton((b) =>
				b.setButtonText("Show existing folders").onClick(() =>
					guard(b, say, async () => {
						say("Looking on Google Drive…", "progress");
						const result = await host.listRemoteVaults();
						if (!result.ok) return say(result.message, "error");
						this.remoteFolders = result.names;
						say(result.names.length ? "" : `There is no vault folder in "${ROOT_FOLDER_NAME}" on Google Drive yet.`);
						this.rerender("remote");
					}),
				),
			);
		if (!this.remoteFolders?.length) return;
		const list = create.descEl.createEl("ul", { cls: "synx-list" });
		for (const folderName of this.remoteFolders) {
			const li = list.createEl("li");
			li.createSpan({ cls: "synx-path", text: `${ROOT_FOLDER_NAME}/${folderName}` });
			const use = li.createEl("button", { text: "Use this folder", attr: { "aria-label": `Sync with ${ROOT_FOLDER_NAME}/${folderName}` } });
			use.addEventListener("click", () => {
				this.folderDraft = folderName;
				this.applyFolderName(folderName).catch((error: unknown) => this.note("folder", errorMessage(error), "error"));
			});
		}
	}

	private async applyFolderName(name: string): Promise<void> {
		const { host } = this;
		const say: Say = (text, kind) => this.note("folder", text, kind);
		const problem = remoteNameProblem(name);
		if (problem) return say(problem, "error");
		const linked = host.binding();
		const next = effectiveRemoteName(name, host.vaultName, linked?.vaultFolderName ?? null);
		if (name === host.settings.remoteVaultName) {
			this.folderDraft = null;
			return say(`Unchanged: this vault syncs with "${ROOT_FOLDER_NAME}/${next}".`);
		}
		if (linked && linked.vaultFolderName !== next) {
			const ok = await confirm(host.app, {
				title: `Sync with "${next}" instead?`,
				body:
					`This device stops syncing with "${ROOT_FOLDER_NAME}/${linked.vaultFolderName}" and syncs with "${ROOT_FOLDER_NAME}/${next}" instead.\n\n` +
					"What this device remembers about earlier syncs is reset. If that folder already has files, they are merged with this vault: " +
					"files that differ are kept twice, nothing is deleted. Other devices keep syncing with the old folder until you change the name there too.",
				confirmText: "Switch folder",
			});
			if (!ok) return;
		}
		say("Saving…", "progress");
		await host.updateSettings({ remoteVaultName: name });
		this.folderDraft = null;
		this.remoteFolders = null;
		say(`Saved. Sync uses "${ROOT_FOLDER_NAME}/${next}".`);
		this.rerender("remote");
	}

	private focusFolder(scroll: boolean): void {
		const input = this.folderInput;
		if (!input?.isConnected) return;
		if (scroll) input.scrollIntoView({ block: "center" });
		input.focus();
		if (scroll) input.select();
	}

	// ------------------------------------------------------------------ sync

	private renderSync(el: HTMLElement): void {
		const { host } = this;
		const s = host.settings;
		new Setting(el).setName("Sync").setHeading();

		this.toggle(
			new Setting(el).setName("Sync automatically").setDesc("Sync after you edit and check Google Drive for changes regularly. When off, use Sync now."),
			"autoSync",
		);
		this.numberField(
			new Setting(el)
				.setName("Check Google Drive every (seconds)")
				.setDesc(`${POLL_INTERVAL.min}–${POLL_INTERVAL.max}. Obsidian also checks when you come back to it.`),
			"pollIntervalSec",
		);
		this.toggle(new Setting(el).setName("Sync attachments").setDesc("Images, PDFs and every other file that is not a note."), "syncAttachments");
		this.numberField(
			new Setting(el).setName("Largest file to sync (MB)").setDesc("Larger files are skipped on both sides and listed in the sync panel."),
			"maxFileSizeMB",
		);

		const exclusions = new Setting(el).setName("Do not sync").setClass("synx-exclusions");
		this.exclusionsMarker = exclusions.nameEl.createSpan({ cls: "synx-unsaved", text: ` · ${UNSAVED}` });
		exclusions.descEl.appendText("One rule per line. Excluded files are left alone on both sides. Rules apply when you leave the field.");
		const help = exclusions.descEl.createEl("ul", { cls: "synx-help" });
		for (const line of [
			"Templates – any file or folder named Templates",
			"Daily/Archive – that folder, from the vault root",
			"*.mp4 – by pattern (* within a name, ** across folders)",
			"contains:draft – any path containing the text",
		]) {
			help.createEl("li", { text: line });
		}
		const say = this.feedback(exclusions, "exclusions");
		exclusions
			.addTextArea((t) => {
				t.inputEl.rows = 6;
				t.setValue(this.exclusionsDraft?.text ?? s.excludedPaths.join("\n")).onChange((value) => {
					this.exclusionsDraft = { text: value, base: this.exclusionsDraft?.base ?? this.savedRules() };
					this.paintExclusionsMarker();
				});
				t.inputEl.addEventListener("blur", () => void this.applyExclusions(false));
			})
			.addButton((b) => b.setButtonText("Apply").onClick(() => guard(b, say, () => this.applyExclusions(true))));
		this.paintExclusionsMarker();
		// Rendered again because the rules changed elsewhere while a draft was open: say so,
		// and offer to go back to the rules in use.
		if (this.exclusionsStale()) {
			say(this.staleRulesText(), "error");
			exclusions.addButton((b) =>
				b.setButtonText("Discard my changes").onClick(() => {
					this.exclusionsDraft = null;
					this.note("exclusions", "");
					this.rerender("sync");
				}),
			);
		}

		this.toggle(
			new Setting(el)
				.setName("Review large deletions")
				.setDesc("When a sync would delete many files at once, hold the deletions until you confirm them in the sync panel."),
			"confirmMassDeletion",
		);
	}

	private savedRules(): string {
		return this.host.settings.excludedPaths.join("\n");
	}

	private exclusionsDirty(): boolean {
		const draft = this.exclusionsDraft;
		return draft !== null && parseExclusionText(draft.text).join("\n") !== this.savedRules();
	}

	/** The saved rules changed (settings file reloaded or reset, another device) since the draft was started. */
	private exclusionsStale(): boolean {
		return this.exclusionsDirty() && this.exclusionsDraft?.base !== this.savedRules();
	}

	private staleRulesText(): string {
		const rules = this.host.settings.excludedPaths;
		return (
			`The rules in use changed while you were editing (now: ${rules.length ? listSome(rules) : "no rules"}). ` +
			"Your text is not applied on its own, because it would replace them. Check it, then press Apply."
		);
	}

	private paintExclusionsMarker(): void {
		this.exclusionsMarker?.toggle(this.exclusionsDirty());
	}

	/**
	 * Applies typed rules; a draft that cannot be saved stays, marked unsaved,
	 * with the reason. Leaving the field or closing settings (`explicit`
	 * false) does not apply a draft typed over rules that changed elsewhere
	 * meanwhile; the Apply button does.
	 */
	private async applyExclusions(explicit: boolean): Promise<void> {
		const draft = this.exclusionsDraft;
		if (draft === null) return;
		if (!this.exclusionsDirty()) {
			this.exclusionsDraft = null;
			this.paintExclusionsMarker();
			return;
		}
		if (!explicit && this.exclusionsStale()) {
			this.note("exclusions", this.staleRulesText(), "error");
			return;
		}
		const rules = parseExclusionText(draft.text);
		this.note("exclusions", "Saving…", "progress");
		this.expectSaved({ excludedPaths: rules });
		try {
			await this.host.updateSettings({ excludedPaths: rules });
			if (this.exclusionsDraft === draft) this.exclusionsDraft = null;
			this.note("exclusions", `Saved ${rules.length} ${rules.length === 1 ? "rule" : "rules"}.`);
		} catch (error) {
			this.settledSaved();
			this.note("exclusions", `Not saved: ${errorMessage(error)}. Sync still uses the previous rules.`, "error");
		}
		this.paintExclusionsMarker();
	}

	// ------------------------------------------------------------------ advanced

	private renderAdvanced(el: HTMLElement): void {
		const { host } = this;
		new Setting(el).setName("Advanced").setHeading();

		this.toggle(
			new Setting(el).setName("Debug logging").setDesc("Write detailed sync steps to the developer console. The log in memory is always kept."),
			"debugLogging",
		);

		const log = new Setting(el)
			.setName("Debug log")
			.setDesc(
				"For bug reports. File and folder names are replaced by short codes, so the log can be shared in a public issue. The copy with file names is for looking into a problem yourself.",
			);
		const copy = (b: ButtonComponent, label: string, withNames: boolean): void => {
			b.setButtonText(label).onClick(async () => {
				const ok = await host.copyDebugLog(withNames);
				b.setButtonText(ok ? "Copied ✓" : "Clipboard unavailable");
				window.setTimeout(() => b.setButtonText(label), 2000);
			});
		};
		log.addButton((b) => copy(b, "Copy debug log", false)).addButton((b) => copy(b, "Copy with file names", true));

		const reset = new Setting(el)
			.setName("Reset sync state")
			.setDesc("Forget what was synced. The next sync compares both sides from scratch: equal files are kept, different ones are kept twice. Nothing is deleted.");
		const sayReset = this.feedback(reset, "reset");
		reset.addButton((b) =>
			destructive(b.setButtonText("Reset")).onClick(async () => {
				const ok = await confirm(host.app, {
					title: "Reset sync state?",
					body: "The next sync compares this device with Google Drive from scratch. It can create conflict copies, but it never deletes files.",
					confirmText: "Reset",
					danger: true,
				});
				if (!ok) return;
				await guard(b, sayReset, async () => {
					sayReset("Resetting…", "progress");
					await host.resetSyncState();
					// Not "a sync has started": none does while paused, signed out or not syncing.
					sayReset("Done. The next sync compares both sides from scratch.");
				});
			}),
		);
	}

	// ------------------------------------------------------------------ moving from Google Drive Sync 0.9

	private renderLegacy(el: HTMLElement): void {
		const { host } = this;
		const info = host.legacyImportInfo();
		new Setting(el).setName("Moving from Google Drive Sync").setHeading();

		// The one-step move first; the separate steps below stay for doing it by hand.
		const offerMove = host.moveActive() || host.moveWanted();
		if (offerMove) {
			new Setting(el)
				.setName("Move to Synx in one step")
				.setDesc(
					host.moveActive()
						? "The move is under way or stopped on a problem. Open it to see where it stands."
						: "Turns off Google Drive Sync, signs in, brings over its files and starts syncing. You only enter a sign-in code. The steps below do the same by hand.",
				)
				.addButton((b) =>
					b
						.setButtonText(host.moveActive() ? "Show the move" : "Move to Synx")
						.setCta()
						.onClick(() => host.openMove()),
				);
		}

		const importer = new Setting(el)
			.setName("Bring over files from the old plugin")
			.setDesc(
				"Synx signs in to Google separately and cannot see the files the old plugin uploaded. This copies them into this vault: " +
					"missing files are added and different versions are saved next to yours. Nothing is overwritten or deleted. " +
					"Synx then uploads them to its own folder.",
			);
		const desc = importer.descEl;
		if (info.summary) desc.createDiv({ cls: "synx-muted", text: info.summary });
		let blocked: string | null = null;
		if (info.pluginEnabled) {
			blocked = "Disable Google Drive Sync first (Settings → Community plugins). While it is on, it moves the copies the import makes to the trash.";
		} else if (!info.server.ok) {
			blocked = info.server.message;
		}
		if (blocked) desc.createDiv({ cls: "synx-feedback synx-feedback-error", text: blocked });
		else if (info.server.ok) desc.createDiv({ cls: info.server.encrypted ? "synx-muted" : "synx-feedback synx-feedback-error", text: serverText(info.server) });
		if (info.state === "pending") {
			desc.createDiv({
				cls: "synx-muted",
				text:
					"When the import is complete, or you choose Not needed, Synx deletes the old sign-in. It also removes it from the old plugin's own settings file, once that plugin is disabled, " +
					"so it does not stay in the vault as plain text. The old plugin then needs a new sign-in if you turn it on again.",
			});
		}
		const say = this.feedback(importer, "import");

		// No old sign-in here, or Google Drive refused the stored one last time (kept: it may work again).
		if (!info.hasToken || info.tokenRefused) {
			desc.createDiv({
				cls: "synx-muted",
				text: info.hasToken
					? "Google Drive did not accept the old sign-in last time. To use another one, get a token from the old plugin's sign-in page, signed in with the Google account the old plugin used, and paste it here. " +
						"Leave the field empty to try the stored one again."
					: "This device does not have the old plugin's sign-in. Get a token from the old plugin's sign-in page, signed in with the Google account the old plugin used, and paste it here. " +
						"This import is the only time Synx asks you to copy a token by hand: it is used for the import only and deleted once the import is complete.",
			});
			const page = info.signInUrl;
			if (page) {
				desc.createDiv({ cls: "synx-muted", text: `The old sign-in page is on ${new URL(page).host}.` });
				importer.addButton((b) => b.setButtonText("Open old sign-in page").onClick(() => window.open(page)));
			} else {
				desc.createDiv({
					cls: "synx-feedback synx-feedback-error",
					text: "The old plugin was set up with a sign-in page address that is not a web address. Open your own token server's sign-in page instead.",
				});
			}
			importer.addText((t) => {
				t.inputEl.type = "password";
				t.inputEl.autocomplete = "off";
				t.setPlaceholder(info.hasToken ? "Another old sign-in token (optional)" : "Old sign-in token")
					.setValue(this.legacyTokenDraft)
					.onChange((value) => {
						this.legacyTokenDraft = value.trim();
					});
			});
		}
		importer.addButton((b) => {
			b.setButtonText(info.state === "done" ? "Import again" : "Import files");
			if (info.state === "pending" && !blocked && !offerMove) b.setCta();
			b.setDisabled(blocked !== null || this.importRunning);
			b.onClick(() => void this.runImport(info, say));
		});
		if (info.state === "pending") {
			importer.addButton((b) =>
				b.setButtonText("Not needed").onClick(() =>
					guard(b, say, async () => {
						await host.dismissLegacyImport();
					}),
				),
			);
		}
		if (info.details.length) {
			const details = desc.createEl("details", { cls: "synx-import-details" });
			details.open = this.importDetailsOpen;
			details.addEventListener("toggle", () => {
				this.importDetailsOpen = details.open;
			});
			details.createEl("summary", { text: `Details of the last import (${info.details.length})` });
			const list = details.createEl("ul", { cls: "synx-list" });
			for (const line of info.details) list.createEl("li", { cls: "synx-path", text: line });
		}

		const files = new Setting(el)
			.setName("Remove old plugin files")
			.setDesc("The sync journal and log notes that the old Google Drive Sync plugin kept in the vault. They are no longer used or synced.");
		const sayFiles = this.feedback(files, "legacy-files");
		if (info.pluginEnabled) files.descEl.createDiv({ cls: "synx-muted", text: "Disable Google Drive Sync first: it still uses these files." });
		files.addButton((b) => {
			b.setButtonText("Clean up")
				.setDisabled(info.pluginEnabled)
				.onClick(() =>
					guard(b, sayFiles, async () => {
						sayFiles("Working…", "progress");
						const removed = await host.cleanLegacyFiles();
						sayFiles(removed ? `Moved ${removed} items to the trash.` : "Nothing to clean up.");
					}),
				);
		});

		const stamps = new Setting(el)
			.setName("Remove lastSync properties")
			.setDesc("The old Google Drive Sync plugin added a lastSync property to every note. It is no longer needed. Notes open in an editor are skipped.");
		const sayStamps = this.feedback(stamps, "legacy-stamps");
		if (info.pluginEnabled) stamps.descEl.createDiv({ cls: "synx-muted", text: "Disable Google Drive Sync first: it adds the property again to every note it syncs." });
		stamps.addButton((b) => {
			b.setButtonText("Remove")
				.setDisabled(info.pluginEnabled)
				.onClick(async () => {
					const ok = await confirm(host.app, {
						title: "Remove lastSync from all notes?",
						body: "Only the lastSync line in each note's properties is removed. The changed notes then sync to your other devices.",
						confirmText: "Remove",
					});
					if (!ok) return;
					await guard(b, sayStamps, async () => {
						sayStamps("Working…", "progress");
						const { changed, skipped, failed } = await host.removeLegacyLastSync();
						const parts = [`Updated ${changed} notes.`];
						if (skipped.length) parts.push(`Skipped ${skipped.length} open notes; close them and run this again.`);
						if (failed.length) parts.push(`Could not update ${failed.length}: ${listSome(failed.map((f) => f.path))}.`);
						sayStamps(parts.join(" "), failed.length ? "error" : "ok");
					});
				});
		});
	}

	private async runImport(info: LegacyImportInfo, say: Say): Promise<void> {
		const { host } = this;
		if (!info.hasToken && !this.legacyTokenDraft) return say("Paste the old sign-in token first.", "error");
		if (info.synced) {
			const ok = await confirm(host.app, {
				title: "Import into a vault Synx already syncs?",
				body:
					"Files you deleted or renamed since you moved to Synx are still in the old plugin's folder on Google Drive. The import brings them back (renamed ones under their old name), and Synx then syncs them to your other devices.\n\n" +
					"The details after the import list every file that was added.",
				confirmText: "Import",
			});
			if (!ok) return;
		}
		this.importRunning = true;
		this.rerender("legacy");
		say("Looking for the old folder on Google Drive…", "progress");
		try {
			const outcome = await host.importLegacyFiles(this.legacyTokenDraft || null, (done, total) => say(`Importing… ${done} of ${total} files`, "progress"));
			if (outcome.ok) {
				// The summary says how it went; the list is what to look at when files were left behind.
				say("");
				this.importDetailsOpen = !outcome.complete;
			} else {
				say(outcome.message, "error");
			}
		} catch (error) {
			say(errorMessage(error), "error");
		} finally {
			// The token was taken over (or rejected): never left in the field.
			this.legacyTokenDraft = "";
			this.importRunning = false;
			this.rerender("legacy");
		}
	}
}
