import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EMPTY_MD5, Md5, md5Hex, md5HexAsync } from "../src/util/md5";

const MIB = 1 << 20;

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
const nodeMd5 = (data: Uint8Array): string => createHash("md5").update(data).digest("hex");

/** Deterministic PRNG (mulberry32) so a failing case can be reproduced. */
function prng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randomBytes(size: number, seed: number): Uint8Array<ArrayBuffer> {
	const rnd = prng(seed);
	const out = new Uint8Array(size);
	for (let i = 0; i < size; i++) out[i] = Math.floor(rnd() * 256);
	return out;
}

/** Hashes `data` with Md5.update() calls cut at the given offsets. */
function hashInPieces(data: Uint8Array, cuts: readonly number[]): string {
	const hasher = new Md5();
	let start = 0;
	for (const cut of [...cuts, data.length]) {
		hasher.update(data.subarray(start, cut));
		start = cut;
	}
	return hasher.digestHex();
}

describe("md5Hex known vectors (RFC 1321)", () => {
	const vectors: [string, string][] = [
		["", "d41d8cd98f00b204e9800998ecf8427e"],
		["a", "0cc175b9c0f1b6a831c399e269772661"],
		["abc", "900150983cd24fb0d6963f7d28e17f72"],
		["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
		["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
		["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", "d174ab98d277d9f5a5611c2c9f419d9f"],
		[
			"12345678901234567890123456789012345678901234567890123456789012345678901234567890",
			"57edf4a22be3c955ac49da2e2107b67a",
		],
		["The quick brown fox jumps over the lazy dog", "9e107d9d372bb6826bd81d3542a419d6"],
	];

	it.each(vectors)("md5(%j) = %s", (input, expected) => {
		expect(md5Hex(utf8(input))).toBe(expected);
	});

	it.each(vectors)("accepts an ArrayBuffer for %j", (input, expected) => {
		const bytes = utf8(input).slice();
		expect(md5Hex(bytes.buffer)).toBe(expected);
	});

	it("EMPTY_MD5 is the digest of zero bytes", () => {
		expect(md5Hex(new Uint8Array(0))).toBe(EMPTY_MD5);
		expect(md5Hex(new ArrayBuffer(0))).toBe(EMPTY_MD5);
	});

	it("hashes multi-byte UTF-8 text the same as node:crypto", () => {
		const bytes = utf8("Привет, мир! 日本語 😀 Café");
		expect(md5Hex(bytes)).toBe(nodeMd5(bytes));
	});
});

describe("md5Hex against node:crypto", () => {
	it("matches for every size from 0 to 300 bytes (all padding boundaries)", () => {
		for (let size = 0; size <= 300; size++) {
			const data = randomBytes(size, 1000 + size);
			expect(md5Hex(data), `size ${size}`).toBe(nodeMd5(data));
		}
	});

	it("matches for all-zero and all-0xff buffers", () => {
		for (const size of [1, 55, 56, 63, 64, 65, 1000]) {
			expect(md5Hex(new Uint8Array(size))).toBe(nodeMd5(new Uint8Array(size)));
			const ones = new Uint8Array(size).fill(0xff);
			expect(md5Hex(ones)).toBe(nodeMd5(ones));
		}
	});

	it("hashes only the bytes of a view with a non-zero offset", () => {
		const backing = randomBytes(500, 7);
		const view = backing.subarray(3, 260);
		expect(md5Hex(view)).toBe(nodeMd5(view));
		expect(md5Hex(view)).not.toBe(md5Hex(backing));
	});

	it("accepts a Node Buffer (a Uint8Array subclass)", () => {
		const buf = Buffer.from(randomBytes(200, 8));
		expect(md5Hex(buf)).toBe(nodeMd5(buf));
	});

	it.each([MIB - 1, MIB, MIB + 1, 3 * MIB])("matches around the 1 MiB chunk boundary: %i bytes", (size) => {
		const data = randomBytes(size, size);
		expect(md5Hex(data)).toBe(nodeMd5(data));
	});
});

describe("md5HexAsync", () => {
	it.each([0, 1, 64, 1000])("equals md5Hex for small buffers (%i bytes) without yielding", async (size) => {
		const data = randomBytes(size, 31 + size);
		let yields = 0;
		const hash = await md5HexAsync(data, () => {
			yields++;
			return Promise.resolve();
		});
		expect(hash).toBe(md5Hex(data));
		expect(yields).toBe(0);
	});

	it.each([
		[MIB - 1, 0],
		[MIB, 0],
		[MIB + 1, 1],
		[3 * MIB, 2],
		[3 * MIB + 5, 3],
	])("equals md5Hex for %i bytes, yielding %i times between chunks", async (size, expectedYields) => {
		const data = randomBytes(size, 77 + size);
		let yields = 0;
		const hash = await md5HexAsync(data, () => {
			yields++;
			return Promise.resolve();
		});
		expect(hash).toBe(md5Hex(data));
		expect(hash).toBe(nodeMd5(data));
		expect(yields).toBe(expectedYields);
	});

	it("works with the default yield function (window.setTimeout)", async () => {
		const data = randomBytes(2 * MIB + 3, 5);
		await expect(md5HexAsync(data)).resolves.toBe(nodeMd5(data));
	});

	it("accepts an ArrayBuffer", async () => {
		const data = randomBytes(MIB + 10, 6);
		await expect(md5HexAsync(data.buffer, () => Promise.resolve())).resolves.toBe(nodeMd5(data));
	});
});

describe("Md5 incremental update()", () => {
	it("gives the same digest for every two-way split of a 200-byte buffer", () => {
		const data = randomBytes(200, 42);
		const expected = nodeMd5(data);
		for (let cut = 0; cut <= data.length; cut++) {
			expect(hashInPieces(data, [cut]), `cut at ${cut}`).toBe(expected);
		}
	});

	it("gives the same digest when fed one byte at a time", () => {
		const data = randomBytes(300, 43);
		const cuts = Array.from({ length: data.length }, (_, i) => i);
		expect(hashInPieces(data, cuts)).toBe(nodeMd5(data));
	});

	it("gives the same digest for random splits, including empty updates", () => {
		const rnd = prng(2024);
		for (let round = 0; round < 50; round++) {
			const size = Math.floor(rnd() * 5000);
			const data = randomBytes(size, round);
			const cuts: number[] = [];
			let at = 0;
			while (at < size) {
				// Mix empty pieces, sub-block pieces and multi-block pieces.
				at = Math.min(size, at + Math.floor(rnd() * 200));
				cuts.push(at);
			}
			expect(hashInPieces(data, cuts), `round ${round}, size ${size}`).toBe(nodeMd5(data));
		}
	});

	it("gives the same digest for large uneven pieces across the 1 MiB boundary", () => {
		const data = randomBytes(3 * MIB, 9);
		const cuts = [1, 63, 65, MIB - 1, MIB + 1, 2 * MIB - 7, 2 * MIB + 64];
		expect(hashInPieces(data, cuts)).toBe(nodeMd5(data));
	});

	it("supports chaining and refuses to be reused after digest", () => {
		const hasher = new Md5();
		expect(hasher.update(utf8("ab")).update(utf8("c")).digestHex()).toBe("900150983cd24fb0d6963f7d28e17f72");
		expect(() => hasher.update(utf8("d"))).toThrow();
		expect(() => hasher.digestHex()).toThrow();
	});
});
