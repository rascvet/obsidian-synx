/**
 * Incremental MD5 (RFC 1321).
 *
 * Used for content identity only (Google Drive exposes `md5Checksum` for every
 * binary file), never for anything security related. Implemented here because
 * WebCrypto does not offer MD5 and the plugin must run on mobile without Node.
 */

const S = new Uint8Array([
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

// K[i] = floor(abs(sin(i + 1)) * 2^32), hardcoded to avoid relying on Math.sin precision.
const K = new Int32Array([
	0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
	0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
	0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
	0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
	0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
	0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
	0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
	0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

const HEX = "0123456789abcdef";

/** MD5 of zero bytes. Drive may omit md5Checksum for empty files. */
export const EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e";

export class Md5 {
	private readonly state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
	private readonly block = new Uint8Array(64);
	private readonly words = new Int32Array(16);
	private blockLength = 0;
	private totalLength = 0;
	private finished = false;

	update(data: Uint8Array): this {
		if (this.finished) throw new Error("Md5: update() after digest()");
		this.totalLength += data.length;
		this.feed(data);
		return this;
	}

	digestHex(): string {
		if (this.finished) throw new Error("Md5: digest() called twice");
		const bytes = this.totalLength;
		const padLength = this.blockLength < 56 ? 56 - this.blockLength : 120 - this.blockLength;
		const tail = new Uint8Array(padLength + 8);
		tail[0] = 0x80;
		// Message length in bits as a 64-bit little-endian integer.
		const lo = (bytes * 8) % 0x100000000;
		const hi = Math.floor(bytes / 0x20000000);
		for (let i = 0; i < 4; i++) {
			tail[padLength + i] = (lo >>> (8 * i)) & 0xff;
			tail[padLength + 4 + i] = (hi >>> (8 * i)) & 0xff;
		}
		this.feed(tail);
		this.finished = true;

		let out = "";
		for (let i = 0; i < 4; i++) {
			const word = this.state[i] ?? 0;
			for (let j = 0; j < 4; j++) {
				const byte = (word >>> (8 * j)) & 0xff;
				out += (HEX[byte >>> 4] ?? "") + (HEX[byte & 0x0f] ?? "");
			}
		}
		return out;
	}

	private feed(data: Uint8Array): void {
		let offset = 0;
		if (this.blockLength > 0) {
			const take = Math.min(64 - this.blockLength, data.length);
			this.block.set(data.subarray(0, take), this.blockLength);
			this.blockLength += take;
			offset = take;
			if (this.blockLength < 64) return;
			this.processBlock(this.block, 0);
			this.blockLength = 0;
		}
		while (offset + 64 <= data.length) {
			this.processBlock(data, offset);
			offset += 64;
		}
		if (offset < data.length) {
			this.block.set(data.subarray(offset), 0);
			this.blockLength = data.length - offset;
		}
	}

	private processBlock(bytes: Uint8Array, offset: number): void {
		const x = this.words;
		for (let i = 0; i < 16; i++) {
			const o = offset + i * 4;
			x[i] =
				(bytes[o] ?? 0) |
				((bytes[o + 1] ?? 0) << 8) |
				((bytes[o + 2] ?? 0) << 16) |
				((bytes[o + 3] ?? 0) << 24);
		}
		const st = this.state;
		let a = st[0] ?? 0;
		let b = st[1] ?? 0;
		let c = st[2] ?? 0;
		let d = st[3] ?? 0;
		for (let i = 0; i < 64; i++) {
			let f: number;
			let g: number;
			if (i < 16) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) & 15;
			} else if (i < 48) {
				f = b ^ c ^ d;
				g = (3 * i + 5) & 15;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) & 15;
			}
			const s = S[i] ?? 0;
			const sum = (a + f + (K[i] ?? 0) + (x[g] ?? 0)) | 0;
			const next = (b + ((sum << s) | (sum >>> (32 - s)))) | 0;
			a = d;
			d = c;
			c = b;
			b = next;
		}
		st[0] = ((st[0] ?? 0) + a) | 0;
		st[1] = ((st[1] ?? 0) + b) | 0;
		st[2] = ((st[2] ?? 0) + c) | 0;
		st[3] = ((st[3] ?? 0) + d) | 0;
	}
}

/** Synchronous MD5 of a whole buffer. */
export function md5Hex(data: ArrayBuffer | Uint8Array): string {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
	return new Md5().update(bytes).digestHex();
}

const CHUNK = 1 << 20; // 1 MiB

/**
 * MD5 of a buffer that yields to the event loop between chunks so hashing a
 * large attachment does not freeze the UI.
 */
export async function md5HexAsync(
	data: ArrayBuffer | Uint8Array,
	yieldFn: () => Promise<void> = () => new Promise((resolve) => window.setTimeout(resolve, 0)),
): Promise<string> {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
	if (bytes.length <= CHUNK) return md5Hex(bytes);
	const hasher = new Md5();
	for (let offset = 0; offset < bytes.length; offset += CHUNK) {
		hasher.update(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length)));
		if (offset + CHUNK < bytes.length) await yieldFn();
	}
	return hasher.digestHex();
}
