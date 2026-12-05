import type { App } from "obsidian";
import { describe, expect, it } from "vitest";
import { RefreshTokenStore, getInstallId, secretIdFor } from "../src/obsidian/secrets";

class MemoryStorage {
	readonly items = new Map<string, string>();
	getItem(key: string): string | null {
		return this.items.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.items.set(key, value);
	}
	removeItem(key: string): void {
		this.items.delete(key);
	}
}

class FakeSecrets {
	readonly secrets = new Map<string, string>();
	setSecret(id: string, secret: string): void {
		if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid id ${id}`);
		this.secrets.set(id, secret);
	}
	getSecret(id: string): string | null {
		return this.secrets.get(id) ?? null;
	}
}

interface FakeAppOptions {
	name?: string;
	appId?: string;
	/** Obsidian 1.8.7+: vault-specific storage. */
	vaultStorage?: Map<string, unknown>;
	secrets?: FakeSecrets;
}

function fakeApp(options: FakeAppOptions = {}): App {
	const app: Record<string, unknown> = { vault: { getName: () => options.name ?? "Notes" } };
	if (options.appId !== undefined) app.appId = options.appId;
	const store = options.vaultStorage;
	if (store) {
		app.loadLocalStorage = (key: string): unknown => store.get(key) ?? null;
		// Obsidian clears the entry for null.
		app.saveLocalStorage = (key: string, value: unknown): void => void (value === null ? store.delete(key) : store.set(key, value));
	}
	if (options.secrets) app.secretStorage = options.secrets;
	return app as unknown as App;
}

const ID = "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90";

describe("getInstallId", () => {
	it("creates an id once and returns it afterwards (Obsidian 1.8.7+)", () => {
		const vaultStorage = new Map<string, unknown>();
		const local = new MemoryStorage();
		const app = fakeApp({ vaultStorage });
		const first = getInstallId(app, local);
		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect(getInstallId(app, local)).toBe(first);
		expect(local.items.size).toBe(0);
	});

	it("keeps the id of an older Obsidian after updating past 1.8.7", () => {
		const local = new MemoryStorage();
		// Before 1.8.7: our own localStorage key.
		const before = getInstallId(fakeApp({ appId: "abc123" }), local);
		const vaultStorage = new Map<string, unknown>();
		const after = getInstallId(fakeApp({ appId: "abc123", vaultStorage }), local);
		expect(after).toBe(before);
		// Copied over, so the old key is no longer needed.
		expect(vaultStorage.get("synx-install-id")).toBe(before);
	});

	it("still finds ids that earlier builds keyed by the vault name", () => {
		const local = new MemoryStorage();
		local.setItem("synx-install-id:Notes", ID);
		expect(getInstallId(fakeApp({ vaultStorage: new Map() }), local)).toBe(ID);
		// Without the new API it moves to the vault's own id, which two vaults never share.
		const old = new MemoryStorage();
		old.setItem("synx-install-id:Notes", ID);
		expect(getInstallId(fakeApp({ appId: "vault1" }), old)).toBe(ID);
		expect(old.getItem("synx-install-id:vault1")).toBe(ID);
	});

	it("gives vaults with the same name their own id when Obsidian exposes the vault id", () => {
		const local = new MemoryStorage();
		const a = getInstallId(fakeApp({ appId: "vault1" }), local);
		const b = getInstallId(fakeApp({ appId: "vault2" }), local);
		expect(a).not.toBe(b);
	});

	it("ignores values that are not ids", () => {
		const vaultStorage = new Map<string, unknown>([["synx-install-id", 42]]);
		const local = new MemoryStorage();
		local.setItem("synx-install-id:Notes", "short");
		const id = getInstallId(fakeApp({ vaultStorage }), local);
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect(vaultStorage.get("synx-install-id")).toBe(id);
	});

	it("survives storage that throws", () => {
		const broken = {
			getItem(): string | null {
				throw new Error("denied");
			},
			setItem(): void {
				throw new Error("denied");
			},
		};
		expect(getInstallId(fakeApp(), broken)).toMatch(/^[0-9a-f-]{36}$/);
	});
});

describe("secretIdFor", () => {
	it("derives a SecretStorage id from the install id", () => {
		expect(secretIdFor(ID)).toBe(`synx-${ID}`);
	});

	it.each([
		["Upper-Case", "synx-upper-case"],
		["a_b c", "synx-a-b-c"],
		["--x--", "synx-x"],
		["", "synx-default"],
		["!!!", "synx-default"],
	])("keeps %j within SecretStorage's alphabet", (installId, expected) => {
		expect(secretIdFor(installId)).toBe(expected);
		expect(expected).toMatch(/^[a-z0-9-]+$/);
	});

	it("differs between installs, so a copied vault does not share the sign-in", () => {
		expect(secretIdFor("install-a")).not.toBe(secretIdFor("install-b"));
	});
});

describe("RefreshTokenStore", () => {
	const SECRET_ID = secretIdFor(ID);
	const KEY = `synx-token:${SECRET_ID}`;

	function store(options: { secrets?: FakeSecrets; vaultStorage?: Map<string, unknown>; local?: MemoryStorage | null } = {}) {
		const local = options.local === undefined ? new MemoryStorage() : options.local;
		const app = fakeApp({
			...(options.secrets ? { secrets: options.secrets } : {}),
			...(options.vaultStorage ? { vaultStorage: options.vaultStorage } : {}),
		});
		return { tokens: new RefreshTokenStore(app, SECRET_ID, local), local };
	}

	it("keeps the token in SecretStorage when Obsidian has it (1.11.4+)", () => {
		const secrets = new FakeSecrets();
		const vaultStorage = new Map<string, unknown>();
		const { tokens, local } = store({ secrets, vaultStorage });
		tokens.set("tok");
		expect(tokens.get()).toBe("tok");
		expect(secrets.getSecret(SECRET_ID)).toBe("tok");
		expect(vaultStorage.size).toBe(0);
		expect(local?.items.size).toBe(0);
		expect(tokens.kind).toBe("secret-storage");
		expect(tokens.secure).toBe(true);
	});

	it("uses Obsidian's per-vault storage without SecretStorage (1.8.7+), never data.json", () => {
		const vaultStorage = new Map<string, unknown>();
		const { tokens, local } = store({ vaultStorage });
		tokens.set("tok");
		expect(tokens.get()).toBe("tok");
		expect(vaultStorage.get(KEY)).toBe("tok");
		expect(local?.items.size).toBe(0);
		expect(tokens.kind).toBe("app-storage");
		expect(tokens.secure).toBe(false);
	});

	it("uses localStorage under a key of this install on older Obsidian", () => {
		const { tokens, local } = store();
		tokens.set("tok");
		expect(tokens.get()).toBe("tok");
		expect(local?.getItem(KEY)).toBe("tok");
		expect(tokens.kind).toBe("local-storage");
	});

	it("keeps a fresh sign-in for the session when nothing can store it", () => {
		const { tokens } = store({ local: null });
		tokens.set("tok");
		expect(tokens.get()).toBe("tok");
		expect(tokens.kind).toBe("memory");
		tokens.set("");
		expect(tokens.get()).toBe("");
	});

	it("falls back to the next place when the best one fails, reads it back from there, and leaves no other copy", () => {
		const secrets = new FakeSecrets();
		secrets.setSecret = () => {
			throw new Error("locked");
		};
		const vaultStorage = new Map<string, unknown>();
		const { tokens, local } = store({ secrets, vaultStorage });
		local?.setItem(KEY, "stale");
		tokens.set("tok");
		expect(vaultStorage.get(KEY)).toBe("tok");
		expect(local?.getItem(KEY)).toBeNull();
		// SecretStorage answers (with nothing): the token is still found where it went.
		expect(tokens.get()).toBe("tok");
		expect(tokens.kind).toBe("app-storage");
		expect(tokens.secure).toBe(false);
		// After a restart too, and the move up does not erase it.
		const again = new RefreshTokenStore(fakeApp({ secrets, vaultStorage }), SECRET_ID, local);
		expect(again.migrate("")).toBe(false);
		expect(again.get()).toBe("tok");
		expect(vaultStorage.get(KEY)).toBe("tok");
	});

	it("keeps a token across restarts when SecretStorage throws on every call", () => {
		const broken = {
			getSecret: (): string | null => {
				throw new Error("keyring unavailable");
			},
			setSecret: (): void => {
				throw new Error("keyring unavailable");
			},
		} as unknown as FakeSecrets;
		const vaultStorage = new Map<string, unknown>();
		const local = new MemoryStorage();
		const first = store({ secrets: broken, vaultStorage, local }).tokens;
		first.set("refresh-1");
		expect(first.get()).toBe("refresh-1");
		expect(first.kind).toBe("app-storage");
		const second = store({ secrets: broken, vaultStorage, local }).tokens;
		second.migrate("");
		expect(second.get()).toBe("refresh-1");
		second.set("");
		expect(second.get()).toBe("");
		expect(vaultStorage.has(KEY)).toBe(false);
	});

	it("signing out removes every copy", () => {
		const secrets = new FakeSecrets();
		const vaultStorage = new Map<string, unknown>([[KEY, "older"]]);
		const { tokens } = store({ secrets, vaultStorage });
		tokens.set("tok");
		expect(vaultStorage.has(KEY)).toBe(false);
		tokens.set("");
		expect(tokens.get()).toBe("");
		expect(secrets.getSecret(SECRET_ID)).toBe("");
	});

	it("signing out deletes the secret where Obsidian can, and makes no empty entries where there was none", () => {
		const secrets = new FakeSecrets() as FakeSecrets & { deleteSecret(id: string): void };
		secrets.deleteSecret = (id) => void secrets.secrets.delete(id);
		const { tokens } = store({ secrets });
		tokens.set("");
		expect(secrets.secrets.has(SECRET_ID)).toBe(false);
		tokens.set("tok");
		tokens.set("");
		expect(secrets.secrets.has(SECRET_ID)).toBe(false);
		expect(tokens.get()).toBe("");
		// Without deleteSecret, an absent entry is not created by signing out.
		const plain = new FakeSecrets();
		store({ secrets: plain }).tokens.set("");
		expect(plain.secrets.size).toBe(0);
	});

	it("a sign-out holds for the session when an old copy cannot be removed", () => {
		const vaultStorage = new Map<string, unknown>([[KEY, "old"]]);
		const app = fakeApp({ vaultStorage });
		(app as unknown as { saveLocalStorage: () => void }).saveLocalStorage = () => {
			throw new Error("read-only");
		};
		const tokens = new RefreshTokenStore(app, SECRET_ID, null);
		expect(tokens.get()).toBe("old");
		tokens.set("");
		expect(tokens.get()).toBe("");
	});

	it("moves a data.json token into the best storage", () => {
		const secrets = new FakeSecrets();
		const { tokens } = store({ secrets });
		expect(tokens.migrate("  old \n")).toBe(true);
		expect(tokens.get()).toBe("old");
		// Nothing left to move.
		expect(tokens.migrate("")).toBe(false);
	});

	it("keeps the token it already has over a stale data.json copy (which is still dropped)", () => {
		const secrets = new FakeSecrets();
		secrets.setSecret(SECRET_ID, "current");
		const { tokens } = store({ secrets });
		expect(tokens.migrate("stale")).toBe(true);
		expect(tokens.get()).toBe("current");
	});

	it("moves a token up after Obsidian was updated (local storage → per-vault storage → SecretStorage)", () => {
		const local = new MemoryStorage();
		local.setItem(KEY, "from-local");
		const vaultStorage = new Map<string, unknown>();
		const secrets = new FakeSecrets();
		const { tokens } = store({ secrets, vaultStorage, local });
		expect(tokens.migrate("")).toBe(true);
		expect(secrets.getSecret(SECRET_ID)).toBe("from-local");
		expect(local.getItem(KEY)).toBeNull();
		expect(vaultStorage.has(KEY)).toBe(false);
		expect(tokens.kind).toBe("secret-storage");
	});

	it("prefers the copy in the better place and drops the stale lower one", () => {
		const local = new MemoryStorage();
		local.setItem(KEY, "stale");
		const vaultStorage = new Map<string, unknown>([[KEY, "current"]]);
		const { tokens } = store({ vaultStorage, local });
		expect(tokens.get()).toBe("current");
		expect(tokens.migrate("")).toBe(true);
		expect(tokens.get()).toBe("current");
		expect(local.getItem(KEY)).toBeNull();
	});

	it("keeps vaults apart: another install's token is not this one's", () => {
		const vaultStorage = new Map<string, unknown>();
		const app = fakeApp({ vaultStorage });
		const local = new MemoryStorage();
		new RefreshTokenStore(app, secretIdFor("install-a"), local).set("a");
		expect(new RefreshTokenStore(app, secretIdFor("install-b"), local).get()).toBe("");
	});
});
