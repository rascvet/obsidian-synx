import { describe, expect, it } from "vitest";
import { TokenProvider, type FreshToken } from "../src/auth/TokenProvider";
import { SyncError } from "../src/net/errors";
import { Logger } from "../src/util/logger";

// ------------------------------------------------------------------ helpers

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MARGIN = 5 * MINUTE;
const DEFAULT_LIFETIME = 50 * MINUTE;
const START = Date.parse("2026-06-01T10:00:00.000Z");

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => undefined;
	let reject: (error: unknown) => void = () => undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** One scripted answer of the refresher: a token, an error, or a pending promise the test settles. */
type Answer = FreshToken | Error | Deferred<FreshToken>;

interface Setup {
	provider: TokenProvider;
	logger: Logger;
	clock: { now: number };
	/** Refresh tokens the refresher was called with, in order. */
	calls: string[];
	answer: (...answers: Answer[]) => void;
	setRefreshToken: (value: string) => void;
}

function setup(initial = "1//refresh-token-A"): Setup {
	const logger = new Logger("test");
	const clock = { now: START };
	const calls: string[] = [];
	const script: Answer[] = [];
	let refreshToken = initial;
	const provider = new TokenProvider({
		getRefreshToken: () => refreshToken,
		refresh: (token) => {
			calls.push(token);
			const next = script.shift();
			if (next === undefined) return Promise.reject(new Error(`Unscripted refresh with ${token}`));
			if (next instanceof Error) return Promise.reject(next);
			if ("promise" in next) return next.promise;
			return Promise.resolve(next);
		},
		logger,
		now: () => clock.now,
	});
	return {
		provider,
		logger,
		clock,
		calls,
		answer: (...answers) => script.push(...answers),
		setRefreshToken: (value) => {
			refreshToken = value;
		},
	};
}

/** Lets pending promise callbacks run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

/**
 * Refreshes once with `expiresAt`, then checks that the token is cached right
 * before `refreshAt` and refreshed exactly at that moment.
 */
async function expectRefreshAt(expiresAt: number | undefined, refreshAt: number): Promise<void> {
	const { provider, clock, calls, answer } = setup();
	answer({ accessToken: "first", ...(expiresAt !== undefined ? { expiresAt } : {}) }, { accessToken: "second" });

	expect(await provider.getToken()).toBe("first");
	clock.now = refreshAt - 1;
	expect(await provider.getToken()).toBe("first");
	expect(calls).toHaveLength(1);

	clock.now = refreshAt;
	expect(await provider.getToken()).toBe("second");
	expect(calls).toHaveLength(2);
}

// ------------------------------------------------------------------ tests

describe("TokenProvider refresh", () => {
	it("passes the trimmed refresh token to the refresher and returns the access token", async () => {
		const { provider, calls, answer } = setup("  1//refresh-token-A \n");
		answer({ accessToken: "ya29.token-1", expiresAt: START + HOUR });
		await expect(provider.getToken()).resolves.toBe("ya29.token-1");
		expect(calls).toEqual(["1//refresh-token-A"]);
	});

	it("registers the access token for log redaction", async () => {
		const { provider, logger, answer } = setup();
		answer({ accessToken: "plainAccessToken123", expiresAt: START + HOUR });
		await provider.getToken();
		expect(logger.redact("token=plainAccessToken123")).toBe("token=[redacted]");
	});

	it("keeps only the last few access tokens as literal secrets (adv-quality#8)", async () => {
		const { provider, logger, clock, answer } = setup();
		for (let i = 1; i <= 6; i++) answer({ accessToken: `plainAccessToken-${i}`, expiresAt: clock.now + i * HOUR });
		for (let i = 1; i <= 6; i++) {
			expect(await provider.getToken()).toBe(`plainAccessToken-${i}`);
			provider.invalidate();
		}
		// Tokens 1 and 2 expired long ago; the last four are still redacted.
		expect(logger.redact("plainAccessToken-1 plainAccessToken-2")).toBe("plainAccessToken-1 plainAccessToken-2");
		expect(logger.redact("plainAccessToken-3 plainAccessToken-6")).toBe("[redacted] [redacted]");
	});

	it("without a refresh token fails with auth and never calls the refresher", async () => {
		for (const value of ["", " \t "]) {
			const { provider, calls } = setup(value);
			await expect(provider.getToken()).rejects.toMatchObject({ kind: "auth", message: "Not signed in" });
			expect(calls).toEqual([]);
		}
	});

	it("an empty access token from the refresher is an auth error and is not cached", async () => {
		const { provider, calls, answer } = setup();
		answer({ accessToken: "" }, { accessToken: "good", expiresAt: START + HOUR });
		await expect(provider.getToken()).rejects.toMatchObject({ kind: "auth" });
		await expect(provider.getToken()).resolves.toBe("good");
		expect(calls).toHaveLength(2);
	});

	it("passes refresher errors through unchanged and caches nothing", async () => {
		const { provider, calls, answer } = setup();
		const failure = new SyncError("server", "token endpoint down", { status: 503 });
		answer(failure, { accessToken: "after", expiresAt: START + HOUR });
		await expect(provider.getToken()).rejects.toBe(failure);
		await expect(provider.getToken()).resolves.toBe("after");
		expect(calls).toHaveLength(2);
	});
});

describe("TokenProvider caching and single flight", () => {
	it("concurrent getToken calls share one refresh", async () => {
		const { provider, calls, answer } = setup();
		const pending = deferred<FreshToken>();
		answer(pending);

		const results = [provider.getToken(), provider.getToken(), provider.getToken()];
		await flush();
		expect(calls).toHaveLength(1);
		pending.resolve({ accessToken: "shared", expiresAt: START + HOUR });

		expect(await Promise.all(results)).toEqual(["shared", "shared", "shared"]);
		expect(calls).toHaveLength(1);
	});

	it("concurrent callers share a failure, and the next call tries again", async () => {
		const { provider, calls, answer } = setup();
		answer(new SyncError("network", "offline"), { accessToken: "recovered", expiresAt: START + HOUR });

		const results = await Promise.allSettled([provider.getToken(), provider.getToken()]);
		expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
		expect(calls).toHaveLength(1);

		await expect(provider.getToken()).resolves.toBe("recovered");
		expect(calls).toHaveLength(2);
	});

	it("caches a one-hour token until 5 minutes before it expires", async () => {
		await expectRefreshAt(START + HOUR, START + HOUR - MARGIN);
	});

	it("uses 50 minutes when the issuer gives no expiry", async () => {
		await expectRefreshAt(undefined, START + DEFAULT_LIFETIME - MARGIN);
	});

	it("does not refresh on every call when a token lives only a few minutes", async () => {
		// 3 min lifetime: the 5 min margin would cover all of it, so half the lifetime is used.
		await expectRefreshAt(START + 3 * MINUTE, START + 1.5 * MINUTE);
	});

	it.each([
		["NaN", NaN],
		["Infinity", Infinity],
		["in the past", START - HOUR],
		["now", START],
		["exactly 1 minute ahead", START + MINUTE],
		["more than 24 hours ahead", START + 24 * HOUR + 1],
	])("replaces an implausible expiry (%s) with 50 minutes", async (_label, expiresAt) => {
		await expectRefreshAt(expiresAt, START + DEFAULT_LIFETIME - MARGIN);
	});

	it("accepts the edges of the plausible window", async () => {
		await expectRefreshAt(START + 24 * HOUR, START + 24 * HOUR - MARGIN);
		const justOverAMinute = START + MINUTE + 1000;
		await expectRefreshAt(justOverAMinute, justOverAMinute - (MINUTE + 1000) / 2);
	});

	it("invalidate forces a refresh even when the cached token is still valid", async () => {
		const { provider, calls, answer } = setup();
		answer({ accessToken: "one", expiresAt: START + HOUR }, { accessToken: "two", expiresAt: START + HOUR });
		expect(await provider.getToken()).toBe("one");
		expect(await provider.getToken()).toBe("one");

		provider.invalidate();

		expect(await provider.getToken()).toBe("two");
		expect(calls).toHaveLength(2);
	});
});

describe("TokenProvider invalidate during a refresh in flight", () => {
	it("a refresh started before invalidate never fills the cache or reaches a caller", async () => {
		const { provider, calls, answer, setRefreshToken } = setup("1//account-A");
		const stale = deferred<FreshToken>();
		answer(stale, { accessToken: "token-B", expiresAt: START + HOUR });

		const before = provider.getToken();
		await flush();
		expect(calls).toEqual(["1//account-A"]);

		// Another account signs in while A's refresh is still running.
		setRefreshToken("1//account-B");
		provider.invalidate();
		const after = provider.getToken();
		await flush();
		// The caller after invalidate does not wait for (or receive) A's refresh.
		expect(calls).toEqual(["1//account-A", "1//account-B"]);

		stale.resolve({ accessToken: "token-A", expiresAt: START + HOUR });
		expect(await before).toBe("token-B");
		expect(await after).toBe("token-B");

		// The cache holds B's token: no more refreshes.
		expect(await provider.getToken()).toBe("token-B");
		expect(calls).toHaveLength(2);
	});

	it("A's refresh finishing after B's does not overwrite B's token", async () => {
		const { provider, calls, answer, setRefreshToken } = setup("1//account-A");
		const stale = deferred<FreshToken>();
		answer(stale, { accessToken: "token-B", expiresAt: START + HOUR });

		const before = provider.getToken();
		await flush();
		setRefreshToken("1//account-B");
		provider.invalidate();
		expect(await provider.getToken()).toBe("token-B");

		stale.resolve({ accessToken: "token-A", expiresAt: START + 2 * HOUR });
		expect(await before).toBe("token-B");
		expect(await provider.getToken()).toBe("token-B");
		expect(calls).toHaveLength(2);
	});

	it("signing out during a refresh fails every caller with auth instead of handing out the old token", async () => {
		const { provider, answer, setRefreshToken } = setup("1//account-A");
		const stale = deferred<FreshToken>();
		answer(stale);

		const before = provider.getToken();
		await flush();
		setRefreshToken("");
		provider.invalidate();
		const after = provider.getToken();

		stale.resolve({ accessToken: "token-A", expiresAt: START + HOUR });
		await expect(before).rejects.toMatchObject({ kind: "auth" });
		await expect(after).rejects.toMatchObject({ kind: "auth" });
		await expect(provider.getToken()).rejects.toMatchObject({ kind: "auth" });
	});

	it("a stale refresh that fails does not fail anyone: the old account's errors are irrelevant now", async () => {
		const { provider, calls, answer, setRefreshToken } = setup("1//account-A");
		const stale = deferred<FreshToken>();
		answer(stale, { accessToken: "token-B", expiresAt: START + HOUR });

		const before = provider.getToken();
		await flush();
		setRefreshToken("1//account-B");
		provider.invalidate();
		const after = provider.getToken();
		await expect(after).resolves.toBe("token-B");

		// A's token was revoked: an auth error here would show "Sign in again" right after signing in.
		stale.reject(new SyncError("auth", "invalid_grant"));
		await expect(before).resolves.toBe("token-B");
		expect(await provider.getToken()).toBe("token-B");
		expect(calls).toEqual(["1//account-A", "1//account-B"]);
	});

	it("a failure of the current credentials still reaches every caller", async () => {
		const { provider, answer } = setup();
		const pending = deferred<FreshToken>();
		answer(pending);
		const results = Promise.allSettled([provider.getToken(), provider.getToken()]);
		await flush();
		pending.reject(new SyncError("auth", "invalid_grant"));
		expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
	});

	it("gives up with a transient error when the credentials change on every refresh", async () => {
		const logger = new Logger("test");
		let calls = 0;
		const provider: TokenProvider = new TokenProvider({
			getRefreshToken: () => "1//token",
			refresh: () => {
				calls++;
				provider.invalidate();
				return Promise.resolve({ accessToken: `token-${calls}`, expiresAt: START + HOUR });
			},
			logger,
			now: () => START,
		});
		const error = await provider.getToken().catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(SyncError);
		expect((error as SyncError).kind).toBe("server");
		expect((error as SyncError).transient).toBe(true);
		expect(calls).toBe(11);
	});
});
