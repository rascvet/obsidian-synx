/** How long a request without its own `timeoutMs` is waited for. */
export const DEFAULT_TIMEOUT_MS = 60_000;

export interface HttpRequest {
	url: string;
	method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	contentType?: string;
	/** Give up waiting after this many ms (default `DEFAULT_TIMEOUT_MS`; the underlying request cannot be aborted). */
	timeoutMs?: number;
}

export interface HttpResponse {
	status: number;
	/** Header names are lower-cased. */
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
	text(): string;
}

/**
 * Minimal HTTP abstraction. Implementations must NOT throw for HTTP error
 * statuses; they throw `SyncError("network" | "timeout")` only when no response
 * was received. A timeout error carries `settled` (the abandoned request is
 * over) and `budgetMs` (how long it was waited for).
 */
export interface HttpClient {
	request(request: HttpRequest): Promise<HttpResponse>;
}

export function lowerCaseKeys(headers: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
	return out;
}

export function isOk(status: number): boolean {
	return status >= 200 && status < 300;
}

const decoder = new TextDecoder();

export function decodeText(buffer: ArrayBuffer): string {
	return decoder.decode(buffer);
}

/** The body as text, or "" when it cannot be read as text: only error messages use it, and they must not throw. */
export function safeText(res: { text(): string }): string {
	try {
		return res.text();
	} catch {
		return "";
	}
}

export function parseJson<T>(response: HttpResponse, operation: string): T {
	try {
		return JSON.parse(response.text()) as T;
	} catch (error) {
		throw new Error(`${operation}: response is not valid JSON`, { cause: error });
	}
}
