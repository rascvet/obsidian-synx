import { requestUrl } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import {
	DriveClient,
	FILE_FIELDS,
	ID_EXISTS_REASON,
	SIMPLE_UPLOAD_LIMIT,
	transferTimeout,
	type DriveFile,
	type DriveRevision,
} from "../src/drive/DriveClient";
import { FOLDER_MIME } from "../src/drive/mime";
import { quote } from "../src/drive/query";
import { CANCELLED_REASON, SCOPE_REASON, SyncError, isCancelled } from "../src/net/errors";
import type { HttpClient, HttpRequest, HttpResponse } from "../src/net/http";
import { ObsidianHttpClient } from "../src/net/obsidianHttp";
import { Logger } from "../src/util/logger";

// Only ObsidianHttpClient talks to Obsidian; its tests script requestUrl.
vi.mock("obsidian", () => ({ requestUrl: vi.fn() }));

// ------------------------------------------------------------------ fake HTTP

type Step = HttpResponse | Error | ((request: HttpRequest) => HttpResponse | Promise<HttpResponse>);

/** Replays a script of canned responses (or thrown errors) and records every request. */
class ScriptedHttp implements HttpClient {
	readonly requests: HttpRequest[] = [];
	private readonly script: Step[] = [];

	push(...steps: Step[]): this {
		this.script.push(...steps);
		return this;
	}

	get remaining(): number {
		return this.script.length;
	}

	request(request: HttpRequest): Promise<HttpResponse> {
		this.requests.push(request);
		const step = this.script.shift();
		if (step === undefined) {
			return Promise.reject(new Error(`Unscripted request: ${request.method ?? "GET"} ${request.url}`));
		}
		if (step instanceof Error) return Promise.reject(step);
		if (typeof step === "function") return Promise.resolve(step(request));
		return Promise.resolve(step);
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buffer).set(bytes);
	return buffer;
}

function respond(status: number, body: unknown = {}, headers: Record<string, string> = {}): HttpResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return { status, headers, arrayBuffer: toArrayBuffer(encoder.encode(text)), text: () => text };
}

function driveError(status: number, reason: string, headers: Record<string, string> = {}): HttpResponse {
	return respond(status, { error: { code: status, message: reason, errors: [{ reason, message: reason }] } }, headers);
}

function at<T>(list: readonly T[], index: number): T {
	const item = list[index];
	if (item === undefined) throw new Error(`No item at index ${index} (length ${list.length})`);
	return item;
}

function params(request: HttpRequest): URLSearchParams {
	return new URL(request.url).searchParams;
}

function pathOf(request: HttpRequest): string {
	return new URL(request.url).pathname;
}

function bodyText(request: HttpRequest): string {
	if (request.body === undefined) return "";
	return typeof request.body === "string" ? request.body : decoder.decode(request.body);
}

function file(id: string, extra: Partial<DriveFile> = {}): DriveFile {
	return { id, name: `${id}.md`, mimeType: "text/markdown", md5Checksum: "0".repeat(32), size: "1", ...extra };
}

// ------------------------------------------------------------------ setup

interface Setup {
	drive: DriveClient;
	http: ScriptedHttp;
	delays: number[];
	invalidateToken: ReturnType<typeof vi.fn>;
}

function setup(options: { maxRetries?: number; random?: number; isCancelled?: () => boolean } = {}): Setup {
	const http = new ScriptedHttp();
	const delays: number[] = [];
	let tokenVersion = 1;
	const invalidateToken = vi.fn(() => {
		tokenVersion++;
	});
	const drive = new DriveClient({
		http,
		getToken: () => Promise.resolve(`tok-${tokenVersion}`),
		invalidateToken,
		logger: new Logger("test"),
		sleep: (ms) => {
			delays.push(ms);
			return Promise.resolve();
		},
		// Deterministic backoff: ceiling * 0.75 by default.
		random: () => options.random ?? 0.5,
		...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
		...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
	});
	return { drive, http, delays, invalidateToken };
}

/** A client-side timeout whose abandoned request settles when the test says so. */
function abandoned(): { error: SyncError; finish: () => void } {
	let finish: () => void = () => undefined;
	const error = new SyncError("timeout", "request timed out");
	error.settled = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { error, finish };
}

const bytes = (...values: number[]): ArrayBuffer => toArrayBuffer(Uint8Array.from(values));

// ------------------------------------------------------------------ tests

describe("quote", () => {
	it("wraps in single quotes and escapes quotes and backslashes", () => {
		expect(quote("plain")).toBe("'plain'");
		expect(quote("It's")).toBe("'It\\'s'");
		expect(quote("a\\b")).toBe("'a\\\\b'");
		// Backslash first, then quote: "\'" must not turn into an unescaped quote.
		expect(quote("\\'")).toBe("'\\\\\\''");
		expect(quote("")).toBe("''");
	});
});

describe("DriveClient listing", () => {
	it("listFolder follows nextPageToken and asks for nextPageToken + incompleteSearch", async () => {
		const { drive, http } = setup();
		http.push(
			respond(200, { files: [file("a"), file("b")], nextPageToken: "page-2" }),
			respond(200, { files: [file("c")], nextPageToken: "page-3" }),
			respond(200, { files: [] }),
		);

		const files = await drive.listFolder("folder-1");

		expect(files.map((f) => f.id)).toEqual(["a", "b", "c"]);
		expect(http.requests).toHaveLength(3);
		const first = at(http.requests, 0);
		expect(pathOf(first)).toBe("/drive/v3/files");
		expect(first.method ?? "GET").toBe("GET");
		expect(first.headers?.Authorization).toBe("Bearer tok-1");
		expect(params(first).get("q")).toBe("'folder-1' in parents and trashed = false");
		expect(params(first).has("pageToken")).toBe(false);
		const fields = params(first).get("fields") ?? "";
		expect(fields).toContain("nextPageToken");
		expect(fields).toContain("incompleteSearch");
		expect(fields).toContain(`files(${FILE_FIELDS})`);
		expect(params(at(http.requests, 1)).get("pageToken")).toBe("page-2");
		expect(params(at(http.requests, 2)).get("pageToken")).toBe("page-3");
	});

	it("treats a page without files as empty", async () => {
		const { drive, http } = setup();
		http.push(respond(200, {}));
		await expect(drive.listFolder("f")).resolves.toEqual([]);
	});

	it("throws when Drive reports incompleteSearch, even with files on the page", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { files: [file("a")], incompleteSearch: true }));
		await expect(drive.listFolder("f")).rejects.toMatchObject({ kind: "server" });
	});

	it("throws on incompleteSearch on a later page instead of returning a partial list", async () => {
		const { drive, http } = setup();
		http.push(
			respond(200, { files: [file("a")], nextPageToken: "p2" }),
			respond(200, { files: [file("b")], incompleteSearch: true }),
		);
		await expect(drive.listFolder("f")).rejects.toBeInstanceOf(SyncError);
	});

	it("findFolders escapes quotes and backslashes in names and ids", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { files: [{ id: "x", name: "It's a \\ test" }] }));

		await drive.findFolders("It's a \\ test", "par'ent");

		const q = params(at(http.requests, 0)).get("q");
		expect(q).toBe(
			`mimeType = '${FOLDER_MIME}' and name = 'It\\'s a \\\\ test' and trashed = false and 'par\\'ent' in parents`,
		);
		expect(params(at(http.requests, 0)).get("orderBy")).toBe("createdTime");
		const fields = params(at(http.requests, 0)).get("fields") ?? "";
		expect(fields).toContain("nextPageToken");
		expect(fields).toContain("incompleteSearch");
	});

	it("findFolders without a parent searches anywhere", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { files: [] }));
		await drive.findFolders("obsidian", null);
		expect(params(at(http.requests, 0)).get("q")).toBe(
			`mimeType = '${FOLDER_MIME}' and name = 'obsidian' and trashed = false`,
		);
	});

	it("listChanges follows nextPageToken until newStartPageToken", async () => {
		const { drive, http } = setup();
		http.push(
			respond(200, { changes: [{ fileId: "a", removed: true }], nextPageToken: "c2" }),
			respond(200, { nextPageToken: "c3" }),
			respond(200, { changes: [{ fileId: "b", file: file("b") }], newStartPageToken: "next-start" }),
		);

		const result = await drive.listChanges("start");

		expect(result.newStartPageToken).toBe("next-start");
		expect(result.changes.map((c) => c.fileId)).toEqual(["a", "b"]);
		expect(http.requests.map((r) => params(r).get("pageToken"))).toEqual(["start", "c2", "c3"]);
		const first = params(at(http.requests, 0));
		expect(first.get("includeRemoved")).toBe("true");
		expect(first.get("fields")).toContain("newStartPageToken");
		expect(first.get("fields")).toContain("nextPageToken");
		expect(first.get("fields")).toContain(`file(${FILE_FIELDS})`);
	});

	it("listChanges throws when a page has neither token", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { changes: [] }));
		await expect(drive.listChanges("start")).rejects.toMatchObject({ kind: "server" });
	});

	it("listChanges surfaces an expired token as a 410 client error (no retries)", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(410, "deleted"));
		await expect(drive.listChanges("old")).rejects.toMatchObject({ kind: "client", status: 410 });
		expect(http.requests).toHaveLength(1);
		expect(delays).toEqual([]);
	});

	it("getStartPageToken returns the token and rejects a response without one", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { startPageToken: "42" }), respond(200, {}));
		await expect(drive.getStartPageToken()).resolves.toBe("42");
		await expect(drive.getStartPageToken()).rejects.toMatchObject({ kind: "server" });
	});
});

describe("DriveClient metadata calls", () => {
	it("getFile returns the file, or null on 404 without retrying", async () => {
		const { drive, http, delays } = setup();
		http.push(respond(200, file("abc")), driveError(404, "notFound"));

		await expect(drive.getFile("abc")).resolves.toMatchObject({ id: "abc" });
		await expect(drive.getFile("gone")).resolves.toBeNull();

		expect(http.requests).toHaveLength(2);
		expect(pathOf(at(http.requests, 0))).toBe("/drive/v3/files/abc");
		expect(params(at(http.requests, 0)).get("fields")).toBe(FILE_FIELDS);
		expect(delays).toEqual([]);
	});

	it("getFile URL-encodes the id", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("a/b")));
		await drive.getFile("a/b");
		expect(at(http.requests, 0).url).toContain("/files/a%2Fb?");
	});

	it("about returns the user and requires permissionId", async () => {
		const { drive, http } = setup();
		http.push(
			respond(200, { user: { permissionId: "perm-1", displayName: "Ann", emailAddress: "ann@example.com" } }),
			respond(200, { user: { displayName: "No Id" } }),
			respond(200, {}),
		);
		await expect(drive.about()).resolves.toEqual({
			permissionId: "perm-1",
			displayName: "Ann",
			emailAddress: "ann@example.com",
		});
		await expect(drive.about()).rejects.toMatchObject({ kind: "server" });
		await expect(drive.about()).rejects.toMatchObject({ kind: "server" });
		expect(params(at(http.requests, 0)).get("fields")).toContain("permissionId");
	});

	it("createFolder posts JSON metadata with the folder MIME type and parent", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { id: "new", name: "vault" }));
		await drive.createFolder("vault", "root-folder");
		const request = at(http.requests, 0);
		expect(request.method).toBe("POST");
		expect(request.contentType).toBe("application/json");
		expect(JSON.parse(bodyText(request))).toEqual({ name: "vault", mimeType: FOLDER_MIME, parents: ["root-folder"] });
	});

	it("trash PATCHes trashed=true and accepts 404 as success", async () => {
		const { drive, http, delays } = setup();
		http.push(respond(200, { id: "a", trashed: true }), driveError(404, "notFound"));

		await expect(drive.trash("a")).resolves.toBeUndefined();
		await expect(drive.trash("missing")).resolves.toBeUndefined();

		for (const request of http.requests) {
			expect(request.method).toBe("PATCH");
			expect(request.contentType).toBe("application/json");
			expect(JSON.parse(bodyText(request))).toEqual({ trashed: true });
		}
		expect(pathOf(at(http.requests, 1))).toBe("/drive/v3/files/missing");
		expect(delays).toEqual([]);
	});

	it("untrash PATCHes trashed=false", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("a", { trashed: false })));
		await expect(drive.untrash("a")).resolves.toMatchObject({ id: "a" });
		const request = at(http.requests, 0);
		expect(request.method).toBe("PATCH");
		expect(pathOf(request)).toBe("/drive/v3/files/a");
		expect(JSON.parse(bodyText(request))).toEqual({ trashed: false });
	});

	it("rename PATCHes only the name", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("a", { name: "new/name.md" })));
		await drive.rename("a", "new/name.md");
		const request = at(http.requests, 0);
		expect(request.method).toBe("PATCH");
		expect(JSON.parse(bodyText(request))).toEqual({ name: "new/name.md" });
	});

	it("download returns the raw bytes with alt=media", async () => {
		const { drive, http } = setup();
		const content = bytes(0, 1, 2, 255);
		http.push({ status: 200, headers: {}, arrayBuffer: content, text: () => "" });
		const result = await drive.download("a", 4);
		expect(result).toBe(content);
		expect(params(at(http.requests, 0)).get("alt")).toBe("media");
		expect(at(http.requests, 0).timeoutMs).toBeGreaterThanOrEqual(60_000);
	});
});

describe("DriveClient uploads", () => {
	const multipartPattern = (boundary: string): RegExp =>
		new RegExp(
			`^--${boundary}\\r\\nContent-Type: application/json; charset=UTF-8\\r\\n\\r\\n(.*)\\r\\n--${boundary}\\r\\nContent-Type: text/markdown\\r\\n\\r\\n$`,
			"s",
		);

	it("createFile uses a single multipart request for small files", async () => {
		const { drive, http } = setup();
		const media = bytes(0x23, 0x20, 0x48, 0x69, 0x0a, 0x00, 0xff, 0x80);
		http.push(respond(200, file("new-id", { name: "notes/a.md" })));

		const created = await drive.createFile("notes/a.md", "vault-folder", media, "text/markdown");

		expect(created.id).toBe("new-id");
		expect(http.requests).toHaveLength(1);
		const request = at(http.requests, 0);
		expect(request.method).toBe("POST");
		expect(pathOf(request)).toBe("/upload/drive/v3/files");
		expect(params(request).get("uploadType")).toBe("multipart");
		expect(params(request).get("fields")).toBe(FILE_FIELDS);
		expect(request.headers?.Authorization).toBe("Bearer tok-1");

		const boundary = /^multipart\/related; boundary=(\S+)$/.exec(request.contentType ?? "")?.[1];
		expect(boundary).toMatch(/^[\w]+$/);
		if (!boundary) return;

		expect(request.body).toBeInstanceOf(ArrayBuffer);
		const body = new Uint8Array(request.body as ArrayBuffer);
		const tail = encoder.encode(`\r\n--${boundary}--`);
		const mediaStart = body.length - tail.length - media.byteLength;
		expect(Array.from(body.slice(body.length - tail.length))).toEqual(Array.from(tail));
		expect(Array.from(body.slice(mediaStart, body.length - tail.length))).toEqual(Array.from(new Uint8Array(media)));

		const head = decoder.decode(body.slice(0, mediaStart));
		const match = multipartPattern(boundary).exec(head);
		expect(match).not.toBeNull();
		expect(JSON.parse(match?.[1] ?? "null")).toEqual({
			name: "notes/a.md",
			parents: ["vault-folder"],
			mimeType: "text/markdown",
		});
	});

	it("createFile uses multipart at exactly the 5 MiB limit", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("x")));
		await drive.createFile("big.md", "p", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT), "text/markdown");
		expect(http.requests).toHaveLength(1);
		expect(params(at(http.requests, 0)).get("uploadType")).toBe("multipart");
	});

	it("createFile uploads an empty file with multipart", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("x", { size: "0" })));
		await drive.createFile("empty.md", "p", new ArrayBuffer(0), "text/markdown");
		expect(params(at(http.requests, 0)).get("uploadType")).toBe("multipart");
	});

	it("createFile above 5 MiB starts a resumable session and PUTs to the location header", async () => {
		const { drive, http } = setup();
		const size = SIMPLE_UPLOAD_LIMIT + 1;
		const data = new ArrayBuffer(size);
		const session = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SESSION";
		http.push(respond(200, "", { location: session }), respond(200, file("big", { size: String(size) })));

		const created = await drive.createFile("big.pdf", "vault-folder", data, "application/pdf");

		expect(created.id).toBe("big");
		expect(http.requests).toHaveLength(2);
		const start = at(http.requests, 0);
		expect(start.method).toBe("POST");
		expect(pathOf(start)).toBe("/upload/drive/v3/files");
		expect(params(start).get("uploadType")).toBe("resumable");
		expect(start.contentType).toBe("application/json; charset=UTF-8");
		expect(start.headers?.["X-Upload-Content-Type"]).toBe("application/pdf");
		expect(start.headers?.["X-Upload-Content-Length"]).toBe(String(size));
		expect(start.headers?.Authorization).toBe("Bearer tok-1");
		expect(JSON.parse(bodyText(start))).toEqual({
			name: "big.pdf",
			parents: ["vault-folder"],
			mimeType: "application/pdf",
		});

		const upload = at(http.requests, 1);
		expect(upload.method).toBe("PUT");
		expect(upload.url).toBe(session);
		expect(upload.contentType).toBe("application/pdf");
		expect(upload.body).toBe(data);
	});

	it("resumable upload fails cleanly when the session URL is missing", async () => {
		const { drive, http } = setup();
		// The HttpClient contract lower-cases header names; DriveClient reads only "location".
		http.push(respond(200, "", {}));
		await expect(
			drive.createFile("big.bin", "p", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1), "application/octet-stream"),
		).rejects.toMatchObject({ kind: "server" });
		expect(http.requests).toHaveLength(1);
	});

	it("updateFile sends a media PATCH for small files", async () => {
		const { drive, http } = setup();
		const data = bytes(1, 2, 3);
		http.push(respond(200, file("id-1")));

		await drive.updateFile("id-1", data, "text/markdown");

		const request = at(http.requests, 0);
		expect(request.method).toBe("PATCH");
		expect(pathOf(request)).toBe("/upload/drive/v3/files/id-1");
		expect(params(request).get("uploadType")).toBe("media");
		expect(params(request).get("fields")).toBe(FILE_FIELDS);
		expect(request.contentType).toBe("text/markdown");
		expect(request.body).toBe(data);
	});

	it("updateFile sends an emptied file as multipart, never as a zero-length media body (PLAN §9)", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("id-1", { size: "0" })));

		await drive.updateFile("id-1", new ArrayBuffer(0), "text/markdown");

		expect(http.requests).toHaveLength(1);
		const request = at(http.requests, 0);
		expect(request.method).toBe("PATCH");
		expect(pathOf(request)).toBe("/upload/drive/v3/files/id-1");
		expect(params(request).get("uploadType")).toBe("multipart");
		expect(params(request).get("fields")).toBe(FILE_FIELDS);
		const boundary = /^multipart\/related; boundary=(\S+)$/.exec(request.contentType ?? "")?.[1];
		expect(boundary).toBeDefined();
		expect(request.body).toBeInstanceOf(ArrayBuffer);
		expect((request.body as ArrayBuffer).byteLength).toBeGreaterThan(0);
		// Metadata part `{}` (content only), then an empty media part.
		expect(bodyText(request)).toBe(
			`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{}\r\n` +
				`--${boundary}\r\nContent-Type: text/markdown\r\n\r\n\r\n--${boundary}--`,
		);
	});

	it("updateFile retries the empty multipart PATCH like any update", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(503, "backendError"), respond(200, file("id-1", { size: "0" })));
		await drive.updateFile("id-1", new ArrayBuffer(0), "text/markdown");
		expect(delays).toEqual([750]);
		expect(bodyText(at(http.requests, 1))).toContain("{}");
	});

	it("updateFile above 5 MiB uses a resumable PATCH session without metadata", async () => {
		const { drive, http } = setup();
		const data = new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 10);
		http.push(respond(200, "", { location: "https://upload.example/session-2" }), respond(200, file("id-1")));

		await drive.updateFile("id-1", data, "video/mp4");

		const start = at(http.requests, 0);
		expect(start.method).toBe("PATCH");
		expect(pathOf(start)).toBe("/upload/drive/v3/files/id-1");
		expect(params(start).get("uploadType")).toBe("resumable");
		expect(start.headers?.["X-Upload-Content-Type"]).toBe("video/mp4");
		expect(start.headers?.["X-Upload-Content-Length"]).toBe(String(SIMPLE_UPLOAD_LIMIT + 10));
		expect(JSON.parse(bodyText(start))).toEqual({});
		const upload = at(http.requests, 1);
		expect(upload.method).toBe("PUT");
		expect(upload.url).toBe("https://upload.example/session-2");
		expect(upload.body).toBe(data);
	});
});

describe("DriveClient retries", () => {
	it("retries 429 even for a non-idempotent createFile", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(429, "rateLimitExceeded"), respond(200, file("created")));

		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).resolves.toMatchObject({ id: "created" });

		expect(http.requests).toHaveLength(2);
		expect(bodyText(at(http.requests, 1))).toBe(bodyText(at(http.requests, 0)));
		expect(delays).toEqual([750]);
	});

	it("retries 403 userRateLimitExceeded for createFile", async () => {
		const { drive, http } = setup();
		http.push(driveError(403, "userRateLimitExceeded"), respond(200, file("created")));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).resolves.toMatchObject({ id: "created" });
		expect(http.requests).toHaveLength(2);
	});

	it("does not retry 5xx for a non-idempotent createFile", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(503, "backendError"), respond(200, file("never")));

		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).rejects.toMatchObject({
			kind: "server",
			status: 503,
		});
		expect(http.requests).toHaveLength(1);
		expect(delays).toEqual([]);
	});

	it("does not retry a network failure for createFile or createFolder", async () => {
		const { drive, http } = setup();
		http.push(new SyncError("network", "offline"), new SyncError("timeout", "slow"));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).rejects.toMatchObject({ kind: "network" });
		await expect(drive.createFolder("f", null)).rejects.toMatchObject({ kind: "timeout" });
		expect(http.requests).toHaveLength(2);
	});

	it("retries 5xx and network errors for idempotent calls with exponential backoff", async () => {
		const { drive, http, delays } = setup();
		http.push(
			driveError(500, "backendError"),
			new SyncError("network", "connection reset"),
			driveError(502, "badGateway"),
			respond(200, file("a")),
		);

		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });

		expect(http.requests).toHaveLength(4);
		// random() = 0.5 -> 0.75 * min(32 s, 1 s * 2^attempt)
		expect(delays).toEqual([750, 1500, 3000]);
	});

	it("caps a single backoff at 32 s", async () => {
		// random() = 0 -> half the ceiling: 0.5 * min(32 s, 1 s * 2^attempt).
		const { drive, http, delays } = setup({ maxRetries: 7, random: 0 });
		for (let i = 0; i < 7; i++) http.push(driveError(503, "backendError"));
		http.push(respond(200, file("a")));
		await drive.getFile("a");
		expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 16_000]);
	});

	it("stops retrying once the backoff of one call would pass 60 s and throws for the scheduler to retry", async () => {
		const { drive, http, delays } = setup({ maxRetries: 8 });
		for (let i = 0; i < 8; i++) http.push(driveError(503, "backendError"));
		http.push(respond(200, file("a")));
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "server" });
		// 750 + 1500 + 3000 + 6000 + 12000 + 24000 = 47.25 s; another 24 s would pass 60 s.
		expect(delays).toEqual([750, 1500, 3000, 6000, 12_000, 24_000]);
		expect(http.requests).toHaveLength(7);
	});

	it("respects Retry-After (seconds) instead of the backoff", async () => {
		const { drive, http, delays } = setup();
		http.push(
			driveError(429, "rateLimitExceeded", { "retry-after": "7" }),
			driveError(503, "backendError", { "retry-after": "2" }),
			respond(200, file("a")),
		);
		await drive.getFile("a");
		expect(delays).toEqual([7000, 2000]);
	});

	it("hands a long Retry-After to the caller instead of waiting inside the call", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(429, "rateLimitExceeded", { "retry-after": "3600" }), respond(200, file("a")));
		// SyncController waits Retry-After (capped at 5 min) and shows that it is waiting.
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "rate-limit", retryAfterMs: 300_000 });
		expect(delays).toEqual([]);
		expect(http.requests).toHaveLength(1);
	});

	it("waits a Retry-After of up to 60 s in total within the call", async () => {
		const { drive, http, delays } = setup();
		http.push(
			driveError(429, "rateLimitExceeded", { "retry-after": "30" }),
			driveError(429, "rateLimitExceeded", { "retry-after": "30" }),
			driveError(429, "rateLimitExceeded", { "retry-after": "1" }),
			respond(200, file("a")),
		);
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "rate-limit", retryAfterMs: 1000 });
		expect(delays).toEqual([30_000, 30_000]);
	});

	it("gives up after maxRetries retries and throws the last error", async () => {
		const { drive, http, delays } = setup({ maxRetries: 2 });
		http.push(driveError(503, "a"), driveError(503, "b"), driveError(500, "c"), respond(200, file("never")));

		await expect(drive.getFile("x")).rejects.toMatchObject({ kind: "server", status: 500, reason: "c" });

		expect(http.requests).toHaveLength(3);
		expect(delays).toHaveLength(2);
		expect(http.remaining).toBe(1);
	});

	it("defaults to 5 retries", async () => {
		const { drive, http } = setup();
		for (let i = 0; i < 10; i++) http.push(driveError(429, "rateLimitExceeded"));
		await expect(drive.getFile("x")).rejects.toMatchObject({ kind: "rate-limit" });
		expect(http.requests).toHaveLength(6);
	});

	it("maxRetries 0 means a single attempt", async () => {
		const { drive, http } = setup({ maxRetries: 0 });
		http.push(driveError(429, "rateLimitExceeded"), respond(200, file("a")));
		await expect(drive.getFile("x")).rejects.toMatchObject({ kind: "rate-limit" });
		expect(http.requests).toHaveLength(1);
	});

	it.each([
		[400, "badRequest", "client"],
		[403, "storageQuotaExceeded", "quota"],
		[403, "insufficientFilePermissions", "client"],
		[404, "notFound", "not-found"],
	])("does not retry %i %s (%s)", async (status, reason, kind) => {
		const { drive, http, delays } = setup();
		http.push(driveError(status, reason), respond(200, {}));
		await expect(drive.rename("a", "b.md")).rejects.toMatchObject({ kind, status });
		expect(http.requests).toHaveLength(1);
		expect(delays).toEqual([]);
	});

	it("rethrows non-SyncError exceptions from the HTTP layer without retrying", async () => {
		const { drive, http } = setup();
		http.push(new TypeError("bug"), respond(200, file("a")));
		await expect(drive.getFile("a")).rejects.toBeInstanceOf(TypeError);
		expect(http.requests).toHaveLength(1);
	});

	it("retries the resumable PUT on 5xx (same session URL)", async () => {
		const { drive, http, delays } = setup();
		http.push(
			respond(200, "", { location: "https://upload.example/s" }),
			driveError(503, "backendError"),
			respond(200, file("big")),
		);
		await drive.createFile("big.bin", "p", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1), "application/octet-stream");
		expect(http.requests.map((r) => `${r.method ?? "GET"} ${r.url.startsWith("https://upload.example/s") ? "session" : "start"}`)).toEqual([
			"POST start",
			"PUT session",
			"PUT session",
		]);
		expect(delays).toEqual([750]);
	});

	// A10: a timed-out mutating request is still running. Resending it lets the abandoned
	// one land after a later upload and roll the remote file back while the path is unlocked.
	it("does not resend a timed-out mutating request while the abandoned one may still land", async () => {
		const { drive, http } = setup();
		let abandonedDone = false;
		let retriedWhileInFlight = false;
		const timeout = new SyncError("timeout", "PATCH www.googleapis.com timed out");
		timeout.settled = new Promise<void>((resolve) => {
			setTimeout(() => {
				abandonedDone = true;
				resolve();
			}, 20);
		});
		http.push(timeout, () => {
			if (!abandonedDone) retriedWhileInFlight = true;
			return respond(200, file("id-1"));
		});

		let thrown: unknown;
		try {
			await drive.updateFile("id-1", bytes(1, 2, 3), "text/markdown");
		} catch (error) {
			thrown = error;
		}

		expect(retriedWhileInFlight).toBe(false);
		// The client gives up; the executor needs `settled` to lock the path.
		expect(thrown).toBe(timeout);
		expect((thrown as SyncError).settled).toBe(timeout.settled);
		expect(http.requests).toHaveLength(1);
	});
});

describe("DriveClient timeouts (A10)", () => {
	const SESSION = "https://upload.example/session";
	const big = (): ArrayBuffer => new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1);

	const operations: [string, (drive: DriveClient, http: ScriptedHttp) => Promise<unknown>][] = [
		["updateFile (media)", (drive) => drive.updateFile("id", bytes(1), "text/markdown")],
		["updateFile (empty, multipart)", (drive) => drive.updateFile("id", new ArrayBuffer(0), "text/markdown")],
		["createFile (multipart)", (drive) => drive.createFile("a.md", "p", bytes(1), "text/markdown")],
		["rename", (drive) => drive.rename("id", "b.md")],
		["trash", (drive) => drive.trash("id")],
		["untrash", (drive) => drive.untrash("id")],
		["createFolder", (drive) => drive.createFolder("f", null)],
		["download", (drive) => drive.download("id", 10)],
		["getFile", (drive) => drive.getFile("id")],
		["listFolder", (drive) => drive.listFolder("f")],
		[
			"resumable upload PUT",
			(drive, http) => {
				http.push(respond(200, "", { location: SESSION }));
				return drive.updateFile("id", big(), "video/mp4");
			},
		],
		["resumable start", (drive) => drive.createFile("big.bin", "p", big(), "application/octet-stream")],
		["createFile with an id", (drive) => drive.createFile("a.md", "p", bytes(1), "text/markdown", "fixed-id")],
		["listRevisions", (drive) => drive.listRevisions("id")],
		["downloadRevision", (drive) => drive.downloadRevision("id", "rev", 10)],
		["generateIds", (drive) => drive.generateIds(5)],
	];

	it.each(operations)("%s: a timeout is thrown at once with its settled handle", async (_name, run) => {
		const { drive, http, delays } = setup();
		const { error } = abandoned();
		// The resumable PUT case scripts its session start inside `run`, before this timeout.
		const started = run(drive, http);
		http.push(error, respond(200, file("never")));
		await expect(started).rejects.toBe(error);
		expect(error.settled).toBeDefined();
		expect(delays).toEqual([]);
		expect(http.remaining).toBe(1);
	});

	it("the settled handle on the thrown error resolves only when the abandoned request is over", async () => {
		const { drive, http } = setup();
		const { error, finish } = abandoned();
		http.push(error);
		const thrown: unknown = await drive.rename("id", "b.md").then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(thrown).toBeInstanceOf(SyncError);
		const settled = (thrown as SyncError).settled;
		expect(settled).toBeDefined();
		let done = false;
		void settled?.then(() => {
			done = true;
		});
		await Promise.resolve();
		expect(done).toBe(false);
		finish();
		await settled;
		expect(done).toBe(true);
	});

	it("a timeout after a retried 5xx is still thrown at once (the 5xx attempt is over)", async () => {
		const { drive, http, delays } = setup();
		const { error } = abandoned();
		http.push(driveError(503, "backendError"), error, respond(200, file("never")));
		await expect(drive.updateFile("id", bytes(1), "text/markdown")).rejects.toBe(error);
		expect(delays).toEqual([750]);
		expect(http.requests).toHaveLength(2);
	});

	it("a 408 response is a finished request and is retried like a 5xx", async () => {
		const { drive, http, delays } = setup();
		http.push(respond(408, "Request Timeout"), respond(200, file("a")));
		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });
		expect(delays).toEqual([750]);
	});

	// K1/K8: the engine keeps the path locked for max(15 min, budgetMs + 5 min).
	it("a timeout carries the budget that elapsed: the default for metadata, the size-based one for transfers", async () => {
		const { drive, http } = setup();
		http.push(abandoned().error, abandoned().error);
		const metadata = await drive.getFile("id").catch((e: unknown) => e);
		const transfer = await drive.download("id", 50 * 1024 * 1024).catch((e: unknown) => e);
		expect(metadata).toMatchObject({ kind: "timeout", budgetMs: 60_000 });
		expect(transfer).toMatchObject({ kind: "timeout", budgetMs: transferTimeout(50 * 1024 * 1024) });
	});

	it("keeps the budget the HTTP layer reported", async () => {
		const { drive, http } = setup();
		const { error } = abandoned();
		error.budgetMs = 1234;
		http.push(error);
		await expect(drive.rename("id", "b.md")).rejects.toMatchObject({ budgetMs: 1234 });
	});

	it("a 408 is not retried for a create", async () => {
		const { drive, http } = setup();
		http.push(respond(408, "Request Timeout"), respond(200, file("never")));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).rejects.toMatchObject({ kind: "timeout", status: 408 });
		expect(http.requests).toHaveLength(1);
	});
});

describe("DriveClient cancellation (C4)", () => {
	it("does not retry once cancelled and throws the last error", async () => {
		const { drive, http, delays } = setup({ isCancelled: () => true });
		http.push(driveError(503, "backendError"), respond(200, file("a")));
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "server", status: 503 });
		expect(delays).toEqual([]);
		expect(http.requests).toHaveLength(1);
	});

	it("stops backing off when cancelled during the sleep and makes no further attempt", async () => {
		let slept: readonly number[] = [];
		// Stop is requested after two slices of a 30 s wait.
		const { drive, http, delays } = setup({ isCancelled: () => slept.length >= 2 });
		slept = delays;
		http.push(driveError(429, "rateLimitExceeded", { "retry-after": "30" }), respond(200, file("a")));
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "rate-limit" });
		expect(http.requests).toHaveLength(1);
		expect(delays).toEqual([500, 500]);
	});

	it("sleeps the full backoff in short slices while not cancelled", async () => {
		const { drive, http, delays } = setup({ isCancelled: () => false });
		http.push(driveError(503, "backendError"), driveError(503, "backendError"), respond(200, file("a")));
		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });
		// 750 ms and 1500 ms, in slices of at most 500 ms.
		expect(delays).toEqual([500, 250, 500, 500, 500]);
	});

	it("checks again before the attempt that follows the backoff", async () => {
		let checks = 0;
		// Checks: before the sleep, before each of its two slices (500 + 250 ms), then
		// after it. Only the last one says stop.
		const { drive, http, delays } = setup({ isCancelled: () => ++checks >= 4 });
		http.push(driveError(503, "backendError"), respond(200, file("a")));
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "server" });
		expect(delays).toEqual([500, 250]);
		expect(http.requests).toHaveLength(1);
	});

	it("still refreshes the token once on 401 (not a backoff retry)", async () => {
		const { drive, http } = setup({ isCancelled: () => true });
		http.push(driveError(401, "authError"), respond(200, file("a")));
		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });
	});

	it("a stop while a request is out does not wait for it: a timeout (reason cancelled) settling with the request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let stop = false;
			const { drive, http } = setup({ isCancelled: () => stop });
			let answer: (res: HttpResponse) => void = () => undefined;
			http.push(() => new Promise<HttpResponse>((resolve) => (answer = resolve)));
			let outcome: unknown = "pending";
			void drive.updateFile("id-1", bytes(1, 2, 3), "text/markdown").then(
				() => (outcome = "answered"),
				(thrown: unknown) => (outcome = thrown),
			);
			// A slow transfer is waited for as long as nobody asks to stop.
			await vi.advanceTimersByTimeAsync(60_000);
			expect(outcome).toBe("pending");
			stop = true;
			await vi.advanceTimersByTimeAsync(500);
			expect(outcome).toMatchObject({ kind: "timeout", reason: CANCELLED_REASON });
			expect(isCancelled(outcome)).toBe(true);
			const error = outcome as SyncError;
			expect(error.budgetMs).toBe(http.requests[0]?.timeoutMs);
			let settled = false;
			void error.settled?.then(() => (settled = true));
			await vi.advanceTimersByTimeAsync(0);
			expect(settled, "the request is still running: whatever it touches stays locked").toBe(false);
			answer(respond(200, file("id-1")));
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(true);
			expect(http.requests).toHaveLength(1);

			// Giving up on a transfer because of a stop says nothing about the link.
			stop = false;
			http.push(respond(200, file("id-1")));
			await drive.updateFile("id-1", bytes(1, 2, 3), "text/markdown");
			expect(http.requests[1]?.timeoutMs).toBe(http.requests[0]?.timeoutMs);
		} finally {
			vi.useRealTimers();
		}
	});

	it("an abandoned request that the HTTP layer gives up on later settles with that one's request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let stop = false;
			const { drive, http } = setup({ isCancelled: () => stop });
			const inner = abandoned();
			let fail: (error: Error) => void = () => undefined;
			http.push(() => new Promise<HttpResponse>((_resolve, reject) => (fail = reject)));
			const call = drive.getFile("a").then(
				() => null,
				(thrown: unknown) => thrown as SyncError,
			);
			stop = true;
			await vi.advanceTimersByTimeAsync(500);
			const error = await call;
			if (!error) throw new Error("test: expected the call to fail");
			expect(isCancelled(error)).toBe(true);
			let settled = false;
			void error.settled?.then(() => (settled = true));
			fail(inner.error);
			await vi.advanceTimersByTimeAsync(0);
			expect(settled, "the HTTP layer's own timeout: its request may still run").toBe(false);
			inner.finish();
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("DriveClient transfer timeouts (R7)", () => {
	const KiB = 1024;
	const MiB = 1024 * KiB;

	it("has a 60 s floor and adds 1 s per 32 KiB", () => {
		expect(transferTimeout(0)).toBe(60_000);
		expect(transferTimeout(-5)).toBe(60_000);
		expect(transferTimeout(32 * KiB)).toBe(61_000);
		expect(transferTimeout(MiB)).toBe(92_000);
		expect(transferTimeout(20 * MiB)).toBe(700_000);
	});

	it("is no longer capped at 30 minutes for large files, but never exceeds 3 hours (DRIVE-API-18)", () => {
		expect(transferTimeout(50 * MiB)).toBe(1_660_000);
		// 150 MiB at the assumed 32 KiB/s: 60 s + 4800 s, more than the old 30 min cap.
		expect(transferTimeout(150 * MiB)).toBe(4_860_000);
		expect(transferTimeout(500 * MiB)).toBe(3 * 3_600_000);
		expect(transferTimeout(Number.MAX_SAFE_INTEGER)).toBe(3 * 3_600_000);
	});

	it("after one timeout, a transfer at 16 KiB/s always fits, up to the 3 h ceiling", () => {
		for (const size of [10 * MiB, 50 * MiB, 150 * MiB]) {
			const atSixteenKiB = 60_000 + (size / (16 * KiB)) * 1000;
			expect(transferTimeout(size, 2)).toBeGreaterThanOrEqual(atSixteenKiB);
		}
		// Stretching further stops at max(30 min, the time at 16 KiB/s).
		expect(transferTimeout(10 * MiB, 8)).toBe(30 * 60_000);
		expect(transferTimeout(50 * MiB, 8)).toBe(3_260_000);
		expect(transferTimeout(150 * MiB, 8)).toBe(9_660_000);
		// 200 MiB at 16 KiB/s would take 3.6 h: the hard ceiling wins.
		expect(transferTimeout(200 * MiB, 8)).toBe(3 * 3_600_000);
	});

	it("small transfers can still stretch up to 30 minutes", () => {
		expect(transferTimeout(5 * MiB, 8)).toBe(1_340_000);
		expect(transferTimeout(7 * MiB, 8)).toBe(30 * 60_000);
	});

	it("scales only the size part", () => {
		expect(transferTimeout(MiB, 2)).toBe(124_000);
		expect(transferTimeout(0, 8)).toBe(60_000);
		expect(transferTimeout(MiB, 0.1)).toBe(92_000);
	});

	it("sets a size-based timeout on every content request, and none on metadata requests", async () => {
		const { drive, http } = setup();
		const media = new ArrayBuffer(MiB);
		http.push(
			{ status: 200, headers: {}, arrayBuffer: media, text: () => "" },
			respond(200, file("c")),
			respond(200, file("u")),
			respond(200, file("e")),
			respond(200, "", { location: "https://upload.example/s" }),
			respond(200, file("r")),
			respond(200, file("g")),
		);
		await drive.download("d", MiB);
		await drive.createFile("c.md", "p", media, "text/markdown");
		await drive.updateFile("u", media, "text/markdown");
		await drive.updateFile("e", new ArrayBuffer(0), "text/markdown");
		await drive.updateFile("r", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1), "video/mp4");
		await drive.getFile("g");

		const timeouts = http.requests.map((r) => r.timeoutMs);
		expect(timeouts).toEqual([
			92_000,
			92_000,
			92_000,
			60_000,
			undefined, // resumable start: metadata only
			transferTimeout(SIMPLE_UPLOAD_LIMIT + 1),
			undefined,
		]);
	});

	it("a download without a known size gets the floor", async () => {
		const { drive, http } = setup();
		http.push({ status: 200, headers: {}, arrayBuffer: bytes(1), text: () => "" });
		await drive.download("d");
		expect(at(http.requests, 0).timeoutMs).toBe(60_000);
	});

	it("each transfer timeout doubles later transfer budgets, up to 8×", async () => {
		const { drive, http } = setup();
		const size = 3200 * KiB; // 100 s at the assumed rate
		const download = async (): Promise<number | undefined> => {
			const before = http.requests.length;
			http.push(abandoned().error);
			await drive.download("d", size).catch(() => undefined);
			return http.requests[before]?.timeoutMs;
		};
		expect(await download()).toBe(160_000);
		expect(await download()).toBe(260_000);
		expect(await download()).toBe(460_000);
		expect(await download()).toBe(860_000);
		expect(await download()).toBe(860_000);

		// Uploads share the budget; metadata timeouts do not change it.
		http.push(abandoned().error, respond(200, file("u")));
		await drive.getFile("x").catch(() => undefined);
		await drive.updateFile("u", new ArrayBuffer(size), "text/markdown");
		expect(at(http.requests, http.requests.length - 1).timeoutMs).toBe(860_000);
	});

	it("a metadata timeout does not stretch transfer budgets", async () => {
		const { drive, http } = setup();
		http.push(abandoned().error, { status: 200, headers: {}, arrayBuffer: bytes(1), text: () => "" });
		await drive.getFile("x").catch(() => undefined);
		await drive.download("d", MiB);
		expect(at(http.requests, 1).timeoutMs).toBe(92_000);
	});
});

describe("DriveClient auth handling", () => {
	it("on 401 invalidates the token once and retries with a fresh one", async () => {
		const { drive, http, invalidateToken, delays } = setup();
		http.push(driveError(401, "authError"), respond(200, file("a")));

		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });

		expect(invalidateToken).toHaveBeenCalledTimes(1);
		expect(at(http.requests, 0).headers?.Authorization).toBe("Bearer tok-1");
		expect(at(http.requests, 1).headers?.Authorization).toBe("Bearer tok-2");
		expect(delays).toEqual([]);
	});

	it("the 401 retry does not consume a retry attempt", async () => {
		const { drive, http } = setup({ maxRetries: 0 });
		http.push(driveError(401, "authError"), respond(200, file("a")));
		await expect(drive.getFile("a")).resolves.toMatchObject({ id: "a" });
		expect(http.requests).toHaveLength(2);

		const second = setup({ maxRetries: 1 });
		second.http.push(driveError(401, "authError"), driveError(503, "x"), respond(200, file("b")));
		await expect(second.drive.getFile("b")).resolves.toMatchObject({ id: "b" });
		expect(second.http.requests).toHaveLength(3);
	});

	it("a second 401 throws an auth error", async () => {
		const { drive, http, invalidateToken } = setup();
		http.push(driveError(401, "authError"), driveError(401, "authError"), respond(200, file("a")));

		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "auth", status: 401 });

		expect(invalidateToken).toHaveBeenCalledTimes(1);
		expect(http.requests).toHaveLength(2);
	});

	it("only one token refresh per call even after transient retries in between", async () => {
		const { drive, http, invalidateToken } = setup();
		http.push(driveError(401, "authError"), driveError(503, "x"), driveError(401, "authError"));
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "auth" });
		expect(invalidateToken).toHaveBeenCalledTimes(1);
		expect(http.requests).toHaveLength(3);
	});

	it("retries a 401 for a non-idempotent createFile (the request was not executed)", async () => {
		const { drive, http } = setup();
		http.push(driveError(401, "authError"), respond(200, file("created")));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown")).resolves.toMatchObject({ id: "created" });
		expect(http.requests).toHaveLength(2);
	});

	it("403 insufficientScopes is an auth error after one token refresh", async () => {
		const { drive, http, invalidateToken } = setup();
		http.push(driveError(403, "insufficientScopes"), driveError(403, "insufficientScopes"));
		await expect(drive.listFolder("f")).rejects.toMatchObject({ kind: "auth", reason: "insufficientScopes" });
		expect(invalidateToken).toHaveBeenCalledTimes(1);
	});

	it("a missing Drive scope (Google's real 403 shape) is an auth error with the scope reason (A14)", async () => {
		const { drive, http, invalidateToken } = setup();
		const scopeError = (): HttpResponse =>
			respond(403, {
				error: {
					code: 403,
					message: "Request had insufficient authentication scopes.",
					errors: [{ message: "Insufficient Permission", domain: "global", reason: "insufficientPermissions" }],
					status: "PERMISSION_DENIED",
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.ErrorInfo",
							reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
							domain: "googleapis.com",
							metadata: { service: "drive.googleapis.com", method: "google.apps.drive.v3.DriveFiles.List" },
						},
					],
				},
			});
		http.push(scopeError(), scopeError());
		await expect(drive.listFolder("f")).rejects.toMatchObject({ kind: "auth", status: 403, reason: SCOPE_REASON });
		expect(invalidateToken).toHaveBeenCalledTimes(1);
	});

	it("propagates a failure of getToken", async () => {
		const http = new ScriptedHttp();
		const drive = new DriveClient({
			http,
			getToken: () => Promise.reject(new SyncError("auth", "Not logged in")),
			invalidateToken: () => undefined,
			logger: new Logger("test"),
			sleep: () => Promise.resolve(),
		});
		await expect(drive.getFile("a")).rejects.toMatchObject({ kind: "auth" });
		expect(http.requests).toHaveLength(0);
	});
});

describe("DriveClient revisions (K1)", () => {
	it("FILE_FIELDS asks for the head revision", () => {
		expect(FILE_FIELDS.split(",")).toContain("headRevisionId");
	});

	it("listRevisions follows every page and keeps Drive's order (oldest first)", async () => {
		const { drive, http } = setup();
		const rev = (id: string, md5: string): DriveRevision => ({ id, md5Checksum: md5, modifiedTime: `2026-01-0${id}T00:00:00.000Z`, size: "3" });
		http.push(respond(200, { revisions: [rev("1", "a"), rev("2", "b")], nextPageToken: "p2" }), respond(200, { revisions: [rev("3", "c")] }));

		const revisions = await drive.listRevisions("file/1");

		expect(revisions.map((r) => r.id)).toEqual(["1", "2", "3"]);
		expect(revisions[2]).toEqual(rev("3", "c"));
		const first = at(http.requests, 0);
		expect(first.method ?? "GET").toBe("GET");
		expect(pathOf(first)).toBe("/drive/v3/files/file%2F1/revisions");
		expect(params(first).get("fields")).toBe("nextPageToken,revisions(id,md5Checksum,modifiedTime,size)");
		expect(params(first).get("pageSize")).toBe("1000");
		expect(params(first).has("pageToken")).toBe(false);
		expect(params(at(http.requests, 1)).get("pageToken")).toBe("p2");
	});

	it("listRevisions treats a page without revisions as empty", async () => {
		const { drive, http } = setup();
		http.push(respond(200, {}));
		await expect(drive.listRevisions("f")).resolves.toEqual([]);
	});

	it.each([
		["no id", { modifiedTime: "2026-01-01T00:00:00Z" }],
		["no time", { id: "r1" }],
		["not an object", "r1"],
	])("listRevisions fails on a revision with %s instead of shifting its neighbours", async (_label, revision) => {
		const { drive, http } = setup();
		http.push(respond(200, { revisions: [{ id: "r0", modifiedTime: "2026-01-01T00:00:00Z" }, revision] }));
		await expect(drive.listRevisions("f")).rejects.toMatchObject({ kind: "server" });
	});

	it("listRevisions reports a missing file as not-found", async () => {
		const { drive, http } = setup();
		http.push(driveError(404, "notFound"));
		await expect(drive.listRevisions("gone")).rejects.toMatchObject({ kind: "not-found" });
	});

	it("downloadRevision GETs the revision's media with a budget for its size", async () => {
		const { drive, http } = setup();
		const content = bytes(9, 8, 7);
		http.push({ status: 200, headers: {}, arrayBuffer: content, text: () => "" });

		await expect(drive.downloadRevision("f1", "r/2", 3 * 1024 * 1024)).resolves.toBe(content);

		expect(http.requests).toHaveLength(1);
		const request = at(http.requests, 0);
		expect(pathOf(request)).toBe("/drive/v3/files/f1/revisions/r%2F2");
		expect(params(request).get("alt")).toBe("media");
		expect(request.timeoutMs).toBe(transferTimeout(3 * 1024 * 1024));
	});

	it("downloadRevision without a size looks it up first, so a large revision gets its full budget", async () => {
		const { drive, http } = setup();
		const size = 40 * 1024 * 1024;
		http.push(respond(200, { size: String(size) }), { status: 200, headers: {}, arrayBuffer: bytes(1), text: () => "" });

		await drive.downloadRevision("f1", "r2");

		const lookup = at(http.requests, 0);
		expect(pathOf(lookup)).toBe("/drive/v3/files/f1/revisions/r2");
		expect(params(lookup).get("fields")).toBe("size");
		expect(params(lookup).has("alt")).toBe(false);
		expect(at(http.requests, 1).timeoutMs).toBe(transferTimeout(size));
	});

	it("downloadRevision falls back to the shortest budget when Drive does not say the size", async () => {
		const { drive, http } = setup();
		http.push(respond(200, {}), { status: 200, headers: {}, arrayBuffer: bytes(1), text: () => "" });
		await drive.downloadRevision("f1", "r2");
		expect(at(http.requests, 1).timeoutMs).toBe(transferTimeout(0));
	});

	it("downloadRevision retries a 5xx like any download", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(503, "backendError"), { status: 200, headers: {}, arrayBuffer: bytes(1), text: () => "" });
		await drive.downloadRevision("f1", "r2", 1);
		expect(delays).toEqual([750]);
	});
});

describe("DriveClient client-chosen ids (K1, K4)", () => {
	it("generateIds asks Drive for file ids in the drive space", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { kind: "drive#generatedIds", space: "drive", ids: ["id-1", "id-2"] }));

		await expect(drive.generateIds(2)).resolves.toEqual(["id-1", "id-2"]);

		const request = at(http.requests, 0);
		expect(request.method ?? "GET").toBe("GET");
		expect(pathOf(request)).toBe("/drive/v3/files/generateIds");
		expect(params(request).get("count")).toBe("2");
		expect(params(request).get("space")).toBe("drive");
		expect(params(request).get("type")).toBe("files");
	});

	it("generateIds keeps the count within Drive's limits", async () => {
		const { drive, http } = setup();
		http.push(respond(200, { ids: ["a"] }), respond(200, { ids: ["b"] }), respond(200, { ids: ["c"] }));
		await drive.generateIds(5000);
		await drive.generateIds(0);
		await drive.generateIds(Number.NaN);
		expect(http.requests.map((r) => params(r).get("count"))).toEqual(["1000", "1", "1"]);
	});

	it.each([[{}], [{ ids: [] }], [{ ids: ["a", 5] }], [{ ids: ["a", ""] }], [{ ids: "a" }]])(
		"generateIds rejects an answer without usable ids (%j)",
		async (body) => {
			const { drive, http } = setup();
			http.push(respond(200, body));
			await expect(drive.generateIds(2)).rejects.toMatchObject({ kind: "server" });
		},
	);

	it("createFile sends the id in the multipart metadata", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("chosen")));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown", "chosen")).resolves.toMatchObject({ id: "chosen" });
		const text = bodyText(at(http.requests, 0));
		const metadata = /\r\n\r\n(\{.*?\})\r\n/s.exec(text)?.[1] ?? "null";
		expect(JSON.parse(metadata)).toEqual({ id: "chosen", name: "a.md", parents: ["p"], mimeType: "text/markdown" });
	});

	it("createFile sends the id in the resumable session metadata", async () => {
		const { drive, http } = setup();
		http.push(respond(200, "", { location: "https://upload.example/s" }), respond(200, file("chosen")));
		await drive.createFile("big.bin", "p", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1), "application/octet-stream", "chosen");
		expect(JSON.parse(bodyText(at(http.requests, 0)))).toEqual({
			id: "chosen",
			name: "big.bin",
			parents: ["p"],
			mimeType: "application/octet-stream",
		});
	});

	it("createFile without an id sends none", async () => {
		const { drive, http } = setup();
		http.push(respond(200, file("x")));
		await drive.createFile("a.md", "p", bytes(1), "text/markdown");
		expect(bodyText(at(http.requests, 0))).not.toContain('"id"');
	});

	it("with an id, a create is safe to repeat: a 5xx or a network failure is retried", async () => {
		const { drive, http, delays } = setup();
		http.push(driveError(503, "backendError"), new SyncError("network", "reset"), respond(200, file("chosen")));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown", "chosen")).resolves.toMatchObject({ id: "chosen" });
		expect(http.requests).toHaveLength(3);
		expect(delays).toEqual([750, 1500]);
	});

	it("a 409 for the given id (an earlier attempt landed) is a final id-exists error", async () => {
		const { drive, http, delays } = setup();
		const conflict = respond(409, {
			error: { code: 409, message: "A file already exists with the provided ID.", errors: [{ reason: "duplicate" }] },
		});
		http.push(conflict, respond(200, file("never")));

		const error = await drive.createFile("a.md", "p", bytes(1), "text/markdown", "chosen").catch((e: unknown) => e);

		expect(error).toBeInstanceOf(SyncError);
		expect(error).toMatchObject({ kind: "server", status: 409, reason: ID_EXISTS_REASON });
		expect((error as SyncError).transient).toBe(false);
		expect(ID_EXISTS_REASON).toBe("id-exists");
		expect(http.requests).toHaveLength(1);
		expect(delays).toEqual([]);
	});

	it("a retry that finds its own earlier attempt gets id-exists", async () => {
		const { drive, http } = setup();
		http.push(driveError(500, "backendError"), driveError(409, "duplicate"));
		await expect(drive.createFile("a.md", "p", bytes(1), "text/markdown", "chosen")).rejects.toMatchObject({ reason: ID_EXISTS_REASON });
		expect(http.requests).toHaveLength(2);
	});

	it("a 409 at the end of a resumable create is id-exists too", async () => {
		const { drive, http } = setup();
		http.push(respond(200, "", { location: "https://upload.example/s" }), driveError(409, "duplicate"));
		await expect(
			drive.createFile("big.bin", "p", new ArrayBuffer(SIMPLE_UPLOAD_LIMIT + 1), "application/octet-stream", "chosen"),
		).rejects.toMatchObject({ reason: ID_EXISTS_REASON, transient: false });
	});

	it("without an id a 409 stays a plain client error", async () => {
		const { drive, http } = setup();
		http.push(driveError(409, "conflict"));
		const error = await drive.createFile("a.md", "p", bytes(1), "text/markdown").catch((e: unknown) => e);
		expect(error).toMatchObject({ kind: "client", status: 409 });
		expect((error as SyncError).reason).not.toBe(ID_EXISTS_REASON);
	});
});

describe("ObsidianHttpClient timeouts (K1)", () => {
	it("reports the budget and a settled handle for the request it stopped waiting for", async () => {
		let finish: () => void = () => undefined;
		const late = new Promise<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }>((resolve) => {
			finish = () => resolve({ status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0) });
		});
		vi.mocked(requestUrl).mockReturnValueOnce(late as never);

		const error = await new ObsidianHttpClient().request({ url: "https://www.googleapis.com/x", timeoutMs: 5 }).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(SyncError);
		expect(error).toMatchObject({ kind: "timeout", budgetMs: 5 });
		let settled = false;
		void (error as SyncError).settled?.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		finish();
		await (error as SyncError).settled;
		expect(settled).toBe(true);
	});

	it("turns a failed request into a network error", async () => {
		vi.mocked(requestUrl).mockReturnValueOnce(Promise.reject(new Error("net::ERR_INTERNET_DISCONNECTED")) as never);
		await expect(new ObsidianHttpClient().request({ url: "https://www.googleapis.com/x" })).rejects.toMatchObject({ kind: "network" });
	});
});
