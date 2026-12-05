import { extensionOf } from "../util/paths";

const TYPES: Record<string, string> = {
	md: "text/markdown",
	txt: "text/plain",
	canvas: "application/json",
	json: "application/json",
	css: "text/css",
	csv: "text/csv",
	html: "text/html",
	js: "text/javascript",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	bmp: "image/bmp",
	ico: "image/x-icon",
	pdf: "application/pdf",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	flac: "audio/flac",
	webm: "video/webm",
	mp4: "video/mp4",
	mov: "video/quicktime",
	mkv: "video/x-matroska",
	zip: "application/zip",
};

/**
 * MIME type for uploads. Never a Google Docs type, so Drive never converts the
 * file (conversion would drop md5Checksum and break round-tripping).
 */
export function mimeTypeFor(path: string): string {
	return TYPES[extensionOf(path)] ?? "application/octet-stream";
}

export const FOLDER_MIME = "application/vnd.google-apps.folder";

export function isGoogleAppsType(mimeType: string | undefined): boolean {
	return !!mimeType && mimeType.startsWith("application/vnd.google-apps.");
}
