import { test } from "node:test";
import assert from "node:assert/strict";
import { belongsToNote, deletedWhenLabel, diffLines, keepCopies, mergeCopies, restoreDeletedPrompt, restorePath, whenLabel, whenLabels, type Copy } from "../src/historyRules";

const HOUR = 60 * 60_000;
const now = new Date(2026, 10, 22, 15, 0).getTime();
const copy = (hoursAgo: number, path = "a.md", size = 10, deleted = false): Copy =>
	({ path, time: now - hoursAgo * HOUR, size, deleted });

test("every copy from the last 24 hours stays", () => {
	const copies = [copy(0.1), copy(1), copy(5), copy(24)];
	assert.deepEqual(keepCopies(copies, now), copies);
});

test("older copies keep the newest per local calendar day and note", () => {
	const keep = [copy(23), copy(29), copy(30, "b.md"), copy(40), copy(24 * 30)];
	const drop = [copy(30), copy(31), copy(42), copy(24 * 30 + 1)];
	assert.deepEqual(keepCopies([...drop, ...keep].reverse(), now), keep);
});

test("local history follows a restored note's ID and a different occupant keeps its own daily copy", () => {
	const first = { ...copy(29), noteId: "first", gone: true };
	const moved = { ...copy(28, "new.md"), noteId: "first" };
	const occupant = { ...copy(30), noteId: "other" };
	assert.ok(belongsToNote(first, "new.md", "first"));
	assert.ok(!belongsToNote(first, "a.md", "other"));
	assert.ok(belongsToNote(copy(1), "a.md", "other")); // path-only local history
	assert.ok(!belongsToNote({ ...copy(1), gone: true }, "a.md", "other"));
	assert.deepEqual(keepCopies([first, moved, occupant], now), [moved, occupant]);
});

test("recently deleted notes are kept for 30 days without daily thinning", () => {
	const keep = [copy(25, "a.md", 10, true), copy(28, "a.md", 10, true), copy(24 * 30, "a.md", 10, true)];
	const expired = copy(24 * 30 + 1, "a.md", 10, true);
	assert.deepEqual(keepCopies([expired, ...keep], now), keep);
});

test("the shared size cap evicts oldest entries first", () => {
	const newest = copy(1, "b.md", 40, true);
	const next = copy(2, "c.md", 60);
	assert.deepEqual(keepCopies([copy(4, "a.md", 1), next, copy(3, "c.md", 40), newest], now, 100), [newest, next]);
	assert.deepEqual(keepCopies([copy(4, "a.md", 10), next, newest], now, 90), [newest]);
});

test("time labels use the local calendar, including across months and years", () => {
	assert.equal(whenLabel(now - HOUR / 2, now), "Today 14:30");
	assert.equal(whenLabel(new Date(2026, 10, 21, 9, 5).getTime(), now), "Yesterday 09:05");
	assert.equal(whenLabel(new Date(2026, 9, 1, 18, 30).getTime(), now), "2026-10-01 18:30");
	assert.equal(whenLabel(new Date(2025, 11, 31, 23, 55).getTime(), new Date(2026, 0, 1, 0, 5).getTime()), "Yesterday 23:55");
});

test("copies that share a minute with a neighbour show seconds, the rest don't", () => {
	const at = (h: number, m: number, sec: number) => new Date(2026, 10, 22, h, m, sec).getTime();
	assert.deepEqual(whenLabels([at(21, 21, 50), at(21, 21, 30), at(21, 21, 5), at(21, 20, 59), at(9, 5, 0)], now),
		["Today 21:21:50", "Today 21:21:30", "Today 21:21:05", "Today 21:20", "Today 09:05"]);
	assert.deepEqual(whenLabels([new Date(2026, 10, 21, 9, 5, 7).getTime(), new Date(2026, 10, 21, 9, 5, 1).getTime()], now),
		["Yesterday 09:05:07", "Yesterday 09:05:01"]);
	assert.deepEqual(whenLabels([], now), []);
});

test("a deleted note comes back at its old path, or under a new name when another note has it", async () => {
	assert.equal(await restorePath("Notes/Plan.md", () => false), "Notes/Plan.md");
	const taken = new Set(["Notes/Plan.md", "Notes/Plan (restored).md"]);
	assert.equal(await restorePath("Notes/Plan.md", async (path) => taken.has(path)), "Notes/Plan (restored 2).md");
	assert.equal(restoreDeletedPrompt("Notes/Plan.md", "Notes/Plan.md"), "Restore Notes/Plan.md to the vault?");
	assert.equal(restoreDeletedPrompt("Notes/Plan.md", "Notes/Plan (restored).md"),
		'Restore Notes/Plan.md to the vault? A note already has this name, so this one comes back as "Plan (restored)".');
});

test("deleted notes show elapsed time or an unknown time", () => {
	assert.equal(deletedWhenLabel(undefined, now), "Time unknown");
	assert.equal(deletedWhenLabel(now - 59_999, now), "Just now");
	assert.equal(deletedWhenLabel(now - 60_000, now), "1 minute ago");
	assert.equal(deletedWhenLabel(now - 2 * HOUR, now), "2 hours ago");
	assert.equal(deletedWhenLabel(now - 24 * HOUR, now), "1 day ago");
});

test("history merges newest first and prefers local copies within one minute", () => {
	const local = { takenAt: now, text: "A", source: "local" };
	const duplicate = { takenAt: now + 60_000, text: "A", source: "backup" };
	const later = { takenAt: now + 60_001, text: "A", source: "backup" };
	const different = { takenAt: now + 59_000, text: "B", source: "backup" };
	const older = { takenAt: now - HOUR, text: "A", source: "local" };
	assert.deepEqual(mergeCopies([older, local], [duplicate, different, later]), [later, different, local, older]);
});

test("copies within one source also deduplicate, keeping the latest timestamp", () => {
	const first = { takenAt: now, text: "" };
	const latest = { takenAt: now + 100, text: "" };
	const copies = [first, latest];
	assert.deepEqual(mergeCopies(copies, []), [latest]);
	assert.deepEqual(mergeCopies([], copies), [latest]);
});

test("the restore diff keeps a common subsequence and reports changes from Now to the copy", () => {
	assert.deepEqual(diffLines("heading\nold\nkeep\nkeep\ncurrent end\n", "heading\nkeep\nnew\nkeep\ncopy end\n"), {
		added: 2, removed: 2,
		changes: [
			{ type: "removed", text: "old" },
			{ type: "added", text: "new" },
			{ type: "removed", text: "current end" },
			{ type: "added", text: "copy end" },
		],
	});
});

test("the restore diff handles empty notes, line endings and a missing final newline", () => {
	assert.deepEqual(diffLines("", "first"), { added: 1, removed: 0, changes: [{ type: "added", text: "first" }] });
	assert.deepEqual(diffLines("first", ""), { added: 0, removed: 1, changes: [{ type: "removed", text: "first" }] });
	assert.deepEqual(diffLines("first\r\nsecond\r\n", "first\nsecond\n"), { added: 0, removed: 0, changes: [] });
	assert.deepEqual(diffLines("first\n", "first"), { added: 0, removed: 1, changes: [{ type: "removed", text: "" }] });
});

test("the restore diff caps line count, table size and text size while allowing small changes in long notes", () => {
	assert.equal(diffLines("x\n".repeat(5_000), "y"), undefined);
	assert.equal(diffLines("x\n".repeat(2_000), "y\n".repeat(2_000)), undefined);
	assert.equal(diffLines("x".repeat(2 * 1024 * 1024), "y"), undefined);
	const prefix = "x\n".repeat(4_999);
	assert.deepEqual(diffLines(prefix + "old", prefix + "new"), {
		added: 1, removed: 1, changes: [{ type: "removed", text: "old" }, { type: "added", text: "new" }],
	});
});

test("folder restore includes descendants, preserves neighbouring folders, and reports each failed file", async () => {
	const { deletedFolders, restoreFolder } = await import("../src/historyRules");
	const paths = ["Work/A.md", "Work/Plans/B.md", "Work/chart.png", "Working/C.md", "Root.md"];
	const folders = deletedFolders(paths.map(path => ({path})));
	assert.deepEqual(folders.get(""), [{path: "Root.md"}]);
	const selected = folders.get("Work")!;
	const called: string[] = [];
	const result = await restoreFolder(selected, async ({path}) => {
		called.push(path);
		if (path.endsWith("B.md")) throw new Error("File unavailable.");
	});
	assert.deepEqual(called, paths.slice(0, 3));
	assert.deepEqual(result, {completed: 2, failed: [{path: "Work/Plans/B.md", reason: "File unavailable."}]});
});
