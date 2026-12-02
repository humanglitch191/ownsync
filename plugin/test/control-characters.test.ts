import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { hasInvalidPathCharacters } from "../src/engine/client/seal.ts";
import { stripUnsafeLiveCharacters } from "../src/ui/live.ts";

const stub = fileURLToPath(new URL("./leave-obsidian.cjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, "ownsync:move-reader": stub }, tryNative: false });
const { sanitizeExportName } = jiti("../src/app/main.ts") as typeof import("../src/app/main.ts");

test("removed-device export replaces the same UTF-16 units", () => {
	const original = /[<>:"|?*\x00-\x1f\\]/g;
	for (let unit = 0; unit <= 0xffff; unit++) {
		const character = String.fromCharCode(unit);
		assert.equal(sanitizeExportName(character), character.replace(original, "_"), String(unit));
	}
});

test("sealed paths reject the same UTF-16 units", () => {
	const original = /[<>:"|?*\x00-\x1f]|[. ]$/;
	for (let unit = 0; unit <= 0xffff; unit++) {
		const character = String.fromCharCode(unit);
		assert.equal(hasInvalidPathCharacters(character), original.test(character), String(unit));
		assert.equal(hasInvalidPathCharacters(character + "a"), original.test(character + "a"), String(unit));
	}
});

test("live inserts sanitize the same Unicode code points and lone surrogates", () => {
	const original = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cs}]|(?![\u200C\u200D])\p{Cf}/gu;
	for (let point = 0; point <= 0x10ffff; point++) {
		const character = String.fromCodePoint(point);
		assert.equal(stripUnsafeLiveCharacters(character), character.replace(original, ""), String(point));
	}
});
