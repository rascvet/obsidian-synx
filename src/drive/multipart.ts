const encoder = new TextEncoder();

/**
 * Builds a `multipart/related` body (JSON metadata + binary media) for Drive's
 * `uploadType=multipart`. Returns the body and the matching Content-Type.
 */
export function buildMultipartBody(
	metadata: object,
	media: ArrayBuffer,
	mediaType: string,
	boundary: string = randomBoundary(),
): { body: ArrayBuffer; contentType: string } {
	const head = encoder.encode(
		`--${boundary}\r\n` +
			"Content-Type: application/json; charset=UTF-8\r\n\r\n" +
			`${JSON.stringify(metadata)}\r\n` +
			`--${boundary}\r\n` +
			`Content-Type: ${mediaType}\r\n\r\n`,
	);
	const tail = encoder.encode(`\r\n--${boundary}--`);
	const out = new Uint8Array(head.length + media.byteLength + tail.length);
	out.set(head, 0);
	out.set(new Uint8Array(media), head.length);
	out.set(tail, head.length + media.byteLength);
	return { body: out.buffer, contentType: `multipart/related; boundary=${boundary}` };
}

export function randomBoundary(random: () => number = Math.random): string {
	let s = "synx_";
	for (let i = 0; i < 24; i++) s += Math.floor(random() * 36).toString(36);
	return s;
}
