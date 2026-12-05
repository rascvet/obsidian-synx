import { describe, expect, it } from "vitest";
import { duplicateConflictName, plan, type PlanInput } from "../src/sync/planner";
import type { Action, ActionType, BaseEntry, LocalFile, Plan, PlanWarning, RemoteFile } from "../src/sync/types";
import { EMPTY_MD5, md5Hex } from "../src/util/md5";
import { checkRemotePath, foldCase } from "../src/util/paths";

// ---------------------------------------------------------------------------- helpers

const encoder = new TextEncoder();
const md5 = (content: string): string => md5Hex(encoder.encode(content));
const byteLength = (content: string): number => encoder.encode(content).length;

const T0 = 1_700_000_000_000;

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("test setup: value expected");
	return value;
}

/** A local file; `unhashed` models an untracked file the scanner did not hash (hash null). */
function lf(path: string, content: string, opts: { mtime?: number; unhashed?: boolean } = {}): LocalFile {
	return { path, size: byteLength(content), mtime: opts.mtime ?? T0, hash: opts.unhashed ? null : md5(content) };
}

/** A live remote item; `content` null models an unsyncable item (Google Doc, no md5). */
function rf(id: string, name: string, content: string | null, opts: { created?: number; modified?: number } = {}): RemoteFile {
	return {
		id,
		name,
		md5: content === null ? null : md5(content),
		size: content === null ? 0 : byteLength(content),
		modifiedTime: opts.modified ?? T0,
		createdTime: opts.created ?? T0,
	};
}

/** A base entry keyed by `path`; remoteName defaults to the path (no pending rename). */
function tracked(path: string, id: string, content: string, opts: { remoteName?: string; mtime?: number } = {}): [string, BaseEntry] {
	return [path, { id, hash: md5(content), size: byteLength(content), mtime: opts.mtime ?? T0, remoteName: opts.remoteName ?? path }];
}

interface Scenario {
	local?: LocalFile[];
	remote?: RemoteFile[];
	base?: [string, BaseEntry][];
	/** Paths present on disk but not in the eligible snapshot (excluded, too large). */
	present?: string[];
	frozen?: string[];
	frozenIds?: string[];
	/** Excluded folders or exact paths. */
	excluded?: string[];
	/** Paths whose local deletion is confirmed, or "all". */
	confirmed?: string[] | "all";
}

function inputOf(s: Scenario): PlanInput {
	const local = new Map((s.local ?? []).map((f): [string, LocalFile] => [f.path, f]));
	const present = new Set([...local.keys(), ...(s.present ?? [])].map(foldCase));
	const excluded = s.excluded ?? [];
	const confirmed = s.confirmed ?? [];
	return {
		local,
		// Like the engine: any listed file, case-insensitively.
		localExists: (path) => present.has(foldCase(path)),
		remote: new Map((s.remote ?? []).map((r): [string, RemoteFile] => [r.id, r])),
		base: new Map(s.base ?? []),
		frozen: new Set(s.frozen ?? []),
		frozenIds: new Set(s.frozenIds ?? []),
		isExcluded: (path) => excluded.some((e) => path === e || path.startsWith(`${e}/`)),
		resolveRemoteName: (name) => checkRemotePath(name, { configDir: ".obsidian", windows: false }),
		isLocalDeletionConfirmed: (path) => confirmed === "all" || confirmed.includes(path),
	};
}

const run = (s: Scenario): Plan => plan(inputOf(s));

function ofType<T extends ActionType>(p: Plan, type: T): Extract<Action, { type: T }>[] {
	return p.actions.filter((a): a is Extract<Action, { type: T }> => a.type === type);
}

/** Compact, order-independent view of a plan's actions. */
const summary = (p: Plan): string[] => p.actions.map((a) => `${a.type} ${a.path}`).sort();

/** Deterministic PRNG (mulberry32) for shuffles. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const a = out[i] as T;
		out[i] = out[j] as T;
		out[j] = a;
	}
	return out;
}

/** Canonical, insertion-order-independent form of a plan. */
function canonical(p: Plan): { actions: string[]; warnings: string[] } {
	return {
		actions: p.actions.map((a) => JSON.stringify(a)).sort(),
		warnings: p.warnings.map((w) => JSON.stringify(w)).sort(),
	};
}

// ---------------------------------------------------------------------------- decision table

describe("plan: decision table (PLAN.md §3.3 as amended by §10)", () => {
	const P = "notes/note.md";
	const ID = "id-note";
	const BASE = "base version";
	const LOCAL = "edited on this device";
	const REMOTE = "edited on another device!";

	type LState = "absent" | "equal" | "changed" | "unhashed";
	type RState = "absent" | "equal" | "changed";

	const localFor = (state: LState): LocalFile | undefined => {
		switch (state) {
			case "absent":
				return undefined;
			case "equal":
				return lf(P, BASE);
			case "changed":
				return lf(P, LOCAL, { mtime: T0 + 5_000 });
			case "unhashed":
				return lf(P, LOCAL, { mtime: T0 + 5_000, unhashed: true });
		}
	};
	const remoteFor = (state: RState, id = ID): RemoteFile | undefined => {
		switch (state) {
			case "absent":
				return undefined;
			case "equal":
				return rf(id, P, BASE);
			case "changed":
				return rf(id, P, REMOTE, { modified: T0 + 7_000 });
		}
	};

	interface Row {
		l: LState;
		r: RState;
		confirmed?: boolean;
		expected: (L: LocalFile | undefined, R: RemoteFile | undefined) => Action[];
		warnings?: PlanWarning[];
	}

	const syncable = (R: RemoteFile | undefined) => {
		const r = must(R);
		return { ...r, md5: must(r.md5 ?? undefined) };
	};
	const hashed = (L: LocalFile | undefined) => {
		const l = must(L);
		return { ...l, hash: must(l.hash ?? undefined) };
	};

	const withBase: Row[] = [
		{ l: "absent", r: "absent", expected: () => [{ type: "forget", path: P, verifyGoneId: ID }] },
		{ l: "absent", r: "equal", confirmed: true, expected: (_, R) => [{ type: "delete-remote", path: P, remote: syncable(R) }] },
		{ l: "absent", r: "equal", confirmed: false, expected: () => [], warnings: [{ type: "deletion-unconfirmed", path: P }] },
		{ l: "absent", r: "changed", confirmed: true, expected: (_, R) => [{ type: "download", path: P, remote: syncable(R) }] },
		{ l: "equal", r: "absent", expected: (L) => [{ type: "delete-local", path: P, local: must(L), id: ID }] },
		{ l: "equal", r: "equal", expected: () => [] },
		{ l: "equal", r: "changed", expected: (L, R) => [{ type: "download", path: P, remote: syncable(R), local: must(L) }] },
		{ l: "changed", r: "absent", expected: (L) => [{ type: "upload-new", path: P, local: must(L), baseId: ID }] },
		{ l: "changed", r: "equal", expected: (L, R) => [{ type: "upload", path: P, local: must(L), remote: syncable(R) }] },
		{ l: "changed", r: "changed", expected: (L, R) => [{ type: "conflict", path: P, local: must(L), remote: syncable(R) }] },
		// A local file without a hash is never taken for "unchanged": never deleted, never overwritten.
		{ l: "unhashed", r: "absent", expected: (L) => [{ type: "upload-new", path: P, local: must(L), baseId: ID }] },
		{ l: "unhashed", r: "equal", expected: (L, R) => [{ type: "upload", path: P, local: must(L), remote: syncable(R) }] },
		{ l: "unhashed", r: "changed", expected: (L, R) => [{ type: "conflict", path: P, local: must(L), remote: syncable(R) }] },
	];

	it.each(withBase)("B present, L $l, R $r (confirmed: $confirmed)", ({ l, r, confirmed, expected, warnings }) => {
		const L = localFor(l);
		const R = remoteFor(r);
		const result = run({
			local: L ? [L] : [],
			remote: R ? [R] : [],
			base: [tracked(P, ID, BASE)],
			confirmed: confirmed ? [P] : [],
		});
		expect(result.actions).toEqual(expected(L, R));
		expect(result.warnings).toEqual(warnings ?? []);
	});

	it("B present, both changed to the same content: adopt", () => {
		const L = lf(P, LOCAL, { mtime: T0 + 5_000 });
		const R = rf(ID, P, LOCAL, { modified: T0 + 9_000 });
		const result = run({ local: [L], remote: [R], base: [tracked(P, ID, BASE)] });
		expect(result.actions).toEqual([{ type: "adopt", path: P, local: L, remote: R }]);
	});

	it("B present, equal content but a new local mtime: adopt to refresh base", () => {
		const L = lf(P, BASE, { mtime: T0 + 60_000 });
		const R = rf(ID, P, BASE);
		const result = run({ local: [L], remote: [R], base: [tracked(P, ID, BASE)] });
		expect(result.actions).toEqual([{ type: "adopt", path: P, local: L, remote: R }]);
	});

	it("B present, everything equal including metadata: no action at all", () => {
		const result = run({ local: [lf(P, BASE)], remote: [rf(ID, P, BASE)], base: [tracked(P, ID, BASE)] });
		expect(result).toEqual({ actions: [], warnings: [] });
	});

	type LNoBase = "absent" | "hashed" | "unhashed";
	type RNoBase = "absent" | "same" | "different";
	interface RowNoBase {
		l: LNoBase;
		r: RNoBase;
		expected: (L: LocalFile | undefined, R: RemoteFile | undefined) => Action[];
	}
	const NEW_ID = "id-new";
	const noBase: RowNoBase[] = [
		{ l: "absent", r: "absent", expected: () => [] },
		{ l: "absent", r: "different", expected: (_, R) => [{ type: "download", path: P, remote: syncable(R) }] },
		{ l: "hashed", r: "absent", expected: (L) => [{ type: "upload-new", path: P, local: must(L) }] },
		{ l: "unhashed", r: "absent", expected: (L) => [{ type: "upload-new", path: P, local: must(L) }] },
		// Migration from the old plugin: equal content is adopted without any transfer.
		{ l: "hashed", r: "same", expected: (L, R) => [{ type: "adopt", path: P, local: hashed(L), remote: syncable(R) }] },
		{ l: "hashed", r: "different", expected: (L, R) => [{ type: "conflict", path: P, local: must(L), remote: syncable(R) }] },
		{ l: "unhashed", r: "different", expected: (L, R) => [{ type: "conflict", path: P, local: must(L), remote: syncable(R) }] },
	];

	it.each(noBase)("B absent, L $l, R $r", ({ l, r, expected }) => {
		const L = l === "absent" ? undefined : lf(P, LOCAL, { unhashed: l === "unhashed" });
		const R = r === "absent" ? undefined : rf(NEW_ID, P, r === "same" ? LOCAL : REMOTE);
		const result = run({ local: L ? [L] : [], remote: R ? [R] : [] });
		expect(result.actions).toEqual(expected(L, R));
		expect(result.warnings).toEqual([]);
		for (const action of result.actions) expect(action).not.toHaveProperty("baseId");
	});
});

// ---------------------------------------------------------------------------- content rules

describe("plan: content special cases", () => {
	it("adopts equal files without a base and records the remote id", () => {
		const L = lf("a.md", "same");
		const R = rf("id-a", "a.md", "same");
		const result = run({ local: [L], remote: [R] });
		expect(result.actions).toEqual([{ type: "adopt", path: "a.md", local: L, remote: R }]);
		expect(ofType(result, "adopt")[0]?.local.hash).toBe(md5("same"));
	});

	describe("empty-side rule: the non-empty side wins, no conflict", () => {
		it("empty remote, non-empty local (no base): upload", () => {
			const L = lf("a.md", "content");
			const R = rf("id-a", "a.md", "");
			expect(run({ local: [L], remote: [R] }).actions).toEqual([{ type: "upload", path: "a.md", local: L, remote: R }]);
		});

		it("empty local, non-empty remote (no base): download", () => {
			const L = lf("a.md", "");
			const R = rf("id-a", "a.md", "content");
			expect(run({ local: [L], remote: [R] }).actions).toEqual([{ type: "download", path: "a.md", remote: R, local: L }]);
		});

		it("both changed with a base, local emptied: download, not conflict", () => {
			const L = lf("a.md", "", { mtime: T0 + 1 });
			const R = rf("id-a", "a.md", "remote edit");
			const result = run({ local: [L], remote: [R], base: [tracked("a.md", "id-a", "base")] });
			expect(result.actions).toEqual([{ type: "download", path: "a.md", remote: R, local: L }]);
		});

		it("both changed with a base, remote emptied: upload, not conflict", () => {
			const L = lf("a.md", "local edit", { mtime: T0 + 1 });
			const R = rf("id-a", "a.md", "");
			const result = run({ local: [L], remote: [R], base: [tracked("a.md", "id-a", "base")] });
			expect(result.actions).toEqual([{ type: "upload", path: "a.md", local: L, remote: R }]);
		});

		it("both empty: adopt", () => {
			const L = lf("a.md", "");
			const R = rf("id-a", "a.md", "");
			expect(R.md5).toBe(EMPTY_MD5);
			expect(run({ local: [L], remote: [R] }).actions).toEqual([{ type: "adopt", path: "a.md", local: L, remote: R }]);
		});
	});

	it("a conflict never picks a winner by clock: same action whichever side is newer", () => {
		const base = [tracked("a.md", "id-a", "base")];
		const localNewer = run({
			local: [lf("a.md", "mine", { mtime: T0 + 100_000 })],
			remote: [rf("id-a", "a.md", "theirs", { modified: T0 + 1 })],
			base,
		});
		const remoteNewer = run({
			local: [lf("a.md", "mine", { mtime: T0 + 1 })],
			remote: [rf("id-a", "a.md", "theirs", { modified: T0 + 100_000 })],
			base,
		});
		for (const result of [localNewer, remoteNewer]) {
			expect(summary(result)).toEqual(["conflict a.md"]);
			const conflict = must(ofType(result, "conflict")[0]);
			expect(Object.keys(conflict).sort()).toEqual(["local", "path", "remote", "type"]);
		}
	});

	it("delete-local only when the local file equals base, and it carries the id to verify", () => {
		const R = undefined;
		const base = [tracked("a.md", "id-a", "base")];
		const equal = run({ local: [lf("a.md", "base")], remote: R, base });
		expect(equal.actions).toEqual([{ type: "delete-local", path: "a.md", local: lf("a.md", "base"), id: "id-a" }]);

		const edited = run({ local: [lf("a.md", "edited", { mtime: T0 + 1 })], base });
		expect(ofType(edited, "delete-local")).toEqual([]);
		expect(summary(edited)).toEqual(["upload-new a.md"]);
	});

	it("delete-remote only when the local deletion is confirmed; otherwise a warning and no action", () => {
		const scenario: Scenario = { remote: [rf("id-a", "a.md", "base")], base: [tracked("a.md", "id-a", "base")] };
		const confirmed = run({ ...scenario, confirmed: ["a.md"] });
		expect(summary(confirmed)).toEqual(["delete-remote a.md"]);
		expect(confirmed.warnings).toEqual([]);

		const unconfirmed = run(scenario);
		expect(unconfirmed.actions).toEqual([]);
		expect(unconfirmed.warnings).toEqual([{ type: "deletion-unconfirmed", path: "a.md" }]);
	});

	it("forget with verifyGoneId when both sides are gone", () => {
		const result = run({ base: [tracked("a.md", "id-a", "base")] });
		expect(result.actions).toEqual([{ type: "forget", path: "a.md", verifyGoneId: "id-a" }]);
	});
});

// ---------------------------------------------------------------------------- renames

describe("plan: renames", () => {
	it("local rename (base key moved, remoteName old) → rename-remote", () => {
		const R = rf("id-a", "old.md", "text");
		const result = run({
			local: [lf("new.md", "text")],
			remote: [R],
			base: [tracked("new.md", "id-a", "text", { remoteName: "old.md" })],
		});
		expect(result.actions).toEqual([{ type: "rename-remote", path: "new.md", remote: R }]);
		expect(result.warnings).toEqual([]);
	});

	it("local rename into a folder that does not exist remotely is a plain name change on the flat layout", () => {
		const R = rf("id-a", "a.md", "text");
		const result = run({
			local: [lf("dir/sub/a.md", "text")],
			remote: [R],
			base: [tracked("dir/sub/a.md", "id-a", "text", { remoteName: "a.md" })],
		});
		expect(result.actions).toEqual([{ type: "rename-remote", path: "dir/sub/a.md", remote: R }]);
	});

	it("local rename while also edited: rename-remote plus upload", () => {
		const R = rf("id-a", "old.md", "text");
		const L = lf("new.md", "text edited", { mtime: T0 + 1 });
		const result = run({ local: [L], remote: [R], base: [tracked("new.md", "id-a", "text", { remoteName: "old.md" })] });
		expect(summary(result)).toEqual(["rename-remote new.md", "upload new.md"]);
	});

	it("renamed on both devices: the local name wins", () => {
		const R = rf("id-a", "theirs.md", "text");
		const result = run({
			local: [lf("mine.md", "text")],
			remote: [R],
			base: [tracked("mine.md", "id-a", "text", { remoteName: "old.md" })],
		});
		expect(result.actions).toEqual([{ type: "rename-remote", path: "mine.md", remote: R }]);
	});

	it("remote already carries the new local name (interrupted cycle): idempotent rename-remote", () => {
		const R = rf("id-a", "new.md", "text");
		const result = run({
			local: [lf("new.md", "text")],
			remote: [R],
			base: [tracked("new.md", "id-a", "text", { remoteName: "old.md" })],
		});
		expect(result.actions).toEqual([{ type: "rename-remote", path: "new.md", remote: R }]);
	});

	it("remote rename → rename-local", () => {
		const L = lf("old.md", "text");
		const R = rf("id-a", "new.md", "text");
		const result = run({ local: [L], remote: [R], base: [tracked("old.md", "id-a", "text")] });
		expect(result.actions).toEqual([{ type: "rename-local", path: "new.md", from: "old.md", local: L, remote: R, remoteName: "new.md" }]);
		expect(result.warnings).toEqual([]);
	});

	it("remote rename whose target is occupied by an untracked file → move-local aside + rename-target-taken", () => {
		const holder = lf("new.md", "unrelated", { unhashed: true });
		const result = run({
			local: [lf("old.md", "text"), holder],
			remote: [rf("id-a", "new.md", "text")],
			base: [tracked("old.md", "id-a", "text")],
		});
		expect(result.actions).toEqual([{ type: "move-local", path: "new (conflict).md", from: "new.md", local: holder }]);
		expect(result.warnings).toEqual([{ type: "rename-target-taken", path: "old.md", target: "new.md" }]);
		// The untracked file is neither uploaded at its old name nor overwritten.
		expect(ofType(result, "upload-new")).toEqual([]);
		expect(ofType(result, "rename-local")).toEqual([]);
	});

	it("move-local picks a free aside name when the first one is taken", () => {
		const result = run({
			local: [lf("old.md", "text"), lf("new.md", "unrelated"), lf("new (conflict).md", "older aside")],
			remote: [rf("id-a", "new.md", "text")],
			base: [tracked("old.md", "id-a", "text")],
		});
		expect(ofType(result, "move-local").map((a) => a.path)).toEqual(["new (conflict 2).md"]);
	});

	it("rename whose target is frozen locally: no move, no rename, deferred with a warning", () => {
		const result = run({
			local: [lf("old.md", "text")],
			present: ["new.md"],
			frozen: ["new.md"],
			remote: [rf("id-a", "new.md", "text")],
			base: [tracked("old.md", "id-a", "text")],
		});
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([{ type: "rename-target-taken", path: "old.md", target: "new.md" }]);
	});

	it("rename chain: target being vacated this cycle → rename-deferred, the vacating one moves", () => {
		const result = run({
			local: [lf("a.md", "A"), lf("b.md", "B")],
			remote: [rf("id-a", "b.md", "A"), rf("id-b", "c.md", "B")],
			base: [tracked("a.md", "id-a", "A"), tracked("b.md", "id-b", "B")],
		});
		expect(summary(result)).toEqual(["rename-local c.md"]);
		expect(result.warnings).toEqual([{ type: "rename-deferred", path: "a.md", target: "b.md" }]);
	});

	describe("two files swapping names", () => {
		const swap: Scenario = {
			local: [lf("a.md", "content of A"), lf("b.md", "content of B")],
			remote: [rf("id-aaaa1111", "b.md", "content of A"), rf("id-bbbb2222", "a.md", "content of B")],
			base: [tracked("a.md", "id-aaaa1111", "content of A"), tracked("b.md", "id-bbbb2222", "content of B")],
		};

		/** Applies rename-local actions the way the executor does (file + base entry move). */
		function applyRenames(s: Scenario, actions: readonly Action[]): Scenario {
			const local = new Map((s.local ?? []).map((f): [string, LocalFile] => [f.path, f]));
			const base = new Map(s.base ?? []);
			for (const action of actions) {
				if (action.type !== "rename-local") throw new Error(`unexpected ${action.type} ${action.path}`);
				const file = must(local.get(action.from));
				local.delete(action.from);
				local.set(action.path, { ...file, path: action.path });
				const entry = must(base.get(action.from));
				base.delete(action.from);
				base.set(action.path, { ...entry, remoteName: action.remoteName });
			}
			return { ...s, local: [...local.values()], base: [...base] };
		}

		it("parks under a temporary name instead of renaming onto an occupied path", () => {
			const result = run(swap);
			const renames = ofType(result, "rename-local");
			expect(renames.length).toBeGreaterThan(0);
			expect(result.actions.every((a) => a.type === "rename-local")).toBe(true);
			for (const r of renames) {
				// Never straight onto a path that is still occupied this cycle.
				expect(["a.md", "b.md"]).not.toContain(r.path);
				expect(r.path).toMatch(/^[ab] \(sync-rename [A-Za-z0-9]{1,8}\)\.md$/);
				// Parked: base records the temporary name, so the remote rename is followed next cycle.
				expect(r.remoteName).toBe(r.path);
			}
			expect(renames.find((r) => r.from === "a.md")?.path).toBe("a (sync-rename aaaa1111).md");
		});

		it("converges within a few cycles with every content under its remote name", () => {
			let state = swap;
			for (let cycle = 0; cycle < 4; cycle++) {
				const result = run(state);
				if (result.actions.length === 0) break;
				state = applyRenames(state, result.actions);
			}
			expect(run(state).actions).toEqual([]);
			const byPath = new Map((state.local ?? []).map((f) => [f.path, f.hash]));
			expect(byPath).toEqual(
				new Map([
					["b.md", md5("content of A")],
					["a.md", md5("content of B")],
				]),
			);
		});
	});

	it("deleted here + renamed there → forget + download at the new name", () => {
		const R = rf("id-a", "new.md", "text");
		const result = run({ remote: [R], base: [tracked("old.md", "id-a", "text")], confirmed: "all" });
		expect(result.actions).toEqual([
			{ type: "forget", path: "old.md" },
			{ type: "download", path: "new.md", remote: R },
		]);
		expect(ofType(result, "delete-remote")).toEqual([]);
	});

	it("a new remote file on a path vacated this cycle is left for the next cycle, with a deferral warning", () => {
		// Another device renamed old.md → new.md and created a new old.md; old.md was deleted here.
		const result = run({
			remote: [rf("id-a", "new.md", "text"), rf("id-b", "old.md", "fresh")],
			base: [tracked("old.md", "id-a", "text")],
			confirmed: "all",
		});
		expect(summary(result)).toEqual(["download new.md", "forget old.md"]);
		// The engine treats rename-deferred as "run again soon" (I6), not as finished.
		expect(result.warnings).toEqual([{ type: "rename-deferred", path: "old.md", target: "old.md" }]);
	});

	it("a remote file on a path that is held, not moving, gets no deferral warning (no endless follow-ups)", () => {
		const result = run({
			local: [lf("a.md", "text")],
			remote: [rf("id-doc", "a.md", null), rf("id-b", "a.md", "other")],
			base: [tracked("a.md", "id-doc", "text")],
		});
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([{ type: "unsyncable-remote", path: "a.md", id: "id-doc" }]);
	});

	it("remote renamed to an unusable name: both sides left alone", () => {
		const result = run({
			local: [lf("a.md", "text")],
			remote: [rf("id-a", ".obsidian/plugins/x/main.js", "text")],
			base: [tracked("a.md", "id-a", "text")],
		});
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([
			{ type: "unsafe-remote-name", id: "id-a", name: ".obsidian/plugins/x/main.js", reason: "hidden" },
		]);
	});

	describe("rename by content (pass 4): renamed while not watching", () => {
		const scenario = (content: string, extra: Scenario = {}): Scenario => ({
			local: [lf("new.md", content), ...(extra.local ?? [])],
			remote: [rf("id-a", "old.md", content), ...(extra.remote ?? [])],
			base: [tracked("old.md", "id-a", content), ...(extra.base ?? [])],
			confirmed: extra.confirmed ?? [],
		});

		it("pairs a vanished tracked file with an identical new one: one rename-remote with movedFrom", () => {
			for (const confirmed of [[], ["old.md"]]) {
				const result = run({ ...scenario("body"), confirmed });
				expect(result.actions).toEqual([{ type: "rename-remote", path: "new.md", remote: rf("id-a", "old.md", "body"), movedFrom: "old.md" }]);
				expect(result.warnings).toEqual([]);
			}
		});

		it("never pairs empty files", () => {
			const unconfirmed = run(scenario(""));
			expect(summary(unconfirmed)).toEqual(["upload-new new.md"]);
			expect(unconfirmed.warnings).toEqual([{ type: "deletion-unconfirmed", path: "old.md" }]);

			const confirmed = run(scenario("", { confirmed: ["old.md"] }));
			expect(summary(confirmed)).toEqual(["delete-remote old.md", "upload-new new.md"]);
		});

		it("never pairs when two new local files match", () => {
			const result = run(scenario("body", { local: [lf("copy.md", "body")], confirmed: ["old.md"] }));
			expect(ofType(result, "rename-remote")).toEqual([]);
			expect(summary(result)).toEqual(["delete-remote old.md", "upload-new copy.md", "upload-new new.md"]);
		});

		it("never pairs when two vanished tracked files match", () => {
			const result = run(
				scenario("body", {
					remote: [rf("id-b", "old2.md", "body")],
					base: [tracked("old2.md", "id-b", "body")],
					confirmed: ["old.md", "old2.md"],
				}),
			);
			expect(ofType(result, "rename-remote")).toEqual([]);
			expect(summary(result)).toEqual(["delete-remote old.md", "delete-remote old2.md", "upload-new new.md"]);
		});

		it("does not pair with an unhashed local file or a remotely edited one", () => {
			const unhashed = run({
				local: [lf("new.md", "body", { unhashed: true })],
				remote: [rf("id-a", "old.md", "body")],
				base: [tracked("old.md", "id-a", "body")],
			});
			expect(summary(unhashed)).toEqual(["upload-new new.md"]);

			const editedRemotely = run({
				local: [lf("new.md", "body")],
				remote: [rf("id-a", "old.md", "body v2")],
				base: [tracked("old.md", "id-a", "body")],
			});
			expect(summary(editedRemotely)).toEqual(["download old.md", "upload-new new.md"]);
		});
	});
});

// ---------------------------------------------------------------------------- exclusions

describe("plan: exclusions (A8, I9)", () => {
	const ex = ["private"];

	it("excluded base entry is kept while the local file exists (no zombie download)", () => {
		const result = run({
			present: ["private/a.md"],
			remote: [rf("id-a", "a.md", "text")],
			base: [tracked("private/a.md", "id-a", "text", { remoteName: "a.md" })],
			excluded: ex,
			confirmed: "all",
		});
		expect(result).toEqual({ actions: [], warnings: [] });
	});

	it("excluded base entry, gone locally and confirmed → delete-remote of its file", () => {
		const R = rf("id-a", "a.md", "text");
		const result = run({
			remote: [R],
			base: [tracked("private/a.md", "id-a", "text", { remoteName: "a.md" })],
			excluded: ex,
			confirmed: ["private/a.md"],
		});
		expect(result.actions).toEqual([{ type: "delete-remote", path: "private/a.md", remote: R }]);
	});

	it("excluded base entry, gone locally but unconfirmed → warning only", () => {
		const result = run({
			remote: [rf("id-a", "a.md", "text")],
			base: [tracked("private/a.md", "id-a", "text", { remoteName: "a.md" })],
			excluded: ex,
		});
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([{ type: "deletion-unconfirmed", path: "private/a.md" }]);
	});

	it("excluded base entry, gone locally, but renamed on another device → forget: the renamed file is kept", () => {
		const R = rf("id-a", "Final/a.md", "text");
		const result = run({
			remote: [R],
			base: [tracked("private/a.md", "id-a", "text", { remoteName: "a.md" })],
			excluded: ex,
			confirmed: "all",
		});
		expect(result.actions).toEqual([{ type: "forget", path: "private/a.md" }]);
		// Once forgotten, the next cycle sees an untracked remote file and downloads it.
		expect(run({ remote: [R], excluded: ex }).actions).toEqual([{ type: "download", path: "Final/a.md", remote: R }]);
	});

	it.each([
		["the remote file changed", [rf("id-a", "a.md", "edited elsewhere")]],
		["the remote file is gone", []],
		["the remote file itself is excluded", [rf("id-a", "private/a.md", "text")]],
		["the remote file is unsyncable", [rf("id-a", "a.md", null)]],
	])("excluded base entry, gone locally, %s → forget", (_label, remote) => {
		const result = run({
			remote,
			base: [tracked("private/a.md", "id-a", "text", { remoteName: remote[0]?.name ?? "a.md" })],
			excluded: ex,
			confirmed: "all",
		});
		expect(result.actions).toEqual([{ type: "forget", path: "private/a.md" }]);
	});

	it("moved into an excluded path on another device → delete-local with movedOut", () => {
		const L = lf("a.md", "text");
		const result = run({
			local: [L],
			remote: [rf("id-a", "private/a.md", "text")],
			base: [tracked("a.md", "id-a", "text")],
			excluded: ex,
		});
		expect(result.actions).toEqual([{ type: "delete-local", path: "a.md", local: L, id: "id-a", movedOut: true }]);
	});

	it("moved into an excluded path elsewhere but edited here → forget + upload-new (the edit wins)", () => {
		const L = lf("a.md", "edited", { mtime: T0 + 1 });
		const result = run({
			local: [L],
			remote: [rf("id-a", "private/a.md", "text")],
			base: [tracked("a.md", "id-a", "text")],
			excluded: ex,
		});
		expect(result.actions).toEqual([
			{ type: "forget", path: "a.md" },
			{ type: "upload-new", path: "a.md", local: L },
		]);
	});

	it("moved into an excluded path elsewhere and gone here → forget", () => {
		const result = run({ remote: [rf("id-a", "private/a.md", "text")], base: [tracked("a.md", "id-a", "text")], excluded: ex });
		expect(result.actions).toEqual([{ type: "forget", path: "a.md" }]);
	});

	it("excluded untracked files are never uploaded or downloaded", () => {
		const result = run({
			local: [lf("private/mine.md", "x")],
			remote: [rf("id-t", "private/theirs.md", "y")],
			excluded: ex,
		});
		expect(result).toEqual({ actions: [], warnings: [] });
	});
});

// ---------------------------------------------------------------------------- duplicates on Drive

describe("plan: same-name duplicates on Drive (A5)", () => {
	it("earliest createdTime keeps the name; same md5 → resolve-duplicate trash", () => {
		const later = rf("id-later", "Daily.md", "same", { created: T0 + 1_000 });
		const earlier = rf("id-earlier", "Daily.md", "same", { created: T0 });
		const result = run({ remote: [later, earlier] });
		expect(ofType(result, "resolve-duplicate")).toEqual([
			{ type: "resolve-duplicate", path: "Daily.md", remote: later, keeper: earlier, mode: "trash", newName: "Daily.md" },
		]);
		expect(result.warnings).toEqual([{ type: "duplicate-remote", path: "Daily.md", keptId: "id-earlier", ignoredId: "id-later" }]);
		// The keeper is what gets downloaded.
		expect(ofType(result, "download")).toEqual([{ type: "download", path: "Daily.md", remote: earlier }]);
	});

	it("different md5 → rename with duplicateConflictName", () => {
		const keeper = rf("id-1", "Daily.md", "first", { created: T0 });
		const dup = rf("dupB-xyz_123456789", "Daily.md", "second", { created: T0 + 5 });
		const result = run({ remote: [dup, keeper] });
		const expectedName = duplicateConflictName("Daily.md", dup.id);
		expect(expectedName).toBe("Daily (conflict dupBxyz1).md");
		expect(ofType(result, "resolve-duplicate")).toEqual([
			{ type: "resolve-duplicate", path: "Daily.md", remote: dup, keeper, mode: "rename", newName: expectedName },
		]);
	});

	it("equal createdTime: the smaller id keeps the name", () => {
		const b = rf("id-b", "x.md", "same");
		const a = rf("id-a", "x.md", "same");
		const result = run({ remote: [b, a] });
		expect(must(ofType(result, "resolve-duplicate")[0]).keeper.id).toBe("id-a");
	});

	it("a tracked path bound to a trashed duplicate rebinds to the keeper (adopt)", () => {
		const keeper = rf("id-keep", "a.md", "same", { created: T0 });
		const dup = rf("id-dup", "a.md", "same", { created: T0 + 1 });
		const L = lf("a.md", "same");
		const result = run({ local: [L], remote: [keeper, dup], base: [tracked("a.md", "id-dup", "same")] });
		expect(summary(result)).toEqual(["adopt a.md", "resolve-duplicate a.md"]);
		expect(ofType(result, "adopt")).toEqual([{ type: "adopt", path: "a.md", local: L, remote: keeper, baseId: "id-dup" }]);
	});

	it("a tracked path bound to a duplicate being renamed waits for the rename", () => {
		const keeper = rf("id-keep", "a.md", "theirs", { created: T0 });
		const dup = rf("id-dup", "a.md", "mine", { created: T0 + 1 });
		const result = run({ local: [lf("a.md", "mine")], remote: [keeper, dup], base: [tracked("a.md", "id-dup", "mine")] });
		expect(summary(result)).toEqual(["resolve-duplicate a.md"]);
		expect(must(ofType(result, "resolve-duplicate")[0]).mode).toBe("rename");
	});

	it("names differing only in case form one group", () => {
		const keeper = rf("id-1", "Note.md", "one", { created: T0 });
		const dup = rf("id-2", "note.md", "two", { created: T0 + 1 });
		const result = run({ remote: [dup, keeper] });
		expect(ofType(result, "resolve-duplicate")).toEqual([
			{ type: "resolve-duplicate", path: "note.md", remote: dup, keeper, mode: "rename", newName: "note (conflict id2).md" },
		]);
		expect(ofType(result, "download")).toEqual([{ type: "download", path: "Note.md", remote: keeper }]);
	});
});

// ---------------------------------------------------------------------------- unsyncable, frozen, unsafe

describe("plan: unsyncable remote, frozen and unsafe items", () => {
	it("tracked path bound to an unsyncable remote (md5 null): no actions, a warning", () => {
		for (const local of [[lf("a.md", "edited", { mtime: T0 + 1 })], [lf("a.md", "text")], []]) {
			const result = run({ local, remote: [rf("id-a", "a.md", null)], base: [tracked("a.md", "id-a", "text")], confirmed: "all" });
			expect(result.actions).toEqual([]);
			expect(result.warnings).toEqual([{ type: "unsyncable-remote", path: "a.md", id: "id-a" }]);
		}
	});

	it("an unbound unsyncable remote item is never downloaded", () => {
		expect(run({ remote: [rf("id-doc", "doc.md", null)] })).toEqual({ actions: [], warnings: [] });
	});

	it("frozen tracked paths are untouched whatever changed", () => {
		const result = run({
			local: [lf("a.md", "local", { mtime: T0 + 1 })],
			remote: [rf("id-a", "renamed.md", "remote")],
			base: [tracked("a.md", "id-a", "base")],
			frozen: ["a.md"],
		});
		expect(result).toEqual({ actions: [], warnings: [] });
	});

	it("frozen tracked path, gone everywhere: not even forgotten", () => {
		expect(run({ base: [tracked("a.md", "id-a", "base")], frozen: ["a.md"] }).actions).toEqual([]);
	});

	it("frozen ids are untouched whatever changed", () => {
		const result = run({
			local: [lf("a.md", "local", { mtime: T0 + 1 })],
			remote: [rf("id-a", "a.md", "remote")],
			base: [tracked("a.md", "id-a", "base")],
			frozenIds: ["id-a"],
		});
		expect(result).toEqual({ actions: [], warnings: [] });
	});

	it("untracked files on a frozen path are neither uploaded nor downloaded", () => {
		const result = run({
			local: [lf("big.bin", "local")],
			remote: [rf("id-big", "big.bin", "remote")],
			frozen: ["big.bin"],
		});
		expect(result.actions).toEqual([]);
	});

	it("an unclaimed remote file with a frozen id is not downloaded and not deduplicated", () => {
		const result = run({
			remote: [rf("id-locked", "x.md", "one", { created: T0 }), rf("id-other", "x.md", "two", { created: T0 + 1 })],
			frozenIds: ["id-locked"],
		});
		expect(ofType(result, "resolve-duplicate")).toEqual([]);
		expect(result.actions.every((a) => !("remote" in a) || a.remote.id !== "id-locked")).toBe(true);
	});

	it("unsafe remote names are reported and never become paths", () => {
		const result = run({
			remote: [rf("id-1", ".obsidian/plugins/evil/main.js", "x"), rf("id-2", "../escape.md", "y"), rf("id-3", "/abs.md", "z")],
		});
		expect(result.actions).toEqual([]);
		expect(result.warnings.map((w) => (w.type === "unsafe-remote-name" ? `${w.id}:${w.reason}` : w.type)).sort()).toEqual([
			"id-1:hidden",
			"id-2:traversal",
			"id-3:absolute",
		]);
	});
});

// ---------------------------------------------------------------------------- case collisions

describe("plan: case collisions", () => {
	it("case-only remote rename → rename-local (same file on a case-insensitive disk)", () => {
		const L = lf("note.md", "text");
		const R = rf("id-a", "Note.md", "text");
		const result = run({ local: [L], remote: [R], base: [tracked("note.md", "id-a", "text")] });
		expect(result.actions).toEqual([{ type: "rename-local", path: "Note.md", from: "note.md", local: L, remote: R, remoteName: "Note.md" }]);
	});

	it("untracked local file pairs with a remote one differing only in case", () => {
		const L = lf("note.md", "text");
		const R = rf("id-a", "Note.md", "text");
		expect(run({ local: [L], remote: [R] }).actions).toEqual([{ type: "adopt", path: "note.md", local: L, remote: R }]);
	});

	it("remote-only file colliding with a frozen local file of another case: warning, no download", () => {
		const result = run({ remote: [rf("id-a", "Note.md", "text")], present: ["note.md"], frozen: ["note.md"] });
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([{ type: "case-collision", path: "Note.md", otherPath: "note.md" }]);
	});

	it("remote-only file colliding with an excluded local file of another case: warning, no download", () => {
		const result = run({ remote: [rf("id-a", "Note.md", "text")], present: ["note.md"], excluded: ["note.md"] });
		expect(result.actions).toEqual([]);
		expect(result.warnings).toEqual([{ type: "case-collision", path: "Note.md", otherPath: "Note.md" }]);
	});

	it("remotely edited file whose local twin was deleted but another-case file exists: no download over it", () => {
		const result = run({
			remote: [rf("id-a", "a.md", "edited")],
			base: [tracked("a.md", "id-a", "base")],
			present: ["A.md"],
			excluded: ["A.md"],
		});
		expect(ofType(result, "download")).toEqual([]);
		expect(result.warnings).toEqual([{ type: "case-collision", path: "a.md", otherPath: "a.md" }]);
	});

	// On a case-sensitive disk (Linux, Android) both "a.md" and "A.md" can exist. Pairing used
	// to follow Map iteration order: listed first, "A.md" was paired with the remote "a.md"
	// (a spurious conflict) and "a.md" uploaded as a second Drive file.
	it("with local 'a.md' and 'A.md', remote 'a.md' pairs with the exact name in any listing order", () => {
		const exact = lf("a.md", "remote content");
		const other = lf("A.md", "something else");
		const R = rf("id-a", "a.md", "remote content");
		for (const local of [
			[exact, other],
			[other, exact],
		]) {
			const result = run({ local, remote: [R] });
			expect(summary(result)).toEqual(["adopt a.md", "upload-new A.md"].sort());
			expect(result.warnings).toEqual([{ type: "case-collision", path: "A.md", otherPath: "a.md" }]);
		}
	});

	it("without an exact-name local file, the first variant in code-unit order pairs, in any listing order", () => {
		const R = rf("id-a", "Note.md", "remote");
		const variants = [lf("note.md", "lower"), lf("NOTE.md", "upper"), lf("nOte.md", "mixed")];
		const random = rng(7);
		for (let i = 0; i < 10; i++) {
			const result = run({ local: shuffled(variants, random), remote: [R] });
			// "NOTE.md" < "nOte.md" < "note.md" in code units.
			expect(ofType(result, "conflict").map((a) => a.path)).toEqual(["NOTE.md"]);
			expect(ofType(result, "upload-new").map((a) => a.path).sort()).toEqual(["nOte.md", "note.md"]);
			expect(result.warnings.map((w) => JSON.stringify(w)).sort()).toEqual(
				[
					{ type: "case-collision", path: "nOte.md", otherPath: "NOTE.md" },
					{ type: "case-collision", path: "note.md", otherPath: "NOTE.md" },
				].map((w) => JSON.stringify(w)),
			);
		}
	});

	it("case variants with no remote counterpart are all uploaded, the later ones with a warning", () => {
		for (const local of [
			[lf("a.md", "x"), lf("A.md", "y")],
			[lf("A.md", "y"), lf("a.md", "x")],
		]) {
			const result = run({ local });
			expect(summary(result)).toEqual(["upload-new A.md", "upload-new a.md"]);
			expect(result.warnings).toEqual([{ type: "case-collision", path: "a.md", otherPath: "A.md" }]);
		}
	});
});

// ---------------------------------------------------------------------------- base integrity

describe("plan: base integrity", () => {
	it("duplicate base ids: the path matching the remote name and present locally is kept, others forgotten", () => {
		const result = run({
			local: [lf("a.md", "text")],
			remote: [rf("id-a", "a.md", "text")],
			base: [tracked("stale.md", "id-a", "text"), tracked("a.md", "id-a", "text")],
		});
		expect(result.actions).toEqual([{ type: "forget", path: "stale.md" }]);
		expect(result.warnings).toEqual([{ type: "duplicate-base-id", id: "id-a", kept: "a.md", dropped: "stale.md" }]);
	});

	it("duplicate base ids: a locally present path beats one that only matches the remote name", () => {
		const R = rf("id-a", "a.md", "text");
		const result = run({
			local: [lf("moved.md", "text")],
			remote: [R],
			base: [tracked("a.md", "id-a", "text"), tracked("moved.md", "id-a", "text", { remoteName: "a.md" })],
		});
		expect(result.actions).toEqual([
			{ type: "forget", path: "a.md" },
			{ type: "rename-remote", path: "moved.md", remote: R },
		]);
		expect(result.warnings).toEqual([{ type: "duplicate-base-id", id: "id-a", kept: "moved.md", dropped: "a.md" }]);
	});

	describe("rebinding a tracked path to a same-name unclaimed remote (id gone)", () => {
		const P = "a.md";
		const base = [tracked(P, "id-old", "base")];

		it("remote md5 equals base → rebound (adopt the new id)", () => {
			const L = lf(P, "base");
			const R = rf("id-new", P, "base");
			const result = run({ local: [L], remote: [R], base });
			expect(result.actions).toEqual([{ type: "adopt", path: P, local: L, remote: R, baseId: "id-old" }]);
		});

		it("remote md5 equals the local hash → rebound (adopt)", () => {
			const L = lf(P, "local edit", { mtime: T0 + 1 });
			const R = rf("id-new", P, "local edit");
			expect(run({ local: [L], remote: [R], base }).actions).toEqual([{ type: "adopt", path: P, local: L, remote: R, baseId: "id-old" }]);
		});

		it("with evidence and only the local side changed → upload to the new id", () => {
			const L = lf(P, "local edit", { mtime: T0 + 1 });
			const R = rf("id-new", P, "base");
			expect(run({ local: [L], remote: [R], base }).actions).toEqual([{ type: "upload", path: P, local: L, remote: R, baseId: "id-old" }]);
		});

		it("without evidence → treated as never synced: conflict, never a blind download", () => {
			const L = lf(P, "base");
			const R = rf("id-new", P, "unrelated content");
			const result = run({ local: [L], remote: [R], base });
			expect(result.actions).toEqual([{ type: "conflict", path: P, local: L, remote: R, baseId: "id-old" }]);
		});

		it("no rebinding while a local rename is pending (remoteName differs)", () => {
			const L = lf(P, "local edit", { mtime: T0 + 1 });
			const R = rf("id-new", P, "base");
			const result = run({ local: [L], remote: [R], base: [tracked(P, "id-old", "base", { remoteName: "elsewhere.md" })] });
			expect(result.actions).toEqual([{ type: "conflict", path: P, local: L, remote: R, baseId: "id-old" }]);
		});

		it("local file gone, replacement edited elsewhere → forget the old id (verified) and download the edit", () => {
			const R = rf("id-new", P, "edited elsewhere");
			const result = run({ remote: [R], base, confirmed: "all" });
			expect(result.actions).toEqual([
				{ type: "forget", path: P, verifyGoneId: "id-old" },
				{ type: "download", path: P, remote: R, baseId: "id-old" },
			]);
		});

		// Another device's A5 dedupe trashed id-old in favour of a same-name, same-content file.
		// A missing local file never makes that replacement a deletion target: I3 deletes only
		// files base recorded, and after a crash a file the sync itself trashed (e.g. on a stale
		// index) looks deleted by the user. The note comes back instead; deleting it again works.
		it("local file gone, replacement holds the base content → still forget + download, never delete-remote", () => {
			const R = rf("id-new", P, "base");
			for (const confirmed of ["all", undefined] as const) {
				const result = run({ remote: [R], base, confirmed });
				expect(result.actions).toEqual([
					{ type: "forget", path: P, verifyGoneId: "id-old" },
					{ type: "download", path: P, remote: R, baseId: "id-old" },
				]);
			}
		});

		it("a remote id still claimed by another base entry is never taken, and its twin keeps the file here", () => {
			// b.md is a pending local rename of the file id-b, still named a.md on Drive with a.md's
			// content: id-old was most likely merged into it, so a.md is kept and uploaded again.
			const L = lf(P, "base");
			const result = run({
				local: [L, lf("b.md", "base")],
				remote: [rf("id-b", P, "base")],
				base: [tracked(P, "id-old", "base"), tracked("b.md", "id-b", "base", { remoteName: P })],
			});
			expect(ofType(result, "adopt")).toEqual([]);
			expect(ofType(result, "delete-local")).toEqual([]);
			expect(result.actions).toContainEqual({ type: "upload-new", path: P, local: L, baseId: "id-old" });
		});

		it("without a live twin, an untouched file whose id is gone is deleted here (verified by id first)", () => {
			const L = lf(P, "base");
			const result = run({ local: [L], remote: [rf("id-other", "other.md", "base")], base });
			expect(ofType(result, "delete-local")).toEqual([{ type: "delete-local", path: P, local: L, id: "id-old" }]);
		});
	});

	describe("pending local rename whose Drive file was merged into a same-name duplicate (A5)", () => {
		// The user renamed n.md → renamed.md here; meanwhile another device trashed the file
		// base is bound to (id-dup) as a duplicate of id-keeper, which has the same name and content.
		const base = [tracked("renamed.md", "id-dup", "x", { remoteName: "n.md" })];
		const keeper = rf("id-keeper", "n.md", "x");

		it("rebinds to the keeper and pushes the rename: no deletion, no download under the old name", () => {
			const L = lf("renamed.md", "x");
			const result = run({ local: [L], remote: [keeper], base, confirmed: "all" });
			expect(result.actions).toEqual([
				{ type: "rename-remote", path: "renamed.md", remote: keeper },
				{ type: "adopt", path: "renamed.md", local: L, remote: keeper, baseId: "id-dup" },
			]);
			expect(result.warnings).toEqual([]);
		});

		it("renamed and edited here → rename-remote plus upload to the keeper", () => {
			const L = lf("renamed.md", "x edited", { mtime: T0 + 1 });
			const result = run({ local: [L], remote: [keeper], base });
			expect(result.actions).toEqual([
				{ type: "rename-remote", path: "renamed.md", remote: keeper },
				{ type: "upload", path: "renamed.md", local: L, remote: keeper, baseId: "id-dup" },
			]);
		});

		it("renamed, then gone here → no deletion of the keeper (not in base): forget, and it comes back under its name", () => {
			expect(run({ remote: [keeper], base, confirmed: "all" }).actions).toEqual([
				{ type: "forget", path: "renamed.md", verifyGoneId: "id-dup" },
				{ type: "download", path: "n.md", remote: keeper },
			]);
		});

		it("a file under the old name with other content is no evidence: it is downloaded, the entry decided alone", () => {
			const L = lf("renamed.md", "x");
			const other = rf("id-other", "n.md", "unrelated");
			const result = run({ local: [L], remote: [other], base });
			expect(summary(result)).toEqual(["delete-local renamed.md", "download n.md"]);
		});

		it("keeper claimed by another entry (deleted here) → the renamed file is kept and uploaded again", () => {
			const L = lf("renamed.md", "x");
			const result = run({
				local: [L],
				remote: [keeper],
				base: [...base, tracked("n.md", "id-keeper", "x")],
				confirmed: ["n.md"],
			});
			expect(result.actions).toEqual([
				{ type: "upload-new", path: "renamed.md", local: L, baseId: "id-dup" },
				{ type: "delete-remote", path: "n.md", remote: keeper },
			]);
		});
	});
});

// ---------------------------------------------------------------------------- determinism

describe("plan: determinism", () => {
	const scenario: Scenario = {
		local: [
			lf("synced.md", "s"),
			lf("local-edit.md", "le v2", { mtime: T0 + 1 }),
			lf("remote-edit.md", "re"),
			lf("conflict.md", "mine", { mtime: T0 + 1 }),
			lf("new-local.md", "nl", { unhashed: true }),
			lf("adopt.md", "same"),
			lf("gone-remote.md", "gr"),
			lf("renamed-here.md", "rh"),
			lf("renamed-there.md", "rt"),
			lf("swap-a.md", "SA"),
			lf("swap-b.md", "SB"),
			lf("taken-src.md", "ts"),
			lf("taken-dst.md", "untracked holder", { unhashed: true }),
			lf("found-by-content.md", "fbc"),
			lf("Case.md", "case"),
			lf("frozen.md", "frozen edit", { mtime: T0 + 1 }),
			lf("dup.md", "dup"),
			lf("movedout.md", "mo"),
			lf("chain-1.md", "c1"),
			lf("chain-2.md", "c2"),
		],
		present: ["private/kept.md", "big.bin"],
		remote: [
			rf("r-synced", "synced.md", "s"),
			rf("r-local-edit", "local-edit.md", "le"),
			rf("r-remote-edit", "remote-edit.md", "re v2"),
			rf("r-conflict", "conflict.md", "theirs"),
			rf("r-adopt", "adopt.md", "same"),
			rf("r-new-remote", "new-remote.md", "nr"),
			rf("r-gone-local", "gone-local.md", "gl"),
			rf("r-gone-unconfirmed", "gone-unconfirmed.md", "gu"),
			rf("r-renamed-here", "renamed-here-old.md", "rh"),
			rf("r-renamed-there", "renamed-there-new.md", "rt"),
			rf("r-swap-a", "swap-b.md", "SA"),
			rf("r-swap-b", "swap-a.md", "SB"),
			rf("r-taken", "taken-dst.md", "ts"),
			rf("r-content", "lost-name.md", "fbc"),
			rf("r-case", "CASE.md", "case"),
			rf("r-frozen", "frozen.md", "frozen remote"),
			rf("r-dup-1", "dup.md", "dup", { created: T0 }),
			rf("r-dup-2", "dup.md", "dup", { created: T0 + 1 }),
			rf("r-dup-3", "dup.md", "other", { created: T0 + 2 }),
			rf("r-kept", "kept.md", "k"),
			rf("r-movedout", "private/movedout.md", "mo"),
			rf("r-doc", "doc.md", null),
			rf("r-unsafe", "../x.md", "x"),
			rf("r-chain-1", "chain-2.md", "c1"),
			rf("r-chain-2", "chain-3.md", "c2"),
		],
		base: [
			tracked("synced.md", "r-synced", "s"),
			tracked("local-edit.md", "r-local-edit", "le"),
			tracked("remote-edit.md", "r-remote-edit", "re"),
			tracked("conflict.md", "r-conflict", "base"),
			tracked("gone-remote.md", "r-gone-remote", "gr"),
			tracked("gone-local.md", "r-gone-local", "gl"),
			tracked("gone-unconfirmed.md", "r-gone-unconfirmed", "gu"),
			tracked("gone-both.md", "r-gone-both", "gb"),
			tracked("renamed-here.md", "r-renamed-here", "rh", { remoteName: "renamed-here-old.md" }),
			tracked("renamed-there.md", "r-renamed-there", "rt"),
			tracked("swap-a.md", "r-swap-a", "SA"),
			tracked("swap-b.md", "r-swap-b", "SB"),
			tracked("taken-src.md", "r-taken", "ts"),
			tracked("lost-name.md", "r-content", "fbc"),
			tracked("Case.md", "r-case", "case"),
			tracked("frozen.md", "r-frozen", "frozen"),
			tracked("private/kept.md", "r-kept", "k", { remoteName: "kept.md" }),
			tracked("movedout.md", "r-movedout", "mo"),
			tracked("chain-1.md", "r-chain-1", "c1"),
			tracked("chain-2.md", "r-chain-2", "c2"),
		],
		frozen: ["frozen.md", "big.bin"],
		excluded: ["private"],
		confirmed: ["gone-local.md", "lost-name.md"],
	};

	it("the scenario exercises many rules at once", () => {
		const types = new Set(run(scenario).actions.map((a) => a.type));
		for (const t of ["upload", "download", "conflict", "adopt", "upload-new", "delete-local", "delete-remote", "rename-remote", "rename-local", "forget", "move-local", "resolve-duplicate"]) {
			expect(types).toContain(t);
		}
	});

	it("shuffling Map insertion order yields the same actions and warnings", () => {
		const reference = canonical(run(scenario));
		const random = rng(12345);
		for (let i = 0; i < 50; i++) {
			const result = run({
				...scenario,
				local: shuffled(scenario.local ?? [], random),
				remote: shuffled(scenario.remote ?? [], random),
				base: shuffled(scenario.base ?? [], random),
				present: shuffled(scenario.present ?? [], random),
				frozen: shuffled(scenario.frozen ?? [], random),
			});
			expect(canonical(result)).toEqual(reference);
		}
	});

	it("is pure: the same input twice gives the same plan and inputs are not mutated", () => {
		const input = inputOf(scenario);
		const before = JSON.stringify([...input.local], null, 0) + JSON.stringify([...input.remote]) + JSON.stringify([...input.base]);
		const first = plan(input);
		const second = plan(input);
		expect(second).toEqual(first);
		expect(JSON.stringify([...input.local], null, 0) + JSON.stringify([...input.remote]) + JSON.stringify([...input.base])).toBe(before);
	});
});
