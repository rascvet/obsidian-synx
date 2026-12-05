import { errorMessage } from "../net/errors";
import type { LastSyncRemoval } from "../obsidian/legacyCleanup";
import { ROOT_FOLDER_NAME, type RemoteInspection } from "../sync/SyncEngine";
import { sleep as wait } from "../util/async";
import type { Logger } from "../util/logger";
import type { ImportCounts, LegacyImportInfo, LegacyImportOutcome } from "./LegacyMigration";
import type { SignInState } from "./SignInFlow";

/**
 * The steps of the move from Google Drive Sync, in order. Each one can run
 * again safely (a retry starts at the step that failed): it finds its work
 * already done and finishes at once.
 */
export type MoveStep = "disable" | "sign-in" | "folder" | "import" | "clean" | "upload";
export const MOVE_STEPS: readonly MoveStep[] = ["disable", "sign-in", "folder", "import", "clean", "upload"];

export type StepState = "waiting" | "active" | "done" | "skipped" | "warning" | "failed";

/** What the running step shows, and the questions only the user can answer. */
export type MoveActivity =
	| { kind: "working"; text: string }
	/** `total` 0: the amount is not known yet. */
	| { kind: "progress"; text: string; done: number; total: number }
	| { kind: "code"; userCode: string; verificationUrl: string; expiresAt: number }
	/** Obsidian did not let Synx turn the old plugin off: the user does it; the move goes on by itself. */
	| { kind: "disable-by-hand" }
	/** Another device moved this vault already: link this device to its folder? */
	| { kind: "join"; name: string; files: number; createdTime: string }
	/** This vault syncs with Synx already: files deleted since then would come back with the import. */
	| { kind: "confirm-import" }
	/** The import needs the old plugin's sign-in, pasted by hand. `message`: why the last try failed. */
	| { kind: "token"; signInUrl: string | null; server: string | null; message: string | null; canReuse: boolean };

export interface SummaryLine {
	tone: "ok" | "info" | "warning";
	text: string;
}

export interface MoveState {
	stage: "ready" | "running" | "failed" | "done";
	steps: Readonly<Record<MoveStep, StepState>>;
	/** The step running, or the one that failed; null before the start and when done. */
	current: MoveStep | null;
	activity: MoveActivity | null;
	/** Why the move stopped (stage "failed"). */
	error: string | null;
	/** Also remove the old plugin's `lastSync` lines and its log files. */
	clean: boolean;
	/** What each step did, for the last screen. */
	summary: readonly SummaryLine[];
	/** The folder on Google Drive, once known (`Synx/<name>`). */
	folder: string | null;
}

/** An answer to the token question: a pasted token ("" reuses the stored one), or skip the import. */
export type TokenAnswer = { token: string } | { skip: true };

export interface MoveDeps {
	logger: Logger;
	isUnloaded(): boolean;
	isLegacyPluginEnabled(): Promise<boolean>;
	/** Turns the old plugin off and saves that; false when Obsidian offers no way to. */
	disableLegacyPlugin(): Promise<boolean>;
	isLoggedIn(): boolean;
	signInState(): SignInState;
	/** Never throws: a failure shows in `signInState()`. */
	startSignIn(): Promise<void>;
	/** Where this vault stands on Google Drive; links nothing. */
	inspectRemote(): Promise<RemoteInspection>;
	/**
	 * Links this vault to its folder (`create`: making one when there is none):
	 * `linked` when that worked, otherwise what stands in the way.
	 */
	linkRemote(create: boolean): Promise<RemoteInspection>;
	approveJoin(folderId: string): Promise<void>;
	/** This device has synced with Synx before. */
	hasSynced(): boolean;
	legacyInfo(): LegacyImportInfo;
	importLegacy(token: string | null, onProgress: (done: number, total: number) => void): Promise<LegacyImportOutcome>;
	/** The import is not needed (another device moved the files). */
	dismissLegacyImport(): Promise<void>;
	removeLastSync(): Promise<LastSyncRemoval>;
	/** Moves the old plugin's journal and log files to the trash; how many. */
	cleanLegacyFiles(): Promise<number>;
	/** Runs one sync and resolves when it has finished. */
	syncOnce(onProgress: (done: number, total: number) => void): Promise<{ ok: true } | { ok: false; message: string }>;
	/** The state changed (the plugin tells its views). */
	onChange(): void;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/** Waits between looks at things the move cannot be told about (the old plugin, the sign-in). */
const POLL_MS = 1_000;
/** A folder link that keeps changing under the move (other devices racing it) gives up after this many tries. */
const MAX_LINK_TRIES = 5;
/** Longest wait for Google Drive to confirm a listing, before looking again anyway. */
const MAX_CHECK_WAIT_MS = 60_000;

/** The move stops here; the message says why and what to do. */
class MoveStopped extends Error {}
/** Synx was unloaded: the move ends without a word. */
class MoveAbandoned extends Error {}

const initialSteps = (): Record<MoveStep, StepState> => ({
	disable: "waiting",
	"sign-in": "waiting",
	folder: "waiting",
	import: "waiting",
	clean: "waiting",
	upload: "waiting",
});

/**
 * Moving a vault from Google Drive Sync 0.9 to Synx in one go: turns the old
 * plugin off, signs in, finds (or asks about) the vault's folder on Google
 * Drive, brings over the old plugin's files, optionally removes its traces,
 * then links the folder and runs the first sync.
 *
 * The user answers only what nobody else can: the sign-in code, joining a
 * folder another device created, and (rarely) a token. The move lives as long
 * as the plugin, so closing its window does not stop it; opening the window
 * again shows where it is.
 */
export class MoveFlow {
	private current: MoveState = {
		stage: "ready",
		steps: initialSteps(),
		current: null,
		activity: null,
		error: null,
		clean: true,
		summary: [],
		folder: null,
	};
	private readonly listeners = new Set<() => void>();
	private situation: RemoteInspection | null = null;
	private joined = false;
	private running = false;
	private answer: ((value: unknown) => void) | null = null;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly now: () => number;

	constructor(private readonly deps: MoveDeps) {
		this.sleep = deps.sleep ?? wait;
		this.now = deps.now ?? Date.now;
	}

	state(): MoveState {
		return this.current;
	}

	/** Started and not finished: the plugin offers to open it instead of starting another one. */
	isActive(): boolean {
		return this.current.stage === "running" || this.current.stage === "failed";
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Starts the move (only from the first screen). */
	start(clean: boolean): void {
		if (this.current.stage !== "ready") return;
		this.patch({ clean });
		void this.run();
	}

	/** Runs again from the step that failed. */
	retry(): void {
		if (this.current.stage !== "failed") return;
		void this.run();
	}

	/** Answers the question on screen; ignored when it is not the one being asked. */
	answerJoin(join: boolean): void {
		if (this.current.activity?.kind === "join") this.reply(join);
	}

	answerImport(importFiles: boolean): void {
		if (this.current.activity?.kind === "confirm-import") this.reply(importFiles);
	}

	answerToken(answer: TokenAnswer): void {
		if (this.current.activity?.kind === "token") this.reply(answer);
	}

	// ------------------------------------------------------------------ running

	private async run(): Promise<void> {
		if (this.running) return;
		this.running = true;
		this.patch({ stage: "running", error: null });
		let step: MoveStep | null = null;
		try {
			for (step of MOVE_STEPS) {
				const state = this.current.steps[step];
				if (state === "done" || state === "skipped" || state === "warning") continue;
				this.setStep(step, "active");
				this.patch({ current: step, activity: null });
				const result = await this.runStep(step);
				this.alive();
				this.setStep(step, result);
			}
			this.patch({ stage: "done", current: null, activity: null });
			this.deps.logger.info("Moved this vault from Google Drive Sync to Synx");
		} catch (thrown) {
			if (thrown instanceof MoveAbandoned || this.deps.isUnloaded()) return;
			const message = errorMessage(thrown);
			this.deps.logger.warn(`Moving from Google Drive Sync stopped${step ? ` at "${step}"` : ""}: ${message}`);
			if (step) this.setStep(step, "failed");
			this.patch({ stage: "failed", activity: null, error: message });
		} finally {
			this.running = false;
			this.answer = null;
		}
	}

	private runStep(step: MoveStep): Promise<StepState> {
		switch (step) {
			case "disable":
				return this.disableOldPlugin();
			case "sign-in":
				return this.signIn();
			case "folder":
				return this.findFolder();
			case "import":
				return this.importFiles();
			case "clean":
				return this.clean();
			case "upload":
				return this.upload();
		}
	}

	private async disableOldPlugin(): Promise<StepState> {
		const { deps } = this;
		if (!(await deps.isLegacyPluginEnabled())) return "done";
		this.show({ kind: "working", text: "Turning off Google Drive Sync…" });
		let turnedOff = false;
		try {
			turnedOff = await deps.disableLegacyPlugin();
		} catch (thrown) {
			deps.logger.warn(`Could not turn off Google Drive Sync: ${errorMessage(thrown)}`);
		}
		if (!turnedOff || (await deps.isLegacyPluginEnabled())) {
			this.show({ kind: "disable-by-hand" });
			while (await deps.isLegacyPluginEnabled()) await this.pause(POLL_MS);
		}
		this.note("ok", "Google Drive Sync is turned off.");
		return "done";
	}

	private async signIn(): Promise<StepState> {
		const { deps } = this;
		if (deps.isLoggedIn()) return "done";
		this.show({ kind: "working", text: "Asking Google for a sign-in code…" });
		await deps.startSignIn();
		for (;;) {
			this.alive();
			if (deps.isLoggedIn()) return "done";
			const state = deps.signInState();
			if (state.phase === "code") {
				const shown = this.current.activity;
				if (shown?.kind !== "code" || shown.userCode !== state.userCode) {
					this.show({ kind: "code", userCode: state.userCode, verificationUrl: state.verificationUrl, expiresAt: state.expiresAt });
				}
			} else if (state.phase === "idle") {
				// The token is stored before the sign-in goes idle, so this is a failure or a cancel.
				if (deps.isLoggedIn()) return "done";
				throw new MoveStopped(state.error ?? "Signing in was cancelled. Try again to get a new code.");
			}
			await this.pause(POLL_MS / 2);
		}
	}

	private async findFolder(): Promise<StepState> {
		const { deps } = this;
		this.joined = false;
		for (;;) {
			this.show({ kind: "working", text: "Looking for this vault on Google Drive…" });
			const found = await deps.inspectRemote();
			this.alive();
			this.patch({ folder: `${ROOT_FOLDER_NAME}/${found.name}` });
			if (found.kind === "checking") {
				this.show({ kind: "working", text: "Google Drive is still listing the folder. Checking again in a moment…" });
				await this.pause(this.waitUntil(found.dueAt));
				continue;
			}
			this.situation = found;
			if (found.kind === "exists" && found.files > 0) {
				await this.askJoin(found);
				this.note("info", `This device joins ${ROOT_FOLDER_NAME}/${found.name}, which another device created.`);
			}
			return "done";
		}
	}

	private async askJoin(found: Extract<RemoteInspection, { kind: "exists" }>): Promise<void> {
		const join = await this.ask<boolean>({ kind: "join", name: found.name, files: found.files, createdTime: found.createdTime });
		if (!join) {
			throw new MoveStopped(
				`This vault was not linked to ${ROOT_FOLDER_NAME}/${found.name}. To sync it with another folder, change Folder name in Synx's settings, then try again.`,
			);
		}
		await this.deps.approveJoin(found.folderId);
		this.joined = true;
	}

	private async importFiles(): Promise<StepState> {
		const { deps } = this;
		const info = deps.legacyInfo();
		if (this.joined) {
			// The first device to move brought the old files over; importing them again here
			// would bring back whatever was deleted or renamed there since.
			if (info.state === "pending") await deps.dismissLegacyImport();
			this.note("info", "The old plugin's files were brought over on the device that moved first, so they are not imported again here.");
			return "skipped";
		}
		if (info.state === "done" || info.state === "dismissed") {
			this.note("info", "The old plugin's files were brought over before.");
			return "skipped";
		}
		if (deps.hasSynced() && !(await this.ask<boolean>({ kind: "confirm-import" }))) {
			this.note("info", "The old plugin's files were not imported. You can import them later in Synx's settings.");
			return "skipped";
		}
		let pasted: string | null = null;
		let failure: string | null = null;
		for (;;) {
			const now = deps.legacyInfo();
			if (pasted === null && (!now.hasToken || failure !== null)) {
				const answer = await this.ask<TokenAnswer>({
					kind: "token",
					signInUrl: now.signInUrl,
					server: now.server.ok ? now.server.host : null,
					message: failure,
					canReuse: now.hasToken,
				});
				if ("skip" in answer) {
					this.note("warning", "The old plugin's files were not imported. You can import them later in Synx's settings.");
					return "warning";
				}
				pasted = answer.token.trim();
			}
			this.show({ kind: "progress", text: "Looking for the old plugin's folder on Google Drive…", done: 0, total: 0 });
			const outcome = await deps.importLegacy(pasted || null, (done, total) =>
				this.show({ kind: "progress", text: `Copying the old plugin's files: ${done} of ${total}`, done, total }),
			);
			this.alive();
			pasted = null;
			if (outcome.ok) {
				this.note(outcome.complete ? "ok" : "warning", importLine(outcome.counts, outcome.complete));
				return outcome.complete ? "done" : "warning";
			}
			const after = deps.legacyInfo();
			// A sign-in problem: ask for a token (again) instead of stopping.
			if (!after.hasToken || after.tokenRefused) {
				failure = outcome.message;
				continue;
			}
			throw new MoveStopped(outcome.message);
		}
	}

	private async clean(): Promise<StepState> {
		const { deps } = this;
		if (!this.current.clean) return "skipped";
		let warned: boolean;
		this.show({ kind: "working", text: "Removing lastSync from notes…" });
		try {
			const { changed, skipped, failed } = await deps.removeLastSync();
			const parts = [changed ? `Removed lastSync from ${plural(changed, "note")}.` : "No note had a lastSync line."];
			if (skipped.length) parts.push(`${plural(skipped.length, "note")} open in an editor kept it; close them and remove it in settings.`);
			if (failed.length) parts.push(`${plural(failed.length, "note")} could not be changed.`);
			warned = skipped.length > 0 || failed.length > 0;
			this.note(warned ? "warning" : "ok", parts.join(" "));
		} catch (thrown) {
			warned = true;
			this.note("warning", `lastSync was not removed: ${errorMessage(thrown)}`);
		}
		this.alive();
		this.show({ kind: "working", text: "Moving the old plugin's journal and logs to the trash…" });
		try {
			const moved = await deps.cleanLegacyFiles();
			if (moved) this.note("ok", `Moved ${plural(moved, "file")} of the old plugin to the trash.`);
		} catch (thrown) {
			warned = true;
			this.note("warning", `The old plugin's files were not removed: ${errorMessage(thrown)}`);
		}
		return warned ? "warning" : "done";
	}

	private async upload(): Promise<StepState> {
		const { deps } = this;
		let create = this.situation?.kind === "missing";
		for (let tries = 0; ; tries++) {
			if (tries >= MAX_LINK_TRIES) throw new MoveStopped("The folder on Google Drive kept changing while Synx linked it. Try again in a minute.");
			this.show({ kind: "working", text: create ? "Creating the folder on Google Drive…" : "Linking this vault to its folder…" });
			const link = await deps.linkRemote(create);
			this.alive();
			this.patch({ folder: `${ROOT_FOLDER_NAME}/${link.name}` });
			if (link.kind === "linked") break;
			if (link.kind === "missing") create = true;
			else if (link.kind === "checking") await this.pause(this.waitUntil(link.dueAt));
			else {
				// Another device created the folder meanwhile, or Google Drive cannot tell yet whether it holds files.
				await this.askJoin(link);
				create = false;
			}
		}
		this.show({ kind: "progress", text: "Syncing with Synx…", done: 0, total: 0 });
		const result = await deps.syncOnce((done, total) => this.show({ kind: "progress", text: `Syncing with Synx: ${done} of ${total}`, done, total }));
		this.alive();
		const folder = this.current.folder ?? ROOT_FOLDER_NAME;
		if (result.ok) {
			this.note("ok", `This vault syncs with ${folder} on Google Drive.`);
			return "done";
		}
		this.note("warning", `The first sync did not finish: ${sentence(result.message)} Synx keeps trying; the Sync panel shows how it goes.`);
		return "warning";
	}

	// ------------------------------------------------------------------ helpers

	/** Shows `activity` and waits for the user's answer to it. */
	private ask<T>(activity: MoveActivity): Promise<T> {
		this.show(activity);
		return new Promise<T>((resolve) => {
			this.answer = resolve as (value: unknown) => void;
		});
	}

	private reply(value: unknown): void {
		const answer = this.answer;
		this.answer = null;
		if (!answer) return;
		this.show({ kind: "working", text: "One moment…" });
		answer(value);
	}

	private waitUntil(dueAt: number): number {
		return Math.min(MAX_CHECK_WAIT_MS, Math.max(POLL_MS, dueAt - this.now() + 500));
	}

	private async pause(ms: number): Promise<void> {
		this.alive();
		await this.sleep(ms);
		this.alive();
	}

	/** Ends the move quietly once Synx was unloaded. */
	private alive(): void {
		if (this.deps.isUnloaded()) throw new MoveAbandoned();
	}

	private show(activity: MoveActivity): void {
		this.patch({ activity });
	}

	private note(tone: SummaryLine["tone"], text: string): void {
		this.patch({ summary: [...this.current.summary, { tone, text }] });
	}

	private setStep(step: MoveStep, state: StepState): void {
		this.patch({ steps: { ...this.current.steps, [step]: state } });
	}

	private patch(patch: Partial<MoveState>): void {
		this.current = { ...this.current, ...patch };
		for (const listener of this.listeners) listener();
		this.deps.onChange();
	}
}

/** `text` ending like a sentence, so another one can follow it. */
function sentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** One line about an import, for the last screen. */
export function importLine(counts: ImportCounts, complete: boolean): string {
	if (!counts.found) return "The old plugin's folder on Google Drive is empty: there was nothing to bring over.";
	const parts = [`Brought over ${plural(counts.added, "file")} from the old plugin`];
	const extra: string[] = [];
	if (counts.identical) extra.push(`${counts.identical} already here`);
	if (counts.keptBoth) extra.push(`${counts.keptBoth} kept next to yours as conflict copies`);
	if (extra.length) parts.push(` (${extra.join(", ")})`);
	let line = `${parts.join("")}.`;
	if (!complete) line += ` ${plural(counts.left, "file")} could not be brought over yet; Synx's settings list them and say why.`;
	return line;
}
