import { test } from "node:test";
import assert from "node:assert/strict";
import { VAULT_SNAPSHOT_PART_BYTES, gunzipVaultSnapshot, gzipVaultSnapshot, packHistory, packVaultSnapshotPart, unpackHistory, unpackVaultSnapshotPart } from "../../../protocol/ownsync";

const encoder = new TextEncoder();
const note = "note-1";
const day = 20_000;
const takenAt = day * 86_400_000 + 1234;
const id = "12".repeat(16);
const header = { id, day, takenAt, partIndex: 0, partCount: 1 };

test("history uses the smallest UTF-8 bucket and round-trips markdown, Unicode and NUL", () => {
	const t = 123;
	const overhead = encoder.encode(JSON.stringify({ v: 1, note, t, text: "" })).length;
	for (const [size, bucket] of [[1024, 1024], [1025, 2048], [2048, 2048], [2049, 4096], [1024 * 1024, 1024 * 1024]] as const) {
		const text = "x".repeat(size - overhead);
		const padded = packHistory(note, t, text)!;
		assert.equal(padded.length, bucket);
		assert.ok(padded.subarray(size).every((byte) => byte === 0));
		assert.deepEqual(unpackHistory(padded, note), { takenAt: t, text });
	}
	const text = "é".repeat(600) + "\n# title\u0000";
	const padded = packHistory(note, t, text)!;
	assert.equal(padded.length, 2048);
	assert.deepEqual(unpackHistory(padded, note), { takenAt: t, text });
	assert.equal(packHistory(note, t, "x".repeat(1024 * 1024 + 1 - overhead)), undefined);
	assert.equal(unpackHistory(padded.subarray(0, 2000), note), undefined);
});

test("history validates the plaintext's version, note, timestamp and UTF-8", () => {
	const now = 10_000;
	const future = now + 5 * 60_000;
	assert.deepEqual(unpackHistory(packHistory(note, future, "")!, note, now), { takenAt: future, text: "" });
	assert.equal(unpackHistory(packHistory(note, future + 1, "")!, note, now), undefined);
	assert.equal(unpackHistory(packHistory(note, now, "")!, "another-note", now), undefined);
	for (const t of [-1, 0.5, NaN, Infinity]) assert.equal(unpackHistory(packHistory(note, t, "")!, note, now), undefined);
	const badVersion = new Uint8Array(1024);
	badVersion.set(encoder.encode(JSON.stringify({ v: 2, note, t: now, text: "" })));
	assert.equal(unpackHistory(badVersion, note, now), undefined);
	const badEncoding = packHistory(note, now, "x")!;
	badEncoding[badEncoding.lastIndexOf("x".charCodeAt(0))] = 0xff;
	assert.equal(unpackHistory(badEncoding, note, now), undefined);
});

test("binary framing uses canonical buckets and preserves trailing zero bytes", () => {
	for (const [length, bucket] of [[5, 65_536], [65_537, 131_072], [524_289, 1_048_576]]) {
		const input = new Uint8Array(length!);
		input.set([0, 255, 17, 0, 0]);
		const packed = packVaultSnapshotPart(header, input);
		assert.equal(packed.length, 36 + bucket!);
		assert.deepEqual(unpackVaultSnapshotPart(packed), { ...header, bytes: input });
	}
	const last = { ...header, partIndex: 1, partCount: 2 };
	const bytes = Uint8Array.of(8, 0, 0);
	const packed = packVaultSnapshotPart(last, bytes);
	assert.equal(packed.length, 36 + VAULT_SNAPSHOT_PART_BYTES);
	assert.deepEqual(unpackVaultSnapshotPart(packed), { ...last, bytes });
	packed[packed.length - 1] = 1;
	assert.throws(() => unpackVaultSnapshotPart(packed), /padding/);
	assert.throws(() => packVaultSnapshotPart({ ...last, partIndex: 0 }, bytes), /header/);
});

test("gzip decoding enforces a byte limit and rejects malformed gzip and UTF-8", async () => {
	const input = "😺".repeat(1024);
	const compressed = await gzipVaultSnapshot(encoder.encode(input));
	assert.equal(await gunzipVaultSnapshot([compressed], 4096), input);
	await assert.rejects(gunzipVaultSnapshot([compressed], 4095), /decompression limit/);
	await assert.rejects(gunzipVaultSnapshot([compressed.subarray(0, -2)]));
	await assert.rejects(gunzipVaultSnapshot([await gzipVaultSnapshot(Uint8Array.of(0xff))]));
});
