export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Runs `worker` over `items` with at most `limit` in flight. Never rejects:
 * every item gets a settled result in input order.
 */
export async function mapPool<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const results: PromiseSettledResult<R>[] = new Array<PromiseSettledResult<R>>(items.length);
	let next = 0;
	const run = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			const item = items[index] as T;
			try {
				results[index] = { status: "fulfilled", value: await worker(item, index) };
			} catch (reason) {
				results[index] = { status: "rejected", reason };
			}
		}
	};
	const runners: Promise<void>[] = [];
	for (let i = 0; i < Math.max(1, Math.min(limit, items.length)); i++) runners.push(run());
	await Promise.all(runners);
	return results;
}

/** Exponential backoff with full jitter. attempt starts at 0. */
export function backoffDelay(
	attempt: number,
	baseMs: number,
	maxMs: number,
	random: () => number = Math.random,
): number {
	const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
	return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Rejects with `onTimeout()` if `promise` does not settle within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = window.setTimeout(() => reject(onTimeout()), ms);
		promise.then(
			(value) => {
				window.clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				window.clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}
