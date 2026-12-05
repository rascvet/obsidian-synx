import { describe, expect, it } from "vitest";
import type { ImportCounts, LegacyImportInfo, LegacyImportOutcome } from "../src/app/LegacyMigration";
import { MoveFlow, importLine, type MoveActivity, type MoveDeps, type MoveState } from "../src/app/MoveFlow";
import type { SignInState } from "../src/app/SignInFlow";
import type { LastSyncRemoval } from "../src/obsidian/legacyCleanup";
import type { RemoteInspection } from "../src/sync/SyncEngine";
import { Logger } from "../src/util/logger";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Lets the flow run until `done()` holds (or fails the test). */
async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500; i++) {
		if (done()) return;
		await tick();
	}
	throw new Error(`Timed out waiting for: ${what}`);
}

const COUNTS: ImportCounts = { found: 3, added: 2, keptBoth: 0, identical: 1, left: 0 };

/**
 * The plugin around the flow, answering like the real one. Each field is
 * the next answer; `calls` records what the flow did, in order.
 */
class World {
	readonly calls: string[] = [];
	pluginEnabled = true;
	canDisable = true;
	loggedIn = false;
	signIn: SignInState = { phase: "idle", error: null };
	/** What a started sign-in does: shows this code (then the test signs in), or fails. */
	signInOutcome: { code: string } | { error: string } = { code: "ABCD-EFGH" };
	inspections: RemoteInspection[] = [{ kind: "missing", name: "Vault" }];
	links: RemoteInspection[] = [{ kind: "linked", name: "Vault" }];
	synced = false;
	legacy: LegacyImportInfo = info({});
	imports: (LegacyImportOutcome | (() => LegacyImportOutcome))[] = [{ ok: true, complete: true, counts: COUNTS }];
	removal: LastSyncRemoval = { changed: 4, skipped: [], failed: [] };
	cleaned = 2;
	syncResult: { ok: true } | { ok: false; message: string } = { ok: true };
	unloaded = false;

	readonly deps: MoveDeps = {
		logger: new Logger("move", 200),
		isUnloaded: () => this.unloaded,
		isLegacyPluginEnabled: () => Promise.resolve(this.pluginEnabled),
		disableLegacyPlugin: () => {
			this.calls.push("disable");
			if (this.canDisable) this.pluginEnabled = false;
			return Promise.resolve(this.canDisable);
		},
		isLoggedIn: () => this.loggedIn,
		signInState: () => this.signIn,
		startSignIn: () => {
			this.calls.push("sign-in");
			const outcome = this.signInOutcome;
			this.signIn =
				"code" in outcome
					? { phase: "code", userCode: outcome.code, verificationUrl: "https://www.google.com/device", expiresAt: 1e13 }
					: { phase: "idle", error: outcome.error };
			return Promise.resolve();
		},
		inspectRemote: () => {
			this.calls.push("inspect");
			return Promise.resolve(this.inspections.length > 1 ? (this.inspections.shift() as RemoteInspection) : this.inspections[0]!);
		},
		linkRemote: (create) => {
			this.calls.push(`link:${create ? "create" : "existing"}`);
			return Promise.resolve(this.links.length > 1 ? (this.links.shift() as RemoteInspection) : this.links[0]!);
		},
		approveJoin: (folderId) => {
			this.calls.push(`approve:${folderId}`);
			return Promise.resolve();
		},
		hasSynced: () => this.synced,
		legacyInfo: () => this.legacy,
		importLegacy: (token, onProgress) => {
			this.calls.push(`import:${token ?? "stored"}`);
			onProgress(1, 3);
			const next = this.imports.length > 1 ? this.imports.shift() : this.imports[0];
			const outcome = typeof next === "function" ? next() : next!;
			if (outcome.ok && outcome.complete) this.legacy = { ...this.legacy, state: "done", hasToken: false };
			return Promise.resolve(outcome);
		},
		dismissLegacyImport: () => {
			this.calls.push("dismiss");
			this.legacy = { ...this.legacy, state: "dismissed", hasToken: false };
			return Promise.resolve();
		},
		removeLastSync: () => {
			this.calls.push("remove-lastsync");
			return Promise.resolve(this.removal);
		},
		cleanLegacyFiles: () => {
			this.calls.push("clean-files");
			return Promise.resolve(this.cleaned);
		},
		syncOnce: (onProgress) => {
			this.calls.push("sync");
			onProgress(5, 10);
			return Promise.resolve(this.syncResult);
		},
		onChange: () => undefined,
		sleep: () => tick(),
		now: () => 1_000,
	};

	readonly flow = new MoveFlow(this.deps);

	get state(): MoveState {
		return this.flow.state();
	}

	activity(): MoveActivity | null {
		return this.state.activity;
	}

	/** The user confirms the code on Google's page. */
	confirmCode(): void {
		this.loggedIn = true;
		this.signIn = { phase: "idle", error: null };
	}

	/** Starts the move and answers the sign-in code when it shows. */
	async startAndSignIn(clean = true): Promise<void> {
		this.flow.start(clean);
		if (this.loggedIn) return;
		await until(() => this.activity()?.kind === "code" || this.state.stage !== "running", "the sign-in code");
		if (this.activity()?.kind === "code") this.confirmCode();
	}

	async finished(): Promise<void> {
		await until(() => this.state.stage === "done" || this.state.stage === "failed", "the end of the move");
	}
}

function info(patch: Partial<LegacyImportInfo>): LegacyImportInfo {
	return {
		state: "pending",
		summary: "",
		details: [],
		hasToken: true,
		tokenRefused: false,
		pluginEnabled: false,
		server: { ok: true, url: "https://old.example/refresh", host: "old.example", encrypted: true } as LegacyImportInfo["server"],
		signInUrl: "https://old.example/auth",
		synced: false,
		...patch,
	};
}

describe("moving from Google Drive Sync", () => {
	it("first device: turns the old plugin off, signs in, imports, cleans, creates the folder and syncs, in that order", async () => {
		const w = new World();
		await w.startAndSignIn();
		await w.finished();
		expect(w.state.stage).toBe("done");
		expect(w.calls).toEqual(["disable", "sign-in", "inspect", "import:stored", "remove-lastsync", "clean-files", "link:create", "sync"]);
		expect(w.state.steps).toEqual({ disable: "done", "sign-in": "done", folder: "done", import: "done", clean: "done", upload: "done" });
		expect(w.state.folder).toBe("Synx/Vault");
		const text = w.state.summary.map((l) => l.text).join("\n");
		expect(text).toContain("Google Drive Sync is turned off.");
		expect(text).toContain("Brought over 2 files from the old plugin (1 already here).");
		expect(text).toContain("Removed lastSync from 4 notes.");
		expect(text).toContain("Moved 2 files of the old plugin to the trash.");
		expect(text).toContain("This vault syncs with Synx/Vault on Google Drive.");
		expect(w.state.summary.every((l) => l.tone !== "warning")).toBe(true);
	});

	it("shows the sign-in code while it waits, and goes on by itself once the user confirmed it", async () => {
		const w = new World();
		w.flow.start(true);
		await until(() => w.activity()?.kind === "code", "the code");
		expect(w.activity()).toMatchObject({ kind: "code", userCode: "ABCD-EFGH", verificationUrl: "https://www.google.com/device" });
		expect(w.state.steps["sign-in"]).toBe("active");
		await tick();
		await tick();
		expect(w.calls, "nothing else happens before the sign-in").toEqual(["disable", "sign-in"]);
		w.confirmCode();
		await w.finished();
		expect(w.state.stage).toBe("done");
	});

	it("skips what is done already: the old plugin off, signed in, files imported", async () => {
		const w = new World();
		w.pluginEnabled = false;
		w.loggedIn = true;
		w.legacy = info({ state: "done", hasToken: false });
		w.flow.start(false);
		await w.finished();
		expect(w.calls).toEqual(["inspect", "link:create", "sync"]);
		expect(w.state.steps).toEqual({ disable: "done", "sign-in": "done", folder: "done", import: "skipped", clean: "skipped", upload: "done" });
	});

	it("leaves the notes alone when the user turned the clean-up off", async () => {
		const w = new World();
		await w.startAndSignIn(false);
		await w.finished();
		expect(w.calls).not.toContain("remove-lastsync");
		expect(w.calls).not.toContain("clean-files");
		expect(w.state.steps.clean).toBe("skipped");
	});

	it("waits for the user to turn the old plugin off when Obsidian does not let Synx do it", async () => {
		const w = new World();
		w.canDisable = false;
		w.flow.start(true);
		await until(() => w.activity()?.kind === "disable-by-hand", "the request to turn it off by hand");
		await tick();
		expect(w.calls).toEqual(["disable"]);
		w.pluginEnabled = false;
		await until(() => w.activity()?.kind === "code", "the next step");
		expect(w.state.steps.disable).toBe("done");
	});

	it("another device moved already: asks before joining its folder, then never imports the old files again here", async () => {
		const w = new World();
		w.inspections = [{ kind: "exists", name: "Vault", folderId: "folder-1", files: 12, createdTime: "2026-12-01T10:00:00Z" }];
		w.links = [{ kind: "linked", name: "Vault" }];
		await w.startAndSignIn();
		await until(() => w.activity()?.kind === "join", "the join question");
		expect(w.activity()).toEqual({ kind: "join", name: "Vault", files: 12, createdTime: "2026-12-01T10:00:00Z" });
		w.flow.answerJoin(true);
		await w.finished();
		expect(w.calls).toEqual(["disable", "sign-in", "inspect", "approve:folder-1", "dismiss", "remove-lastsync", "clean-files", "link:existing", "sync"]);
		expect(w.calls.some((c) => c.startsWith("import:"))).toBe(false);
		expect(w.state.steps.import).toBe("skipped");
		expect(w.state.summary.map((l) => l.text).join("\n")).toContain("brought over on the device that moved first");
	});

	it("stops when the user does not want to join, and asks again on Try again", async () => {
		const w = new World();
		w.inspections = [{ kind: "exists", name: "Vault", folderId: "folder-1", files: 3, createdTime: "" }];
		await w.startAndSignIn();
		await until(() => w.activity()?.kind === "join", "the join question");
		w.flow.answerJoin(false);
		await w.finished();
		expect(w.state.stage).toBe("failed");
		expect(w.state.steps.folder).toBe("failed");
		expect(w.state.error).toContain("change Folder name");
		expect(w.calls.some((c) => c.startsWith("approve:"))).toBe(false);

		w.flow.retry();
		await until(() => w.activity()?.kind === "join", "the question again");
		expect(w.calls.filter((c) => c === "sign-in"), "finished steps are not repeated").toHaveLength(1);
		w.flow.answerJoin(true);
		await w.finished();
		expect(w.state.stage).toBe("done");
	});

	it("waits while Google Drive cannot tell yet whether the folder holds files", async () => {
		const w = new World();
		w.loggedIn = true;
		w.inspections = [
			{ kind: "checking", name: "Vault", dueAt: 5_000 },
			{ kind: "missing", name: "Vault" },
		];
		w.flow.start(true);
		await w.finished();
		expect(w.calls.filter((c) => c === "inspect")).toHaveLength(2);
		expect(w.calls).toContain("link:create");
	});

	it("asks for the old sign-in when this device has none, and uses the pasted token", async () => {
		const w = new World();
		w.loggedIn = true;
		w.legacy = info({ state: "none", hasToken: false });
		w.flow.start(true);
		await until(() => w.activity()?.kind === "token", "the token question");
		expect(w.activity()).toMatchObject({ kind: "token", signInUrl: "https://old.example/auth", server: "old.example", message: null, canReuse: false });
		w.flow.answerToken({ token: "  pasted-token " });
		await w.finished();
		expect(w.calls).toContain("import:pasted-token");
		expect(w.state.steps.import).toBe("done");
	});

	it("asks again with the reason when the old sign-in was refused; an empty answer retries the stored one", async () => {
		const w = new World();
		w.loggedIn = true;
		w.imports = [
			() => {
				w.legacy = { ...w.legacy, tokenRefused: true };
				return { ok: false, message: "Google Drive did not accept the old sign-in." };
			},
			{ ok: true, complete: true, counts: COUNTS },
		];
		w.flow.start(true);
		await until(() => w.activity()?.kind === "token", "the token question");
		expect(w.activity()).toMatchObject({ kind: "token", message: "Google Drive did not accept the old sign-in.", canReuse: true });
		w.flow.answerToken({ token: "" });
		await w.finished();
		expect(w.calls.filter((c) => c.startsWith("import:"))).toEqual(["import:stored", "import:stored"]);
		expect(w.state.stage).toBe("done");
	});

	it("goes on without the import when the user skips the token, and says so", async () => {
		const w = new World();
		w.loggedIn = true;
		w.legacy = info({ hasToken: false });
		w.flow.start(true);
		await until(() => w.activity()?.kind === "token", "the token question");
		w.flow.answerToken({ skip: true });
		await w.finished();
		expect(w.state.stage).toBe("done");
		expect(w.state.steps.import).toBe("warning");
		expect(w.calls.some((c) => c.startsWith("import:"))).toBe(false);
		expect(w.state.summary.some((l) => l.tone === "warning" && l.text.includes("later in Synx's settings"))).toBe(true);
	});

	it("an import that left files behind is a warning, not a failure", async () => {
		const w = new World();
		w.loggedIn = true;
		w.imports = [{ ok: true, complete: false, counts: { ...COUNTS, left: 2 } }];
		w.flow.start(true);
		await w.finished();
		expect(w.state.stage).toBe("done");
		expect(w.state.steps.import).toBe("warning");
		expect(w.state.summary.some((l) => l.text.includes("2 files could not be brought over yet"))).toBe(true);
	});

	it("stops on an import failure and Try again repeats only the import", async () => {
		const w = new World();
		w.imports = [{ ok: false, message: "Could not reach Google Drive or the old sign-in server (old.example). Try again later." }, { ok: true, complete: true, counts: COUNTS }];
		await w.startAndSignIn();
		await w.finished();
		expect(w.state.stage).toBe("failed");
		expect(w.state.current).toBe("import");
		expect(w.state.steps).toMatchObject({ disable: "done", "sign-in": "done", folder: "done", import: "failed", clean: "waiting" });
		expect(w.state.error).toContain("Try again later");

		w.flow.retry();
		await w.finished();
		expect(w.state.stage).toBe("done");
		expect(w.calls.filter((c) => c === "disable" || c === "sign-in" || c === "inspect")).toEqual(["disable", "sign-in", "inspect"]);
		expect(w.calls.filter((c) => c.startsWith("import:"))).toHaveLength(2);
	});

	it("stops with Google's message when signing in fails", async () => {
		const w = new World();
		w.signInOutcome = { error: "Could not reach Google. Check your connection and try again." };
		w.flow.start(true);
		await w.finished();
		expect(w.state.stage).toBe("failed");
		expect(w.state.current).toBe("sign-in");
		expect(w.state.error).toBe("Could not reach Google. Check your connection and try again.");
	});

	it("asks before importing into a vault that already syncs with Synx", async () => {
		const w = new World();
		w.loggedIn = true;
		w.synced = true;
		w.inspections = [{ kind: "linked", name: "Vault" }];
		w.flow.start(true);
		await until(() => w.activity()?.kind === "confirm-import", "the import question");
		w.flow.answerImport(false);
		await w.finished();
		expect(w.calls.some((c) => c.startsWith("import:"))).toBe(false);
		expect(w.state.steps.import).toBe("skipped");
		expect(w.calls).toContain("link:existing");
	});

	it("asks to join when another device created the folder while this one moved", async () => {
		const w = new World();
		w.loggedIn = true;
		w.links = [
			{ kind: "exists", name: "Vault", folderId: "folder-2", files: 5, createdTime: "" },
			{ kind: "linked", name: "Vault" },
		];
		w.flow.start(true);
		await until(() => w.activity()?.kind === "join", "the join question");
		w.flow.answerJoin(true);
		await w.finished();
		expect(w.calls.slice(-4)).toEqual(["link:create", "approve:folder-2", "link:existing", "sync"]);
		expect(w.state.stage).toBe("done");
	});

	it("a first sync that did not finish is a warning: Synx keeps trying", async () => {
		const w = new World();
		w.loggedIn = true;
		w.syncResult = { ok: false, message: "Could not reach Google Drive." };
		w.flow.start(true);
		await w.finished();
		expect(w.state.stage).toBe("done");
		expect(w.state.steps.upload).toBe("warning");
		expect(w.state.summary.at(-1)).toEqual({ tone: "warning", text: expect.stringContaining("Synx keeps trying") as unknown });
	});

	it("reads the sync's status as a sentence before going on", async () => {
		const w = new World();
		w.loggedIn = true;
		w.syncResult = { ok: false, message: "Offline – will retry" };
		w.flow.start(true);
		await w.finished();
		expect(w.state.summary.at(-1)?.text).toBe(
			"The first sync did not finish: Offline – will retry. Synx keeps trying; the Sync panel shows how it goes.",
		);
	});

	it("ends without a word when Synx is unloaded mid-way", async () => {
		const w = new World();
		w.flow.start(true);
		await until(() => w.activity()?.kind === "code", "the code");
		w.unloaded = true;
		await tick();
		await tick();
		expect(w.state.stage).toBe("running");
		expect(w.state.error).toBeNull();
		expect(w.calls).toEqual(["disable", "sign-in"]);
	});

	it("ignores answers to questions that are not being asked", async () => {
		const w = new World();
		w.flow.answerJoin(true);
		w.flow.answerToken({ skip: true });
		w.flow.retry();
		expect(w.state.stage).toBe("ready");
		await w.startAndSignIn();
		await w.finished();
		expect(w.calls.some((c) => c.startsWith("approve:"))).toBe(false);
		expect(w.flow.isActive()).toBe(false);
	});
});

describe("the import line of the last screen", () => {
	it("counts what was brought over and what was left", () => {
		expect(importLine({ found: 0, added: 0, keptBoth: 0, identical: 0, left: 0 }, true)).toContain("nothing to bring over");
		expect(importLine({ found: 1, added: 1, keptBoth: 0, identical: 0, left: 0 }, true)).toBe("Brought over 1 file from the old plugin.");
		expect(importLine({ found: 9, added: 5, keptBoth: 2, identical: 1, left: 1 }, false)).toBe(
			"Brought over 5 files from the old plugin (1 already here, 2 kept next to yours as conflict copies). 1 file could not be brought over yet; Synx's settings list them and say why.",
		);
	});
});
