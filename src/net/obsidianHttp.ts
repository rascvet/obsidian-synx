import { requestUrl } from "obsidian";
import { withTimeout } from "../util/async";
import { SyncError, errorMessage } from "./errors";
import { DEFAULT_TIMEOUT_MS, decodeText, lowerCaseKeys, type HttpClient, type HttpRequest, type HttpResponse } from "./http";

/** HttpClient over Obsidian's `requestUrl` (no CORS restrictions, works on mobile). */
export class ObsidianHttpClient implements HttpClient {
	async request(req: HttpRequest): Promise<HttpResponse> {
		const host = safeHost(req.url);
		const budgetMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const pending = requestUrl({
			url: req.url,
			method: req.method ?? "GET",
			...(req.headers ? { headers: req.headers } : {}),
			...(req.body !== undefined ? { body: req.body } : {}),
			...(req.contentType ? { contentType: req.contentType } : {}),
			throw: false,
		});
		const settled = Promise.resolve(pending).then(
			() => undefined,
			() => undefined,
		);
		let res;
		try {
			res = await withTimeout(Promise.resolve(pending), budgetMs, () => {
				const error = new SyncError("timeout", `${req.method ?? "GET"} ${host} timed out`);
				// requestUrl cannot be aborted: the request goes on, and whoever locks its
				// path needs to know when it is over and how long it was meant to take.
				error.settled = settled;
				error.budgetMs = budgetMs;
				return error;
			});
		} catch (error) {
			if (error instanceof SyncError) throw error;
			throw new SyncError("network", `${req.method ?? "GET"} ${host}: ${errorMessage(error)}`, { cause: error });
		}
		const buffer = res.arrayBuffer;
		return {
			status: res.status,
			headers: lowerCaseKeys(res.headers),
			arrayBuffer: buffer,
			text: () => decodeText(buffer),
		};
	}
}

function safeHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "invalid-url";
	}
}
