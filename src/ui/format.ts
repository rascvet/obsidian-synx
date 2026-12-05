import { needsAttention, type SyncPhase, type SyncStatus } from "../sync/SyncController";
import type { ActionType, PlanWarning } from "../sync/types";

/**
 * Whether the user is needed (the indicator's badge, the panel's
 * announcement): something in the sync status, or a settings file that cannot
 * be read. The latter also while sync goes on with the settings in use: no
 * change to the settings can be saved until it is fixed.
 */
export function attentionNeeded(status: SyncStatus, settingsProblem: boolean): boolean {
	return settingsProblem || needsAttention(status);
}

/** What a conflict copy holds (SyncStatus.conflicts). A record without a kind is the usual one. */
export type ConflictKind = "local-copy" | "recovered";

export function conflictKind(conflict: SyncStatus["conflicts"][number]): ConflictKind {
	return "kind" in conflict && conflict.kind === "recovered" ? "recovered" : "local-copy";
}

export const PHASE_LABEL: Record<SyncPhase, string> = {
	"logged-out": "Not signed in",
	"needs-setup": "Setup needed",
	idle: "Synced",
	syncing: "Syncing",
	paused: "Paused",
	offline: "Offline",
	"auth-error": "Sign-in needed",
	error: "Sync error",
	blocked: "Not syncing",
};

/** Lucide icon names bundled with Obsidian. */
export const PHASE_ICON: Record<SyncPhase, string> = {
	"logged-out": "log-in",
	"needs-setup": "folder-plus",
	idle: "cloud",
	syncing: "refresh-cw",
	paused: "pause-circle",
	offline: "cloud-off",
	"auth-error": "alert-triangle",
	error: "alert-triangle",
	blocked: "ban",
};

/**
 * The label for a status. "Synced" only once a sync has finished: before
 * that (starting up, or startup never got that far) it would be a false
 * reassurance.
 */
export function phaseLabel(status: SyncStatus): string {
	if (status.phase === "idle" && status.lastSyncAt === null) return "Not synced yet";
	return PHASE_LABEL[status.phase];
}

/** Severity drives the indicator's colour: critical states must be visible without opening anything. */
export function phaseSeverity(status: SyncStatus): "ok" | "warning" | "error" {
	const { phase } = status;
	if (phase === "auth-error" || phase === "error" || phase === "needs-setup" || phase === "blocked") return "error";
	if (status.heldDeletions.length) return "warning";
	// "Synced, N files not synced": the colour must not say all is well while files fail
	// (an unreadable cloud placeholder, a full disk) or wait, long before they reach the badge.
	if (phase === "idle" && status.problems.length) return "warning";
	return "ok";
}

export function relativeTime(at: number, now: number = Date.now()): string {
	const seconds = Math.round((now - at) / 1000);
	if (seconds < 0) {
		const ahead = -seconds;
		if (ahead < 60) return `in ${ahead} s`;
		return `in ${Math.round(ahead / 60)} min`;
	}
	if (seconds < 10) return "just now";
	if (seconds < 60) return `${seconds} s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return new Date(at).toLocaleString();
}

export function clockTime(at: number): string {
	return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

const COUNT_LABELS: [ActionType[], string, string][] = [
	[["upload-new", "upload"], "uploaded", "uploaded"],
	[["download"], "downloaded", "downloaded"],
	[["rename-remote", "rename-local", "move-local"], "renamed", "renamed"],
	[["delete-local", "delete-remote"], "deleted", "deleted"],
	[["resolve-duplicate"], "duplicate fixed", "duplicates fixed"],
];

export function summarizeCounts(counts: Partial<Record<ActionType, number>>, conflicts = 0): string {
	const parts: string[] = [];
	for (const [types, one, many] of COUNT_LABELS) {
		const n = types.reduce((sum, type) => sum + (counts[type] ?? 0), 0);
		if (n) parts.push(`${n} ${n === 1 ? one : many}`);
	}
	if (conflicts) parts.push(`${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`);
	return parts.length ? parts.join(", ") : "no changes";
}

export function describeWarning(warning: PlanWarning): { path: string; text: string } | null {
	switch (warning.type) {
		case "unsafe-remote-name":
			return { path: warning.name, text: `Not synced: the name cannot be used on this device (${warning.reason})` };
		case "case-collision":
			return { path: warning.path, text: `Not synced: "${warning.otherPath}" differs only in letter case` };
		case "unsyncable-remote":
			return { path: warning.path, text: "Not synced: the Google Drive item is not a regular file" };
		case "rename-target-taken":
			return { path: warning.path, text: `Waiting to be renamed to "${warning.target}", which is taken` };
		default:
			return null;
	}
}

/** The question asked before the first link merges this vault into an existing Drive folder (K7). */
export interface JoinPrompt {
	folderId: string;
	text: string;
}

/** The join question for a status that asks it; null otherwise. */
export function joinPrompt(status: Pick<SyncStatus, "reason" | "details">, rootFolderName: string): JoinPrompt | null {
	if (status.reason !== "confirm-join" || !status.details) return null;
	const { folderId, name, createdTime } = status.details;
	if (typeof folderId !== "string" || !folderId) return null;
	const created = typeof createdTime === "string" && createdTime ? new Date(createdTime) : null;
	const when = created && Number.isFinite(created.getTime()) ? ` (created ${created.toLocaleDateString()})` : "";
	return {
		folderId,
		text:
			`${rootFolderName}/${String(name ?? "")} already exists on Google Drive${when}. Sync this vault with it? ` +
			"Files on both sides are kept; same-named files that differ are saved as conflict copies.",
	};
}
