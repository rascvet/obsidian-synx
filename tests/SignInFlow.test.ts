import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignInFlow, signInMessage, type SignInFlowDeps } from "../src/app/SignInFlow";
import type { DeviceCode, DeviceSignInResult } from "../src/auth/google";
import { SyncError } from "../src/net/errors";
import { Logger } from "../src/util/logger";

/** A promise with its resolve/reject at hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function code(n: number): DeviceCode {
	return { deviceCode: `device-${n}`, userCode: `CODE-${n}`, verificationUrl: "https://www.google.com/device", expiresAt: 1e13, intervalMs: 5000 };
}

/** Spread in: the result stays valid whether or not it carries the access token (the flow never reads it). */
const ACCESS = { token: { accessToken: "ya29.x", expiresAt: 1e13 } };
const granted = (refreshToken: string): DeviceSignInResult => ({ status: "granted", refreshToken, ...ACCESS });

/** OAuth whose every call is answered by the test. */
class FakeOAuth {
	readonly starts: ReturnType<typeof deferred<DeviceCode>>[] = [];
	readonly waits: { code: DeviceCode; isCancelled: () => boolean; answer: ReturnType<typeof deferred<DeviceSignInResult>> }[] = [];
	readonly revoked: string[] = [];
	revokeResult: boolean | void = undefined;

	startDeviceSignIn(): Promise<DeviceCode> {
		const d = deferred<DeviceCode>();
		this.starts.push(d);
		return d.promise;
	}

	waitForDeviceSignIn(code: DeviceCode, isCancelled: () => boolean): Promise<DeviceSignInResult> {
		const answer = deferred<DeviceSignInResult>();
		this.waits.push({ code, isCancelled, answer });
		return answer.promise;
	}

	revoke(token: string): Promise<boolean | void> {
		this.revoked.push(token);
		return Promise.resolve(this.revokeResult);
	}
}

function setup(): { flow: SignInFlow; oauth: FakeOAuth; tokens: string[]; changes: () => number; unload: () => void; current: () => string } {
	const oauth = new FakeOAuth();
	const tokens: string[] = [];
	let token = "";
	let changes = 0;
	let unloaded = false;
	const deps: SignInFlowDeps = {
		oauth,
		replaceToken: (value) => {
			tokens.push(value);
			token = value;
			return Promise.resolve();
		},
		currentToken: () => token,
		isUnloaded: () => unloaded,
		logger: new Logger("test"),
		onChange: () => void changes++,
	};
	return {
		flow: new SignInFlow(deps),
		oauth,
		tokens,
		changes: () => changes,
		unload: () => (unloaded = true),
		current: () => token,
	};
}

beforeEach(() => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SignInFlow", () => {
	it("shows the code, then stores the token once the user confirmed it", async () => {
		const { flow, oauth, tokens } = setup();
		const started = flow.start();
		expect(flow.state()).toEqual({ phase: "starting" });
		oauth.starts[0]?.resolve(code(1));
		await started;
		expect(flow.state()).toMatchObject({ phase: "code", userCode: "CODE-1" });
		oauth.waits[0]?.answer.resolve(granted("1//new"));
		await flush();
		expect(tokens).toEqual(["1//new"]);
		expect(flow.state()).toEqual({ phase: "idle", error: null });
	});

	it("stops showing the code once the sign-in is stored, while sync still switches over to it", async () => {
		const oauth = new FakeOAuth();
		const switched = deferred<void>();
		let stored = "";
		const flow = new SignInFlow({
			oauth,
			replaceToken: (value) => {
				stored = value;
				return switched.promise;
			},
			currentToken: () => stored,
			isUnloaded: () => false,
			logger: new Logger("test"),
			onChange: () => undefined,
		});
		const started = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await started;
		oauth.waits[0]?.answer.resolve(granted("1//new"));
		await flush();
		// A cycle is still running: the session has not switched yet, but the sign-in is done.
		expect(stored).toBe("1//new");
		expect(flow.state()).toEqual({ phase: "idle", error: null });
		switched.resolve();
		await flush();
		expect(flow.state()).toEqual({ phase: "idle", error: null });
	});

	it("joins a start whose code is still on its way instead of starting a second one", async () => {
		const { flow, oauth } = setup();
		const first = flow.start();
		const second = flow.start();
		expect(oauth.starts).toHaveLength(1);
		oauth.starts[0]?.resolve(code(1));
		await Promise.all([first, second]);
		expect(oauth.waits).toHaveLength(1);
		expect(flow.state()).toMatchObject({ phase: "code", userCode: "CODE-1" });
	});

	it("replaces a shown code with a fresh one, and the old poller stops", async () => {
		const { flow, oauth, tokens } = setup();
		const first = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await first;
		const second = flow.start();
		oauth.starts[1]?.resolve(code(2));
		await second;
		expect(oauth.waits[0]?.isCancelled()).toBe(true);
		expect(oauth.waits[1]?.isCancelled()).toBe(false);
		// The old code confirmed after all: its token is not used.
		oauth.waits[0]?.answer.resolve(granted("1//stale"));
		await flush();
		expect(tokens).toEqual([]);
		expect(flow.state()).toMatchObject({ phase: "code", userCode: "CODE-2" });
	});

	it("cancelling before the code arrives means no poller and no error", async () => {
		const { flow, oauth } = setup();
		const started = flow.start();
		flow.cancel();
		expect(flow.state()).toEqual({ phase: "idle", error: null });
		oauth.starts[0]?.resolve(code(1));
		await started;
		expect(oauth.waits).toHaveLength(0);
		expect(flow.state()).toEqual({ phase: "idle", error: null });
	});

	it("an attempt that was replaced leaves no stale error behind when its code expires", async () => {
		const { flow, oauth } = setup();
		const first = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await first;
		const second = flow.start();
		oauth.starts[1]?.resolve(code(2));
		await second;
		oauth.waits[0]?.answer.reject(new SyncError("auth", "The code expired before it was confirmed. Start again."));
		await flush();
		expect(flow.state()).toMatchObject({ phase: "code", userCode: "CODE-2" });
	});

	it("reports why the current attempt failed", async () => {
		const { flow, oauth } = setup();
		const started = flow.start();
		oauth.starts[0]?.reject(new SyncError("network", "offline"));
		await started;
		expect(flow.state()).toEqual({ phase: "idle", error: "Could not reach Google. Check your connection and try again." });
		// The next start clears it.
		void flow.start();
		expect(flow.state()).toEqual({ phase: "starting" });
	});

	it("never polls or stores a token once the plugin is unloaded", async () => {
		const { flow, oauth, tokens, unload } = setup();
		const started = flow.start();
		unload();
		oauth.starts[0]?.resolve(code(1));
		await started;
		expect(oauth.waits).toHaveLength(0);
		expect(tokens).toEqual([]);
	});

	it("signs out on this device only: nothing is revoked at Google", async () => {
		const { flow, oauth, tokens } = setup();
		await flow.signOut();
		expect(tokens).toEqual([""]);
		expect(oauth.revoked).toEqual([]);
	});

	it("signing out stops a running sign-in", async () => {
		const { flow, oauth } = setup();
		const started = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await started;
		await flow.signOut();
		expect(oauth.waits[0]?.isCancelled()).toBe(true);
		expect(flow.state()).toEqual({ phase: "idle", error: null });
	});

	it("disconnecting withdraws the access at Google, then forgets the sign-in here", async () => {
		const { flow, oauth, tokens } = setup();
		const started = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await started;
		oauth.waits[0]?.answer.resolve(granted("1//tok"));
		await flush();
		expect(await flow.disconnect()).toEqual({ ok: true });
		expect(oauth.revoked).toEqual(["1//tok"]);
		expect(tokens).toEqual(["1//tok", ""]);
	});

	it("keeps the sign-in when Google refused to withdraw the access", async () => {
		const { flow, oauth, current } = setup();
		const started = flow.start();
		oauth.starts[0]?.resolve(code(1));
		await started;
		oauth.waits[0]?.answer.resolve(granted("1//tok"));
		await flush();
		oauth.revokeResult = false;
		const result = await flow.disconnect();
		expect(result.ok).toBe(false);
		expect(current()).toBe("1//tok");
	});

	it("notifies the UI of every state change", async () => {
		const { flow, oauth, changes } = setup();
		const started = flow.start();
		expect(changes()).toBe(1);
		oauth.starts[0]?.resolve(code(1));
		await started;
		expect(changes()).toBe(2);
		flow.cancel();
		expect(changes()).toBe(3);
		// Nothing running: nothing to report.
		flow.cancel();
		expect(changes()).toBe(3);
	});
});

describe("signInMessage", () => {
	it("explains connection and build problems in plain words", () => {
		expect(signInMessage(new SyncError("timeout", "x"))).toContain("Could not reach Google");
		expect(signInMessage(new SyncError("config", "x"))).toContain("not set up correctly");
		expect(signInMessage(new SyncError("auth", "Access to Google Drive was not allowed."))).toBe("Access to Google Drive was not allowed.");
	});
});
