import { Setting, setIcon } from "obsidian";
import { shown, type Flow, type List, type Result } from "./flow";
import { actionButton, emptyBody } from "./listModal";

export type ResolveChoice = "mine" | "theirs" | "both";

export interface ResolvePart {
	id: string;
	mine: string;
	theirs: string;
	mineDevice: string;
	theirsDevice: string;
	line?: number;
}

interface ResolveHost {
	parts(): Promise<readonly ResolvePart[] | undefined>;
	done?(parts:readonly ResolvePart[]):Promise<Result>;
	resolve(part: ResolvePart, choice: ResolveChoice): Promise<Result>;
}

export const summaryText = (count: number): string =>
	count === 1
		? "1 part was changed on both devices"
		: `${count} parts were changed on both devices`;

export function partHeading(index: number, total: number, line?: number): string {
	const base = `Part ${index + 1} of ${total}`;
	return typeof line === "number" && Number.isInteger(line) && line > 0
		? `${base} · line ${line}`
		: base;
}

const CHOICES: readonly [ResolveChoice, string][] = [
	["mine", "Keep Mine"],
	["theirs", "Keep Theirs"],
	["both", "Keep Both"],
];

export const resolveList = (host: ResolveHost): List<ResolvePart> => ({
	title: "Conflicted note parts",
	empty: "All conflicted parts resolved.",
	load: () => host.parts(),
	key: p => JSON.stringify([p.id, p.mine, p.theirs, p.mineDevice, p.theirsDevice, p.line ?? 0]),
	name: p => p.id,
	detail: () => "",
	all: host.done ? [{label:()=>'Done',run:parts=>host.done!(parts),done:'Part resolved.'}] : [],
    each: CHOICES.map(([choice, text]) => ({
		label: () => text,
		when: choice === "both" ? ([p]) => !!p?.mine && !!p.theirs : undefined,
		run: ([p]) => host.resolve(p!, choice),
		done: "Part resolved.",
	})),
});

function renderSide(parent: HTMLElement, role: "Mine" | "Theirs", text: string, device: string): void {
	const sideEl = parent.createDiv({ cls: "ownsync-side" });
	const headerEl = sideEl.createDiv({ cls: "setting-item-name" });
	headerEl.createSpan({ text: role });
	const cleanDevice = shown(device);
	if (cleanDevice) {
		headerEl.createSpan({ text: " · " });
		headerEl.createEl("bdi", { text: cleanDevice, attr: { dir: "auto" } });
	}
	if (!text.length) {
		sideEl.createDiv({ text: "Deleted", cls: "setting-item-description" });
		return;
	}
	sideEl.createDiv({
		text,
		cls: "ownsync-shown",
		attr: { dir: "auto", role: "region", "aria-label": cleanDevice ? `${role} (${cleanDevice})` : role },
	});
}

/** Mounts a collapsed-by-default resolve banner into `containerEl` above the note editor. */
export function mountResolveBanner(containerEl: HTMLElement, flow: Flow<ResolvePart>, before?: Element, loadOnMount = true) {
	let expanded = false;
	const rootEl = containerEl.createEl("section", {
		cls: "ownsync-resolve",
		attr: { "aria-label": "Conflicted note parts" },
	});
	if (before) before.before(rootEl);
	else containerEl.addClass("ownsync-resolve-wrapper");
	const statusEl = rootEl.createDiv({
		attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
	});
	const toggleBtn = rootEl.createEl("button", {
		attr: { type: "button", "aria-expanded": "false", hidden: "" },
	});
	const toggleIcon = toggleBtn.createSpan();
	const toggleLabel = toggleBtn.createSpan();
	const bodyEl = rootEl.createDiv();

	const draw = () => {
		const items = flow.items;
		const msg = flow.message === "Part resolved." && flow.hasPage
			? (items.length ? `Part resolved. ${summaryText(items.length)}.` : "All conflicted parts resolved.")
			: flow.message;
		statusEl.setText(flow.busy ? "Applying…" : msg);
		toggleBtn.hidden = !items.length;
		if (!items.length) {
			expanded = false;
			bodyEl.empty();
			return;
		}
		toggleBtn.setAttribute("aria-expanded", String(expanded));
		setIcon(toggleIcon, expanded ? "chevron-down" : "chevron-right");
		toggleLabel.setText(summaryText(items.length));
		emptyBody(bodyEl, () => {
			if (!expanded) return;
			for (let i = 0; i < items.length; i++) {
				const part = items[i]!;
				const partEl = bodyEl.createDiv({ cls: "ownsync-resolve-part" });
				new Setting(partEl).setName(partHeading(i, items.length, part.line)).setHeading();
				renderSide(partEl, "Mine", part.mine, part.mineDevice);
				renderSide(partEl, "Theirs", part.theirs, part.theirsDevice);
				const actions = new Setting(partEl);
				actions.controlEl.addClass("ownsync-resolve-actions");
				for (const action of flow.list.each) actionButton(actions, flow, action, [part]);
            }
            if(flow.list.all?.length){const done=new Setting(bodyEl);done.settingEl.addClass("ownsync-resolve-done");for(const action of flow.list.all)actionButton(done,flow,action,items)}
		});
	};

	toggleBtn.addEventListener("click", () => {
		expanded = !expanded;
		draw();
	});

	flow.redraw = draw;
	if (flow.busy || !loadOnMount) draw();
	else void flow.refresh();

	return {
		element: rootEl,
		isExpanded: () => expanded,
		destroy: () => {
			flow.close();
			rootEl.empty();
			rootEl.remove();
			if (!before && !containerEl.querySelector(":scope > .ownsync-resolve")) {
				containerEl.removeClass("ownsync-resolve-wrapper");
			}
		},
	};
}
