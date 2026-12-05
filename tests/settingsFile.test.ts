import { describe, expect, it } from "vitest";
import { corruptBackupPath, readSettingsFile, settingsProblemMessage, type SettingsFileAdapter } from "../src/app/settingsFile";

const PATH = ".obsidian/plugins/synx/data.json";
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);

class FakeAdapter implements SettingsFileAdapter {
	readonly files = new Map<string, string>();
	failWrites = false;
	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.files.has(path));
	}
	read(path: string): Promise<string> {
		const text = this.files.get(path);
		return text === undefined ? Promise.reject(new Error("ENOENT")) : Promise.resolve(text);
	}
	write(path: string, data: string): Promise<void> {
		if (this.failWrites) return Promise.reject(new Error("read-only"));
		this.files.set(path, data);
		return Promise.resolve();
	}
}

/** Like Obsidian's loadData: the parsed file, or nothing when it is missing or does not parse. */
function loadDataFrom(adapter: FakeAdapter): () => Promise<unknown> {
	return () => {
		const text = adapter.files.get(PATH);
		if (text === undefined) return Promise.resolve(null);
		try {
			return Promise.resolve(JSON.parse(text) as unknown);
		} catch {
			return Promise.resolve(undefined);
		}
	};
}

describe("readSettingsFile", () => {
	it("returns the data of a valid file", async () => {
		const adapter = new FakeAdapter();
		adapter.files.set(PATH, '{"schemaVersion":2}');
		expect(await readSettingsFile(loadDataFrom(adapter), adapter, PATH)).toEqual({ kind: "ok", data: { schemaVersion: 2 } });
	});

	it("reports a first start when there is no file", async () => {
		const adapter = new FakeAdapter();
		expect(await readSettingsFile(loadDataFrom(adapter), adapter, PATH)).toEqual({ kind: "missing" });
	});

	it("backs up a file that does not parse and never writes over it", async () => {
		const adapter = new FakeAdapter();
		const broken = '{"excludedPaths":["Private"],}';
		adapter.files.set(PATH, broken);
		const read = await readSettingsFile(loadDataFrom(adapter), adapter, PATH, () => NOW);
		expect(read).toMatchObject({ kind: "corrupt", backup: ".obsidian/plugins/synx/data.corrupt-2026-12-05T10-00-00-000Z.json" });
		expect(adapter.files.get(PATH)).toBe(broken);
		expect(adapter.files.get(".obsidian/plugins/synx/data.corrupt-2026-12-05T10-00-00-000Z.json")).toBe(broken);
	});

	it("still reports a broken file when the backup cannot be written", async () => {
		const adapter = new FakeAdapter();
		adapter.files.set(PATH, "{oops");
		adapter.failWrites = true;
		expect(await readSettingsFile(loadDataFrom(adapter), adapter, PATH)).toMatchObject({ kind: "corrupt", backup: null });
	});

	it("treats an empty file (a write cut short) as broken: the settings it held are gone", async () => {
		const adapter = new FakeAdapter();
		adapter.files.set(PATH, "  ");
		expect(await readSettingsFile(loadDataFrom(adapter), adapter, PATH)).toEqual({ kind: "corrupt", error: "the file is empty", backup: null });
	});

	it("treats a file that does not hold an object as broken", async () => {
		const adapter = new FakeAdapter();
		adapter.files.set(PATH, "42");
		expect(await readSettingsFile(() => Promise.resolve(undefined), adapter, PATH)).toMatchObject({ kind: "corrupt", error: "it does not hold settings" });
	});

	it("reports a read error as a broken file, not a first start", async () => {
		const adapter = new FakeAdapter();
		adapter.files.set(PATH, "{}");
		const read = await readSettingsFile(() => Promise.reject(new Error("EIO")), adapter, PATH);
		// The file reads fine the second time: it is used.
		expect(read).toEqual({ kind: "ok", data: {} });
		const gone = new FakeAdapter();
		expect(await readSettingsFile(() => Promise.reject(new Error("EIO")), gone, PATH)).toEqual({ kind: "corrupt", error: "EIO", backup: null });
	});
});

describe("corruptBackupPath", () => {
	it("keeps the folder and extension and avoids characters Windows forbids", () => {
		expect(corruptBackupPath("a/data.json", NOW)).toBe("a/data.corrupt-2026-12-05T10-00-00-000Z.json");
		expect(corruptBackupPath("a.b/data", NOW)).toBe("a.b/data.corrupt-2026-12-05T10-00-00-000Z");
	});
});

describe("settingsProblemMessage", () => {
	it("names the backup and the way out", () => {
		const message = settingsProblemMessage({ kind: "corrupt", error: "Unexpected token", backup: "x/data.corrupt-1.json" }, "startup");
		expect(message).toContain("data.corrupt-1.json");
		expect(message).toContain("reset the settings");
	});

	it("says what sync does: waits at startup, goes on with the settings in use while running", () => {
		const read = { kind: "corrupt", error: "Unexpected token", backup: null } as const;
		expect(settingsProblemMessage(read, "startup")).toContain("Sync waits");
		const running = settingsProblemMessage(read, "running");
		expect(running).toContain("Sync goes on with the settings in use");
		expect(running).toContain("cannot be saved");
		expect(running).not.toContain("paused");
	});
});
