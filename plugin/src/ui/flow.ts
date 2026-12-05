// One thing at a time: a screen shows what the host has now, one action runs, then the list is read again.
// The host keeps one flow per screen, so a running action outlives the window that started it.
export type Result = "done" | "changed" | "failed" | "no room" | "offline" | { partly: readonly string[] };
type ResultCode = Exclude<Result, { partly: readonly string[] }>;
export type Page<T> = readonly T[] | { items: readonly T[]; next?: string };

export interface Action<T> {
	label(items: readonly T[]): string;
	when?(items: readonly T[]): boolean;
	/** A question to confirm first. Without it the action runs at once. */
	ask?(items: readonly T[]): string;
	run(items: readonly T[]): Promise<Result>;
	done: string;
	kind?: "primary" | "danger";
}

export interface List<T> {
	title: string;
	empty: string;
	/** An unavailable read may leave the screen without a page. */
	load(cursor?: string): Promise<Page<T> | undefined>;
	/** Changes when anything shown about the item changes: an action is only ever run on what was on screen. */
	key(item: T): string;
	name(item: T): string;
	detail(item: T): string;
	preview?(item: T): Promise<string | undefined>;
	selectablePreview?: boolean;
	open?: { label: string; list(item: T): List<unknown> };
	back?: () => List<unknown>;
	each: readonly Action<T>[];
	all?: readonly Action<T>[];
}

// Characters that can make a name read in another order than it is written.
const ORDER = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
export const shown = (text: string) => text.replace(ORDER, "");

export const CHANGED = "This changed in the meantime. Look again and choose once more.";
export const FAILED = "That didn't work. Nothing was changed.";
export const NO_ROOM = "There's no room for this file on this device.";
export const OFFLINE = "You're offline. Connect to try again.";
export const LOAD_FAILED = "Couldn't load this. Try again.";
export const UNKNOWN = "Couldn't confirm this. Check before trying again.";

export const RESULTS: Record<ResultCode, string> = {
	done: "",
	changed: CHANGED,
	failed: FAILED,
	"no room": NO_ROOM,
	offline: OFFLINE,
};

export const isOfflineError = (e: unknown) =>
	typeof e === "object" && e !== null && (e as { offline?: unknown }).offline === true;

export function formatResult(result: unknown, done: string): string {
	if (result === "done") return done;
	if (typeof result === "object" && result !== null && Array.isArray((result as { partly?: unknown }).partly)) {
		const names = (result as { partly: unknown[] }).partly
			.filter((x): x is string => typeof x === "string")
			.map(shown)
			.filter(Boolean);
		if (names.length) return `Done, except: ${names.join(", ")}.`;
	}
	return typeof result === "string" && Object.prototype.hasOwnProperty.call(RESULTS, result)
		? RESULTS[result as ResultCode]
		: UNKNOWN;
}

export class Flow<T> {
	items: readonly T[] = [];
	next?: string;
	asking?: { action: Action<T>; items: readonly T[] };
	busy = false;
	loading = false;
	loadFailed = false;
	hasPage = false;
	private loadMessage = "";
	private actionMessage = "";
	get message() { return this.loadMessage || this.actionMessage; }
	/** The open window's redraw; without a window a result is told as a notice. */
	redraw?: () => void;
	private loadSeq = 0;

	constructor(public list: List<T>, private readonly tell: (message: string) => void) {}

	private sameItems(a: readonly T[], b: readonly T[]) {
		return a.length === b.length && a.every((x, i) => this.list.key(x) === this.list.key(b[i]!));
	}

	private failLoad(cursor: string | undefined, e: unknown, keepMessage: boolean) {
		this.loading = false;
		this.loadFailed = true;
		if (!cursor) {
			this.hasPage = false;
			this.items = [];
			this.next = undefined;
		}
		if (!keepMessage) this.loadMessage = isOfflineError(e) ? OFFLINE : LOAD_FAILED;
		this.redraw?.();
	}

	private applyPage(page: Page<T>, append: boolean) {
		this.loading = false;
		this.loadFailed = false;
		this.hasPage = true;
		this.loadMessage = "";
		const items = Array.isArray(page) ? page : (page as { items: readonly T[] }).items;
		this.next = Array.isArray(page) ? undefined : (page as { next?: string }).next;
		this.items = append ? [...this.items, ...items] : items;
		const keys = new Set(this.items.map(item => this.list.key(item)));
		if (this.asking && !this.asking.items.every(item => keys.has(this.list.key(item)))) {
			this.asking = undefined;
			this.actionMessage = CHANGED;
		}
		this.redraw?.();
	}

	setList(list: List<T>) {
		if (this.busy) return;
		this.list = list;
		this.hasPage = false;
		this.asking = undefined;
		this.actionMessage = "";
		this.loadMessage = "";
		this.items = [];
		this.next = undefined;
		return this.refresh();
	}

	refresh(cursor?: string, keepMessage = false): Promise<void> | undefined {
		if (this.busy) return;
		const seq = ++this.loadSeq;
		this.loading = true;
		this.loadFailed = false;
		this.redraw?.();
		return Promise.resolve()
			.then(() => this.list.load(cursor))
			.then(
				page => {
					if (seq !== this.loadSeq) return;
					if (page === undefined) this.clearPage();
					else this.applyPage(page, !!cursor);
				},
				e => { if (seq === this.loadSeq) this.failLoad(cursor, e, keepMessage); },
			);
	}

	async press(action: Action<T>, items: readonly T[]) {
		if (this.busy || !items.length || (action.ask && !this.redraw)) return;
		this.actionMessage = "";
		this.loadMessage = "";
		if (action.ask && !(this.asking?.action === action && this.sameItems(this.asking.items, items))) {
			this.asking = { action, items };
			this.redraw?.();
			return;
		}
		this.asking = undefined;
		this.busy = true;
		this.redraw?.();
		const result: unknown = await Promise.resolve()
			.then(() => action.run(items))
			.catch(e => isOfflineError(e) ? "offline" : undefined);
		this.busy = false;
		this.actionMessage = formatResult(result, action.done);
		if (this.redraw) await this.refresh(undefined, true);
		else this.tell(this.message);
	}

	cancel() {
		this.asking = undefined;
		this.redraw?.();
	}

	clearPage() {
		this.loadSeq++;
		this.loading = this.loadFailed = this.hasPage = false;
		this.loadMessage = "";
		this.items = [];
		this.next = undefined;
		this.asking = undefined;
		this.redraw?.();
	}

	close() {
		this.loadSeq++;
		this.loading = false;
		this.redraw = undefined;
		this.asking = undefined;
		this.actionMessage = "";
		this.loadMessage = "";
	}
}
