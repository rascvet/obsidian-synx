/**
 * Instances of this plugin that are still stopping, by vault. A reloaded
 * plugin waits for the previous instance to finish its cycle and save state
 * before it loads the state itself (PLAN A18). The registry lives on the
 * window, which outlives every instance of the plugin.
 */
export type ShutdownRegistry = Map<string, Promise<void>>;

const SHUTDOWN_KEY = "__synxShutdown";

export function shutdownRegistry(holder: Record<string, unknown> = window as unknown as Record<string, unknown>): ShutdownRegistry {
	const existing = holder[SHUTDOWN_KEY];
	if (existing instanceof Map) return existing as ShutdownRegistry;
	const created: ShutdownRegistry = new Map<string, Promise<void>>();
	holder[SHUTDOWN_KEY] = created;
	return created;
}

/**
 * Records that an instance is stopping (`own` settles once it has). The
 * entry is chained onto the one already there, never put in its place: an
 * instance unloaded before it started (its stop settles at once) must not
 * hide one that is still finishing a cycle, or the next instance would start
 * syncing next to it. The entry settles once every instance before it has
 * stopped, and removes itself unless a later instance chained onto it.
 */
export function registerShutdown(registry: ShutdownRegistry, key: string, own: Promise<void>): Promise<void> {
	const previous = registry.get(key);
	const stopping: Promise<void> = Promise.allSettled([previous, own]).then(() => {
		if (registry.get(key) === stopping) registry.delete(key);
	});
	registry.set(key, stopping);
	return stopping;
}
