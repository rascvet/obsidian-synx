import type { App } from "obsidian";
import { describe, expect, it } from "vitest";
import { ObsidianVault } from "../src/obsidian/ObsidianVault";
import { baseName, parentPath } from "../src/util/paths";

interface Fixture {
	app: App;
	/** The folders still on disk. */
	folders: Set<string>;
	/** What the vault was asked to do, in order. */
	log: string[];
}

/**
 * The parts of Obsidian's vault that pruneEmptyFolders uses, over folders and
 * files "on disk". As in Obsidian, the index (a folder's `children`) leaves
 * out names that start with a dot, and the adapter lists them.
 */
function fakeApp(folderPaths: string[], filePaths: string[] = []): Fixture {
	const folders = new Set(folderPaths);
	const log: string[] = [];
	const inside = (folder: string, paths: Iterable<string>): string[] => [...paths].filter((path) => parentPath(path) === folder);
	const indexed = (path: string): boolean => !baseName(path).startsWith(".");
	const vault = {
		getFolderByPath: (path: string): { path: string; children: string[] } | null =>
			folders.has(path) ? { path, children: [...inside(path, folders), ...inside(path, filePaths)].filter(indexed) } : null,
		adapter: {
			list: (path: string): Promise<{ files: string[]; folders: string[] }> =>
				Promise.resolve({ files: inside(path, filePaths), folders: inside(path, folders) }),
		},
		trash: (folder: { path: string }, system: boolean): Promise<void> => {
			log.push(`trash ${folder.path} (${system ? "system" : "local"})`);
			folders.delete(folder.path);
			return Promise.resolve();
		},
		delete: (folder: { path: string }): Promise<void> => {
			log.push(`delete ${folder.path}`);
			folders.delete(folder.path);
			return Promise.resolve();
		},
	};
	return { app: { vault } as unknown as App, folders, log };
}

describe("ObsidianVault.pruneEmptyFolders", () => {
	it("moves an empty folder, and then each parent it leaves empty, to the system trash", async () => {
		const { app, folders, log } = fakeApp(["a", "a/b", "a/b/c", "keep"], ["keep/note.md"]);
		await new ObsidianVault(app).pruneEmptyFolders(["a/b/c"]);
		expect(log).toEqual(["trash a/b/c (system)", "trash a/b (system)", "trash a (system)"]);
		expect([...folders]).toEqual(["keep"]);
	});

	it("keeps a parent that still holds a file", async () => {
		const { app, log } = fakeApp(["a", "a/b"], ["a/note.md"]);
		await new ObsidianVault(app).pruneEmptyFolders(["a/b"]);
		expect(log).toEqual(["trash a/b (system)"]);
	});

	it("removes a parent whose folders all emptied in the same cycle", async () => {
		const { app, folders, log } = fakeApp(["p", "p/x", "p/y"]);
		await new ObsidianVault(app).pruneEmptyFolders(["p/x", "p/y"]);
		expect(log).toEqual(["trash p/x (system)", "trash p/y (system)", "trash p (system)"]);
		expect(folders.size).toBe(0);
	});

	it("keeps a folder that holds only a file hidden from Obsidian's index", async () => {
		const { app, log } = fakeApp(["a", "a/b"], ["a/b/.hidden"]);
		await new ObsidianVault(app).pruneEmptyFolders(["a/b"]);
		expect(log).toEqual([]);
	});

	it("announces each folder's delete event before the folder goes", async () => {
		const { app, log } = fakeApp(["a", "a/b"]);
		const vault = new ObsidianVault(app, { expectEvent: (path) => void log.push(`expect ${path}`) });
		await vault.pruneEmptyFolders(["a/b"]);
		expect(log).toEqual(["expect a/b", "trash a/b (system)", "expect a", "trash a (system)"]);
	});

	it("leaves a folder with files, and the vault root, alone", async () => {
		const { app, log } = fakeApp(["a"], ["a/note.md", "root.md"]);
		await new ObsidianVault(app).pruneEmptyFolders(["a", ""]);
		expect(log).toEqual([]);
	});
});
