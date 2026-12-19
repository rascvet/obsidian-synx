// Minimal stand-in for the "obsidian" module so core modules can be tested in Node.
export function requestUrl(): never {
	throw new Error("requestUrl is not available in tests");
}

export function normalizePath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/|\/$/g, "");
}

export const Platform = { isMobile: false, isWin: false, isMacOS: false, isIosApp: false, isAndroidApp: false };

// Only their identity matters to the code under test (`instanceof`).
export class TFile {}
export class TFolder {}
