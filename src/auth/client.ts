import type { OAuthClient } from "./google";

// Replaced at build time by esbuild (see esbuild.config.mjs). Absent in tests.
declare const __SYNX_GOOGLE_CLIENT_ID__: string | undefined;
declare const __SYNX_GOOGLE_CLIENT_SECRET__: string | undefined;

/**
 * The Google OAuth client of this build ("TVs and Limited Input devices"
 * type). It is injected when building instead of being committed, so forks
 * and local builds use their own Google Cloud project. Empty when missing:
 * sign-in then explains that the build is not configured.
 */
export const BUILT_IN_CLIENT: OAuthClient = {
	id: typeof __SYNX_GOOGLE_CLIENT_ID__ === "string" ? __SYNX_GOOGLE_CLIENT_ID__ : "",
	secret: typeof __SYNX_GOOGLE_CLIENT_SECRET__ === "string" ? __SYNX_GOOGLE_CLIENT_SECRET__ : "",
};
