import type { App } from "obsidian";

interface SecretStorageLike {
	setSecret(id: string, secret: string): void;
	getSecret(id: string): string | null;
	/** Not in the public API (1.11.4 has none): used when a later Obsidian offers it, feature-detected. */
	deleteSecret?(id: string): void;
}

/** Vault-specific values in Obsidian's local storage (1.8.7+), outside the vault folder. */
interface AppStorageLike {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

export interface KeyValueStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem?(key: string): void;
}

function secretStorage(app: App): SecretStorageLike | null {
	const storage = (app as { secretStorage?: Partial<SecretStorageLike> }).secretStorage;
	return storage && typeof storage.getSecret === "function" && typeof storage.setSecret === "function"
		? (storage as SecretStorageLike)
		: null;
}

function appStorage(app: App): AppStorageLike | null {
	const api = app as Partial<AppStorageLike>;
	return typeof api.loadLocalStorage === "function" && typeof api.saveLocalStorage === "function" ? app : null;
}

/** The webview's localStorage, or null where it cannot be reached. */
function browserStorage(): KeyValueStorage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/**
 * The SecretStorage id of this install's sign-in. Derived from the install id,
 * which lives outside the vault: a copy of the vault opened on the same
 * device gets its own id, so signing in or out there leaves this vault alone
 * (SecretStorage is shared by every vault on the device). SecretStorage
 * accepts lowercase letters, digits and dashes only.
 */
export function secretIdFor(installId: string): string {
	const safe = installId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	return `synx-${safe || "default"}`;
}

/** Where a sign-in is kept on this device, best first. */
export type TokenStorageKind = "secret-storage" | "app-storage" | "local-storage" | "memory";

interface Backend {
	readonly kind: Exclude<TokenStorageKind, "memory">;
	read(): string;
	/** Stores `value`; an empty value removes the entry. */
	write(value: string): void;
}

/** A place that holds a token right now. */
interface Copy {
	backend: Backend;
	value: string;
}

/**
 * Where a refresh token lives: Obsidian's SecretStorage (1.11.4+), else
 * Obsidian's per-vault local storage (1.8.7+), else the webview's
 * localStorage under a key of this install. All three are on this device and
 * outside the vault folder, so a token never ends up in data.json, where vault
 * backups and sync tools would copy it.
 *
 * The token is read from the first place that holds one, not from the first
 * place that exists: when the best place refuses writes (or reads), `set`
 * falls back to the next one, and the token must be found there again, also
 * after a restart. `set` therefore removes every other copy, above and below.
 */
export class RefreshTokenStore {
	private readonly backends: Backend[] = [];
	/**
	 * Overrides the stored copies for this session: a sign-in no place accepted,
	 * or a sign-out that could not remove an old copy somewhere.
	 */
	private memory: string | null = null;

	constructor(app: App, id: string, storage: KeyValueStorage | null = browserStorage()) {
		const key = `synx-token:${id}`;
		const secrets = secretStorage(app);
		if (secrets) {
			this.backends.push({
				kind: "secret-storage",
				read: () => secrets.getSecret(id) ?? "",
				write: (value) => {
					// Signing out removes the entry where Obsidian allows it, instead of leaving an
					// empty "synx-…" secret in its list.
					if (!value && typeof secrets.deleteSecret === "function") secrets.deleteSecret(id);
					else secrets.setSecret(id, value);
				},
			});
		}
		const perVault = appStorage(app);
		if (perVault) {
			this.backends.push({
				kind: "app-storage",
				read: () => {
					const value = perVault.loadLocalStorage.call(app, key);
					return typeof value === "string" ? value : "";
				},
				write: (value) => perVault.saveLocalStorage.call(app, key, value || null),
			});
		}
		if (storage) {
			this.backends.push({
				kind: "local-storage",
				read: () => storage.getItem(key) ?? "",
				write: (value) => {
					if (value) storage.setItem(key, value);
					else if (storage.removeItem) storage.removeItem(key);
					else storage.setItem(key, "");
				},
			});
		}
	}

	/**
	 * Where the token is kept now: the place that holds it, or (signed out)
	 * the place a sign-in would go first.
	 */
	get kind(): TokenStorageKind {
		if (this.memory !== null) return "memory";
		return this.first()?.backend.kind ?? this.backends[0]?.kind ?? "memory";
	}

	/** True when the token is in Obsidian's secret storage. */
	get secure(): boolean {
		return this.kind === "secret-storage";
	}

	get(): string {
		if (this.memory !== null) return this.memory;
		return this.first()?.value ?? "";
	}

	/**
	 * Stores the token in the best place that accepts it (and reads it back)
	 * and removes every other copy, so `get` finds this one. "" removes them all.
	 */
	set(token: string): void {
		this.memory = null;
		let stored = false;
		for (const backend of this.backends) {
			if (token && !stored && this.tryWrite(backend, token)) {
				stored = true;
				continue;
			}
			this.tryClear(backend);
		}
		// A sign-in nothing persisted, or an old copy that could not be removed: what this
		// session uses is still what was asked for (a fresh sign-in is not lost, a sign-out holds).
		if ((this.first()?.value ?? "") !== token) this.memory = token;
	}

	/**
	 * Moves a token kept in a worse place into the best one: in a lower storage
	 * (Obsidian was updated since it was stored) or in data.json (`fromDataJson`,
	 * where the old plugin and earlier versions kept it). The copy found first
	 * wins over the others, and it is never erased by the move: when the best
	 * place still refuses it, it stays where it is. Returns true when there was
	 * anything to move: the caller then saves data.json without it.
	 */
	migrate(fromDataJson: string): boolean {
		const legacy = fromDataJson.trim();
		const before = this.copies();
		const current = before[0]?.value ?? legacy;
		if (!current) return false;
		// Already in the best place, alone: nothing to do.
		if (!legacy && before.length === 1 && before[0]?.backend === this.backends[0]) return false;
		this.set(current);
		const after = this.copies();
		const same = after.length === before.length && after.every((copy, i) => copy.backend === before[i]?.backend && copy.value === before[i]?.value);
		return legacy !== "" || !same;
	}

	/** Every place that holds a token, best first; places that cannot be read are skipped. */
	private copies(): Copy[] {
		const found: Copy[] = [];
		for (const backend of this.backends) {
			const value = this.read(backend);
			if (value) found.push({ backend, value });
		}
		return found;
	}

	/** The first place that holds a token (what `get` returns); read on every status change, so it stops there. */
	private first(): Copy | null {
		for (const backend of this.backends) {
			const value = this.read(backend);
			if (value) return { backend, value };
		}
		return null;
	}

	private read(backend: Backend): string {
		try {
			return backend.read();
		} catch {
			// Unreadable: `set` cannot have kept the token there either.
			return "";
		}
	}

	/** True when `backend` took the token and gives it back. */
	private tryWrite(backend: Backend, token: string): boolean {
		try {
			backend.write(token);
			return backend.read() === token;
		} catch {
			return false;
		}
	}

	/** Removes a copy, if there is one (no empty entries are made where there was none). */
	private tryClear(backend: Backend): void {
		try {
			if (backend.read()) backend.write("");
		} catch {
			// Unreadable or read-only: `get` skips a place it cannot read.
		}
	}
}

const INSTALL_ID_KEY = "synx-install-id";

const isInstallId = (value: unknown): value is string => typeof value === "string" && value.length >= 16;

/**
 * A random id for this device + vault, kept in app storage outside the vault:
 * copying the vault (with its plugin folder) to another device does not copy it.
 *
 * Obsidian 1.8.7+ keeps vault-specific values through `loadLocalStorage`;
 * older versions get a `localStorage` key of our own. Both places are read
 * before a new id is made, so updating Obsidian past 1.8.7 keeps the id (a
 * new id resets the sync state).
 */
export function getInstallId(app: App, storage: KeyValueStorage = window.localStorage): string {
	const api = app as {
		appId?: unknown;
		loadLocalStorage?: (key: string) => unknown;
		saveLocalStorage?: (key: string, value: unknown) => void;
	};
	const modern = typeof api.loadLocalStorage === "function" && typeof api.saveLocalStorage === "function";
	// Keyed by the vault's own id where Obsidian exposes it (two vaults can share a name).
	const ownKeys = [
		...(typeof api.appId === "string" && api.appId ? [`${INSTALL_ID_KEY}:${api.appId}`] : []),
		`${INSTALL_ID_KEY}:${app.vault.getName()}`,
	];
	const save = (id: string): void => {
		try {
			if (modern) api.saveLocalStorage?.call(app, INSTALL_ID_KEY, id);
			else storage.setItem(ownKeys[0] ?? INSTALL_ID_KEY, id);
		} catch {
			// Not persisted: the next start makes a new id, which only costs a safe first sync.
		}
	};

	const stored = modern ? api.loadLocalStorage?.call(app, INSTALL_ID_KEY) : null;
	if (isInstallId(stored)) return stored;
	for (const key of ownKeys) {
		let found: string | null = null;
		try {
			found = storage.getItem(key);
		} catch {
			// Storage unavailable: a new id follows.
		}
		if (!isInstallId(found)) continue;
		if (modern || key !== ownKeys[0]) save(found);
		return found;
	}
	const id = crypto.randomUUID();
	save(id);
	return id;
}
