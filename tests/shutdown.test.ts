import { describe, expect, it } from "vitest";
import { registerShutdown, shutdownRegistry } from "../src/app/shutdown";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("shutdown registry", () => {
	it("is one registry per window", () => {
		const holder: Record<string, unknown> = {};
		expect(shutdownRegistry(holder)).toBe(shutdownRegistry(holder));
	});

	it("an instance that stopped at once does not hide one still syncing", async () => {
		const registry = shutdownRegistry({});
		// Instance A is unloaded in the middle of a long transfer.
		const a = deferred();
		void registerShutdown(registry, "Vault", a.promise);
		// Instance B loads, waits for A, and is unloaded before it ever started: its stop settles at once.
		void registerShutdown(registry, "Vault", Promise.resolve());
		// Instance C loads: it must still wait for A.
		const entry = registry.get("Vault");
		expect(entry).toBeDefined();
		let cStarts = false;
		void entry?.then(() => (cStarts = true));
		await flush();
		expect(cStarts).toBe(false);
		a.resolve();
		await flush();
		expect(cStarts).toBe(true);
		// Nothing is left behind once every instance has stopped.
		expect(registry.has("Vault")).toBe(false);
	});

	it("settles also when a stop failed, and leaves a later entry in place", async () => {
		const registry = shutdownRegistry({});
		const first = deferred();
		const one = registerShutdown(registry, "Vault", first.promise.then(() => Promise.reject(new Error("dispose failed"))));
		const later = deferred();
		const two = registerShutdown(registry, "Vault", later.promise);
		first.resolve();
		await expect(one).resolves.toBeUndefined();
		expect(registry.get("Vault")).toBe(two);
		later.resolve();
		await two;
		expect(registry.has("Vault")).toBe(false);
	});

	it("keeps vaults apart", async () => {
		const registry = shutdownRegistry({});
		const a = deferred();
		void registerShutdown(registry, "A", a.promise);
		await registerShutdown(registry, "B", Promise.resolve());
		expect(registry.has("B")).toBe(false);
		expect(registry.has("A")).toBe(true);
		a.resolve();
	});
});
