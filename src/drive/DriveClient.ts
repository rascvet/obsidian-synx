import { backoffDelay, sleep as defaultSleep } from "../util/async";
import type { Logger } from "../util/logger";
import { CANCELLED_REASON, SyncError, httpError, isCancelled, isSyncError } from "../net/errors";
import {
	DEFAULT_TIMEOUT_MS,
	isOk,
	parseJson,
	safeText,
	type HttpClient,
	type HttpRequest,
	type HttpResponse,
} from "../net/http";
import { FOLDER_MIME } from "./mime";
import { buildMultipartBody } from "./multipart";
import { buildUrl, quote } from "./query";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";

/** Drive's limit for simple/multipart uploads. Larger files use a resumable session. */
export const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024;

export const FILE_FIELDS = "id,name,mimeType,md5Checksum,size,modifiedTime,createdTime,parents,trashed,headRevisionId";

const REVISION_FIELDS = "id,md5Checksum,modifiedTime,size";

/** Most ids one generateIds call may ask for (Drive's limit). */
const MAX_GENERATED_IDS = 1000;

/**
 * Reason of the error createFile throws when the id it was given is taken.
 * Ids come from generateIds and are never handed out twice, so the file with
 * that id is almost certainly this client's own earlier attempt that did land
 * (Drive answers a repeated create with a pre-generated id with 409).
 */
export const ID_EXISTS_REASON = "id-exists";

export interface DriveFile {
	id: string;
	name: string;
	mimeType?: string;
	md5Checksum?: string;
	/** int64 encoded as a string. */
	size?: string;
	modifiedTime?: string;
	createdTime?: string;
	parents?: string[];
	trashed?: boolean;
	/** The revision holding the current content (binary files only). */
	headRevisionId?: string;
}

/** One stored version of a file's content. */
export interface DriveRevision {
	id: string;
	md5Checksum?: string;
	modifiedTime: string;
	/** int64 encoded as a string. */
	size?: string;
}

export interface DriveAbout {
	permissionId: string;
	displayName?: string;
	emailAddress?: string;
}

export interface DriveChange {
	fileId: string;
	removed?: boolean;
	file?: DriveFile;
}

export interface DriveClientOptions {
	http: HttpClient;
	getToken: () => Promise<string>;
	invalidateToken: () => void;
	logger: Logger;
	maxRetries?: number;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/**
	 * True once the caller wants to stop (pause, unload, exclusive operation).
	 * Checked before every retry and while backing off: the call then gives up
	 * and throws the last error instead of trying again. Also checked every
	 * CANCEL_POLL_MS while a request is out: the call then stops waiting for
	 * it (see `call`).
	 */
	isCancelled?: () => boolean;
}

interface CallOptions {
	/** Safe to repeat after an unknown outcome (network error, 5xx). */
	idempotent: boolean;
	/** HTTP statuses that are not errors for this call. */
	accept?: number[];
	/** Bytes of file content this request moves: its timeout then grows with the size (see transferTimeout). */
	transferBytes?: number;
}

/**
 * Longest total backoff one call may spend before it hands the error to the
 * caller. Longer waits (a big Retry-After) belong to SyncController, which
 * shows the wait and can be paused; inside a call they would keep the cycle
 * "Syncing…" for minutes.
 */
const MAX_RETRY_WAIT_MS = 60_000;
/** Backoff sleeps are cut into slices this long so a stop request is noticed quickly. */
const CANCEL_POLL_MS = 500;
/** After each transfer timeout the transfer budget doubles, up to this factor. */
const MAX_TRANSFER_SCALE = 8;

/** Typed, retrying client for the subset of Google Drive v3 the plugin uses. */
export class DriveClient {
	private readonly maxRetries: number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly random: () => number;
	/**
	 * Multiplier for transfer timeouts. A transfer that timed out on this link
	 * would time out again with the same budget, every time (the next attempt
	 * starts from byte 0), so each transfer timeout doubles it for this session.
	 */
	private transferScale = 1;

	constructor(private readonly options: DriveClientOptions) {
		this.maxRetries = options.maxRetries ?? 5;
		this.sleep = options.sleep ?? defaultSleep;
		this.random = options.random ?? Math.random;
	}

	// ---------------------------------------------------------------- folders

	/** Non-trashed folders with this exact name, oldest first. `parentId` null = anywhere. */
	async findFolders(name: string, parentId: string | null): Promise<DriveFile[]> {
		const q = [`mimeType = ${quote(FOLDER_MIME)}`, `name = ${quote(name)}`, "trashed = false"];
		if (parentId) q.push(`${quote(parentId)} in parents`);
		return this.listAll("findFolders", {
			q: q.join(" and "),
			fields: "nextPageToken,incompleteSearch,files(id,name,createdTime,parents)",
			orderBy: "createdTime",
			pageSize: 100,
			spaces: "drive",
		});
	}

	async createFolder(name: string, parentId: string | null): Promise<DriveFile> {
		const res = await this.call(
			"createFolder",
			{
				url: buildUrl(`${API}/files`, { fields: "id,name,createdTime,parents" }),
				method: "POST",
				contentType: "application/json",
				body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) }),
			},
			{ idempotent: false },
		);
		return parseJson<DriveFile>(res, "createFolder");
	}

	/** The signed-in account. `permissionId` is stable per Google account. */
	async about(): Promise<DriveAbout> {
		const res = await this.call(
			"about",
			{ url: buildUrl(`${API}/about`, { fields: "user(permissionId,displayName,emailAddress)" }) },
			{ idempotent: true },
		);
		const user = parseJson<{ user?: Partial<DriveAbout> }>(res, "about").user;
		if (!user?.permissionId) throw new SyncError("server", "about: no permissionId in response");
		return { permissionId: user.permissionId, displayName: user.displayName, emailAddress: user.emailAddress };
	}

	/** Strongly consistent lookup by id (unlike search). Null when the id does not exist. */
	async getFile(id: string): Promise<DriveFile | null> {
		const res = await this.call(
			"getFile",
			{ url: buildUrl(`${API}/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS }) },
			{ idempotent: true, accept: [404] },
		);
		if (res.status === 404) return null;
		return parseJson<DriveFile>(res, "getFile");
	}

	// ---------------------------------------------------------------- listing

	/** Every non-trashed item directly inside `folderId`. */
	async listFolder(folderId: string): Promise<DriveFile[]> {
		return this.listAll("listFolder", {
			q: `${quote(folderId)} in parents and trashed = false`,
			fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
			pageSize: 1000,
			spaces: "drive",
		});
	}

	async getStartPageToken(): Promise<string> {
		const res = await this.call(
			"getStartPageToken",
			{ url: buildUrl(`${API}/changes/startPageToken`, { fields: "startPageToken" }) },
			{ idempotent: true },
		);
		const token = parseJson<{ startPageToken?: string }>(res, "getStartPageToken").startPageToken;
		if (!token) throw new SyncError("server", "getStartPageToken: no token in response");
		return token;
	}

	/**
	 * All changes since `pageToken`. Returns the token to use next time.
	 * Throws `SyncError("client", status 400/410)` for an invalid/expired token.
	 */
	async listChanges(pageToken: string): Promise<{ changes: DriveChange[]; newStartPageToken: string }> {
		const changes: DriveChange[] = [];
		let token = pageToken;
		for (let page = 0; page < 10_000; page++) {
			const res = await this.call(
				"listChanges",
				{
					url: buildUrl(`${API}/changes`, {
						pageToken: token,
						pageSize: 1000,
						includeRemoved: true,
						spaces: "drive",
						fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
					}),
				},
				{ idempotent: true },
			);
			const body = parseJson<{ nextPageToken?: string; newStartPageToken?: string; changes?: DriveChange[] }>(
				res,
				"listChanges",
			);
			changes.push(...(body.changes ?? []));
			if (body.newStartPageToken) return { changes, newStartPageToken: body.newStartPageToken };
			if (!body.nextPageToken) throw new SyncError("server", "listChanges: response has neither page token");
			token = body.nextPageToken;
		}
		throw new SyncError("server", "listChanges: too many pages");
	}

	// ---------------------------------------------------------------- content

	async download(id: string, expectedSize?: number): Promise<ArrayBuffer> {
		const res = await this.call(
			"download",
			{ url: buildUrl(`${API}/files/${encodeURIComponent(id)}`, { alt: "media" }) },
			{ idempotent: true, transferBytes: expectedSize ?? 0 },
		);
		return res.arrayBuffer;
	}

	/**
	 * Every stored revision of a file's content, oldest first (Drive's order).
	 * Drive keeps binary revisions for 30 days or the last 100, so this is the
	 * recent history, not all of it.
	 */
	async listRevisions(fileId: string): Promise<DriveRevision[]> {
		const revisions: DriveRevision[] = [];
		let pageToken: string | undefined;
		for (let page = 0; page < 10_000; page++) {
			const res = await this.call(
				"listRevisions",
				{
					url: buildUrl(`${API}/files/${encodeURIComponent(fileId)}/revisions`, {
						fields: `nextPageToken,revisions(${REVISION_FIELDS})`,
						pageSize: 1000,
						pageToken,
					}),
				},
				{ idempotent: true },
			);
			const body = parseJson<{ revisions?: unknown[]; nextPageToken?: string }>(res, "listRevisions");
			for (const revision of body.revisions ?? []) {
				// The lost-update check compares neighbours by position: an entry it cannot
				// name or date would shift them, so a malformed answer fails the whole call.
				if (!isRevision(revision)) throw new SyncError("server", "listRevisions: Drive returned a revision without id or time");
				revisions.push(revision);
			}
			if (!body.nextPageToken) return revisions;
			pageToken = body.nextPageToken;
		}
		throw new SyncError("server", "listRevisions: too many pages");
	}

	/**
	 * The content of one revision. `expectedSize` sizes the transfer timeout;
	 * without it the size is looked up first, so a large revision is not cut
	 * off by the short default budget.
	 */
	async downloadRevision(fileId: string, revisionId: string, expectedSize?: number): Promise<ArrayBuffer> {
		const url = `${API}/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}`;
		const size = expectedSize ?? (await this.revisionSize(url));
		const res = await this.call(
			"downloadRevision",
			{ url: buildUrl(url, { alt: "media" }) },
			{ idempotent: true, transferBytes: size ?? 0 },
		);
		return res.arrayBuffer;
	}

	/**
	 * File ids reserved for this app, for createFile. A create that names its
	 * id can be repeated safely (the repeat gets 409, never a second file), and
	 * a create whose answer was lost can be looked up by that id.
	 */
	async generateIds(count: number): Promise<string[]> {
		const wanted = Number.isFinite(count) ? Math.max(1, Math.min(MAX_GENERATED_IDS, Math.floor(count))) : 1;
		const res = await this.call(
			"generateIds",
			{ url: buildUrl(`${API}/files/generateIds`, { count: wanted, space: "drive", type: "files" }) },
			{ idempotent: true },
		);
		const ids = parseJson<{ ids?: unknown }>(res, "generateIds").ids;
		if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === "string" && id.length > 0)) {
			throw new SyncError("server", "generateIds: no ids in response");
		}
		return ids;
	}

	/**
	 * Creates a file with content in one request (or a resumable session for
	 * large files). With `id` (from generateIds) the file gets that id; the
	 * request is then safe to repeat, and if the id is already taken (an
	 * earlier attempt landed) it throws a final `SyncError` with reason
	 * `ID_EXISTS_REASON` instead of creating anything.
	 */
	async createFile(name: string, parentId: string, data: ArrayBuffer, mimeType: string, id?: string): Promise<DriveFile> {
		const metadata = { ...(id !== undefined ? { id } : {}), name, parents: [parentId], mimeType };
		try {
			if (data.byteLength > SIMPLE_UPLOAD_LIMIT) {
				return await this.resumableUpload("createFile", "POST", `${UPLOAD_API}/files`, metadata, data, mimeType);
			}
			const { body, contentType } = buildMultipartBody(metadata, data, mimeType);
			const res = await this.call(
				"createFile",
				{
					url: buildUrl(`${UPLOAD_API}/files`, { uploadType: "multipart", fields: FILE_FIELDS }),
					method: "POST",
					contentType,
					body,
				},
				// Without an id, a retry after an unknown outcome could create a duplicate
				// (the next cycle adopts one that was in fact created: same name + md5).
				// With an id, Drive refuses the repeat with 409, so retrying is safe.
				{ idempotent: id !== undefined, transferBytes: data.byteLength },
			);
			return parseJson<DriveFile>(res, "createFile");
		} catch (error) {
			if (id !== undefined && isSyncError(error) && error.status === 409) {
				throw new SyncError("server", `createFile: a file with id ${id} already exists`, {
					status: 409,
					reason: ID_EXISTS_REASON,
					transient: false,
					cause: error,
				});
			}
			throw error;
		}
	}

	/** Replaces the content of an existing file. Idempotent. */
	async updateFile(id: string, data: ArrayBuffer, mimeType: string): Promise<DriveFile> {
		const path = `${UPLOAD_API}/files/${encodeURIComponent(id)}`;
		if (data.byteLength === 0) {
			// A zero-length media body is rejected by Drive in some cases and dropped by
			// some mobile request bridges; multipart always carries a body (PLAN §9).
			const { body, contentType } = buildMultipartBody({}, data, mimeType);
			const res = await this.call(
				"updateFile",
				{ url: buildUrl(path, { uploadType: "multipart", fields: FILE_FIELDS }), method: "PATCH", contentType, body },
				{ idempotent: true, transferBytes: 0 },
			);
			return parseJson<DriveFile>(res, "updateFile");
		}
		if (data.byteLength <= SIMPLE_UPLOAD_LIMIT) {
			const res = await this.call(
				"updateFile",
				{
					url: buildUrl(path, { uploadType: "media", fields: FILE_FIELDS }),
					method: "PATCH",
					contentType: mimeType,
					body: data,
				},
				{ idempotent: true, transferBytes: data.byteLength },
			);
			return parseJson<DriveFile>(res, "updateFile");
		}
		return this.resumableUpload("updateFile", "PATCH", path, {}, data, mimeType);
	}

	// ---------------------------------------------------------------- metadata

	async rename(id: string, name: string): Promise<DriveFile> {
		const res = await this.call(
			"rename",
			{
				url: buildUrl(`${API}/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS }),
				method: "PATCH",
				contentType: "application/json",
				body: JSON.stringify({ name }),
			},
			{ idempotent: true },
		);
		return parseJson<DriveFile>(res, "rename");
	}

	/** Restores a file from Drive's trash. */
	async untrash(id: string): Promise<DriveFile> {
		const res = await this.call(
			"untrash",
			{
				url: buildUrl(`${API}/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS }),
				method: "PATCH",
				contentType: "application/json",
				body: JSON.stringify({ trashed: false }),
			},
			{ idempotent: true },
		);
		return parseJson<DriveFile>(res, "untrash");
	}

	/** Moves a file to Drive's trash (recoverable for 30 days). Missing files count as success. */
	async trash(id: string): Promise<void> {
		await this.call(
			"trash",
			{
				url: buildUrl(`${API}/files/${encodeURIComponent(id)}`, { fields: "id,trashed" }),
				method: "PATCH",
				contentType: "application/json",
				body: JSON.stringify({ trashed: true }),
			},
			{ idempotent: true, accept: [404] },
		);
	}

	// ---------------------------------------------------------------- internals

	private async resumableUpload(
		operation: string,
		method: "POST" | "PATCH",
		path: string,
		metadata: object,
		data: ArrayBuffer,
		mimeType: string,
	): Promise<DriveFile> {
		const start = await this.call(
			`${operation}:start`,
			{
				url: buildUrl(path, { uploadType: "resumable", fields: FILE_FIELDS }),
				method,
				contentType: "application/json; charset=UTF-8",
				headers: { "X-Upload-Content-Type": mimeType, "X-Upload-Content-Length": String(data.byteLength) },
				body: JSON.stringify(metadata),
			},
			{ idempotent: true },
		);
		const session = start.headers["location"];
		if (!session) throw new SyncError("server", `${operation}: resumable session URL missing`);
		const res = await this.call(
			`${operation}:upload`,
			{ url: session, method: "PUT", contentType: mimeType, body: data },
			// For creates, a retried PUT to the same session cannot create a second file.
			{ idempotent: true, transferBytes: data.byteLength },
		);
		return parseJson<DriveFile>(res, operation);
	}

	/** Size in bytes of the revision at `url`, or undefined when Drive does not say. */
	private async revisionSize(url: string): Promise<number | undefined> {
		const res = await this.call("getRevision", { url: buildUrl(url, { fields: "size" }) }, { idempotent: true });
		const size = Number(parseJson<{ size?: unknown }>(res, "getRevision").size);
		return Number.isFinite(size) && size >= 0 ? size : undefined;
	}

	private async listAll(operation: string, params: Record<string, string | number>): Promise<DriveFile[]> {
		const files: DriveFile[] = [];
		let pageToken: string | undefined;
		for (let page = 0; page < 10_000; page++) {
			const res = await this.call(
				operation,
				{ url: buildUrl(`${API}/files`, { ...params, pageToken }) },
				{ idempotent: true },
			);
			const body = parseJson<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(res, operation);
			// A partial listing must never be mistaken for the full state (deletions!).
			if (body.incompleteSearch) throw new SyncError("server", `${operation}: Drive returned an incomplete listing`);
			files.push(...(body.files ?? []));
			if (!body.nextPageToken) return files;
			pageToken = body.nextPageToken;
		}
		throw new SyncError("server", `${operation}: too many pages`);
	}

	/**
	 * Sends one request with auth, refreshing the token once on 401 and retrying
	 * transient failures with exponential backoff.
	 *
	 * A request that timed out on our side is never retried here. It cannot be
	 * aborted, so it is still running: a write could land after a retry or after
	 * a later upload and roll the file back (A10), and a transfer would compete
	 * with its own retry for bandwidth. The timeout error carries `settled`,
	 * which lets the caller lock the path until the abandoned request is really
	 * over; as every other failure is a finished request, that one handle
	 * covers every attempt still in flight. It also carries `budgetMs`, the
	 * timeout that elapsed, so the lock can outlast a long transfer.
	 *
	 * A stop requested while a request is out (pause, unload, an exclusive
	 * task) does not wait for it either: a transfer may take hours. The call
	 * throws a timeout with reason CANCELLED_REASON right away, with the same
	 * `settled` handle, so the path stays locked until the request is over.
	 */
	private async call(operation: string, request: HttpRequest, options: CallOptions): Promise<HttpResponse> {
		const { http, getToken, invalidateToken, logger } = this.options;
		const transfer = options.transferBytes;
		let authRetried = false;
		let waited = 0;
		for (let attempt = 0; ; attempt++) {
			const token = await getToken();
			const timeoutMs = transfer !== undefined ? transferTimeout(transfer, this.transferScale) : request.timeoutMs;
			let error: SyncError;
			try {
				const pending = http.request({
					...request,
					headers: { ...request.headers, Authorization: `Bearer ${token}` },
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
				});
				const res = await this.unlessCancelled(operation, pending, timeoutMs ?? DEFAULT_TIMEOUT_MS);
				if (isOk(res.status) || options.accept?.includes(res.status)) return res;
				error = httpError(operation, res.status, safeText(res), res.headers["retry-after"]);
			} catch (thrown) {
				if (!(thrown instanceof SyncError)) throw thrown;
				// No response at all. A timeout means the request may still be running.
				if (thrown.kind === "timeout") {
					// The HTTP layer reports the budget it used; this fills it in for one that does not.
					thrown.budgetMs ??= timeoutMs ?? DEFAULT_TIMEOUT_MS;
					// A stop says nothing about the link: the transfer budget stays.
					if (transfer !== undefined && !isCancelled(thrown)) this.slowTransferSeen(operation, transfer);
					throw thrown;
				}
				error = thrown;
			}

			if (error.kind === "auth" && !authRetried) {
				// The request was rejected before it ran: one immediate retry with a new token.
				authRetried = true;
				invalidateToken();
				attempt--;
				continue;
			}
			// Rate-limit rejections never executed, so they are safe to retry even for creates.
			// A 408 is a finished request too, so it is retried like a 5xx.
			const retryable = error.kind === "rate-limit" || (error.transient && options.idempotent);
			if (!retryable || attempt >= this.maxRetries) throw error;
			const delay = error.retryAfterMs ?? backoffDelay(attempt, 1000, 32_000, this.random);
			if (waited + delay > MAX_RETRY_WAIT_MS) {
				logger.debug(`${operation}: ${error.message}; not waiting ${delay} ms here, the sync schedule retries`);
				throw error;
			}
			if (this.cancelled()) throw error;
			logger.debug(`${operation}: ${error.message}; retry ${attempt + 1}/${this.maxRetries} in ${delay} ms`);
			await this.backoff(delay);
			waited += delay;
			if (this.cancelled()) throw error;
		}
	}

	private cancelled(): boolean {
		return this.options.isCancelled?.() ?? false;
	}

	/**
	 * Waits for `pending` unless the caller asks to stop first (polled every
	 * CANCEL_POLL_MS: Obsidian's requestUrl cannot be aborted, and nothing
	 * tells this client about a stop otherwise). Then it throws the abandoned
	 * request's timeout error at once; the request itself goes on.
	 */
	private unlessCancelled(operation: string, pending: Promise<HttpResponse>, budgetMs: number): Promise<HttpResponse> {
		if (!this.options.isCancelled) return pending;
		return new Promise<HttpResponse>((resolve, reject) => {
			let timer: number | null = null;
			let done = false;
			const finish = (): boolean => {
				if (done) return false;
				done = true;
				if (timer !== null) window.clearTimeout(timer);
				timer = null;
				return true;
			};
			const watch = (): void => {
				timer = window.setTimeout(() => {
					timer = null;
					if (done) return;
					if (!this.cancelled()) return watch();
					finish();
					reject(abandonedError(operation, pending, budgetMs));
				}, CANCEL_POLL_MS);
			};
			pending.then(
				(res) => {
					if (finish()) resolve(res);
				},
				(error: unknown) => {
					if (finish()) reject(error instanceof Error ? error : new Error(String(error)));
				},
			);
			watch();
		});
	}

	/** Sleeps `ms`, returning early once the caller asks to stop. */
	private async backoff(ms: number): Promise<void> {
		if (!this.options.isCancelled) return this.sleep(ms);
		for (let left = ms; left > 0 && !this.cancelled(); left -= CANCEL_POLL_MS) {
			await this.sleep(Math.min(left, CANCEL_POLL_MS));
		}
	}

	private slowTransferSeen(operation: string, bytes: number): void {
		if (this.transferScale >= MAX_TRANSFER_SCALE) return;
		this.transferScale *= 2;
		this.options.logger.info(
			`${operation} of ${Math.round(bytes / 1024)} KiB timed out: allowing ${this.transferScale}× more time for transfers from now on`,
		);
	}
}

/**
 * The error for a request the caller stopped waiting for. It settles when the
 * request is really over: when it answers or fails, or, if the HTTP layer gave
 * up on it with a timeout of its own, when that one's request is over.
 */
function abandonedError(operation: string, pending: Promise<HttpResponse>, budgetMs: number): SyncError {
	const error = new SyncError("timeout", `${operation}: stopped waiting for the request (sync was stopped)`, { reason: CANCELLED_REASON });
	error.settled = pending.then(
		() => undefined,
		(thrown: unknown) => (thrown instanceof SyncError && thrown.settled ? thrown.settled : undefined),
	);
	error.budgetMs = budgetMs;
	return error;
}

function isRevision(value: unknown): value is DriveRevision {
	if (typeof value !== "object" || value === null) return false;
	const { id, modifiedTime } = value as { id?: unknown; modifiedTime?: unknown };
	return typeof id === "string" && id.length > 0 && typeof modifiedTime === "string";
}

/** Allowance for latency and server work; also the shortest transfer timeout. */
const TRANSFER_BASE_MS = 60_000;
/** Assumed worst-case throughput before any timeout was seen: a weak mobile link (≈ 256 kbit/s). */
const TRANSFER_MIN_BYTES_PER_S = 32 * 1024;
/**
 * The ceiling always leaves room for a transfer at this rate (≈ 128 kbit/s, a
 * poor mobile link), up to TRANSFER_MAX_MS: once a timeout has doubled the
 * budget, such a transfer fits however large the file. The ceiling never
 * drops below 30 min, so smaller transfers keep room to stretch further.
 */
const TRANSFER_FLOOR_BYTES_PER_S = 16 * 1024;
const TRANSFER_CEILING_MIN_MS = 30 * 60_000;
/**
 * No single request may run longer than this. (Pause, stop and unload do not
 * wait for it: they abandon the request, whose path stays locked until it
 * ends.) Larger files need a faster link; resuming an interrupted upload in
 * chunks is not implemented, so a slower link cannot move them at all.
 */
const TRANSFER_MAX_MS = 3 * 3_600_000;

/**
 * Timeout for a request that moves `bytes` of file content. Obsidian's
 * requestUrl reports no progress, so a slow transfer cannot be told from a
 * stuck one: the budget assumes a slow link (`scale` stretches it further
 * after timeouts), bounded by a floor for small files and a size-dependent
 * ceiling against hung requests. A timeout does not stop the request, so a
 * tight budget saves nothing; it would only make a large file fail on every
 * attempt.
 */
export function transferTimeout(bytes: number, scale = 1): number {
	const size = Math.max(0, bytes);
	const sizeMs = (size / TRANSFER_MIN_BYTES_PER_S) * 1000 * Math.max(1, scale);
	const floorRateMs = TRANSFER_BASE_MS + (size / TRANSFER_FLOOR_BYTES_PER_S) * 1000;
	const ceiling = Math.min(TRANSFER_MAX_MS, Math.max(TRANSFER_CEILING_MIN_MS, floorRateMs));
	return Math.ceil(Math.min(ceiling, TRANSFER_BASE_MS + sizeMs));
}
