import { cleanName } from "./memberSettings";

const COLOURS = ["#e5484d", "#f76b15", "#d6a000", "#46a758", "#12a594", "#0090ff", "#8e4ec6", "#d6409f"] as const;
type Colour = typeof COLOURS[number];
export type Person = { session: string; name: string; colour: Colour };

export function person(session: string, name: unknown): Person {
	let hash = 0;
	for (let i = 0; i < session.length; i++) hash = Math.imul(hash, 31) + session.charCodeAt(i) | 0;
	return { session, name: cleanName(name) || "Another device", colour: COLOURS[(hash >>> 0) % COLOURS.length]! };
}

function initials(name: string): string {
	const words = name.split(/\s+/).map(word => word.match(/[\p{L}\p{N}]/gu)).filter(word => word !== null);
	const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : (words[0] ?? [...name]).slice(0, 2);
	return letters.join("").toUpperCase() || "?";
}

export function textColour(hex: Colour): string {
	const [r, g, b] = [1, 3, 5].map(i => {
		const c = parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	return (luminance + 0.05) ** 2 > 1.05 * 0.05 ? "#000" : "#fff";
}

export function createAvatars(jump: (session: string) => void) {
	let header: HTMLElement | undefined;
	let floating: HTMLElement | undefined;
	let key: string | undefined;
	const clear = () => {
		header?.remove();
		floating?.remove();
		header = floating = undefined;
		key = undefined;
	};
	return {
		clear,
		show(view: HTMLElement, people: Person[]) {
			const actions = view.querySelector(".view-header .view-actions");
			if (!people.length || !actions) { clear(); return; }
			const next = JSON.stringify(people);
			if (header?.parentElement === actions && floating?.parentElement === view && key === next) return;
			clear();
			const doc = view.ownerDocument;
			const createGroup = (className: string) => {
				const group = doc.createElement("div");
				group.className = className;
				group.setAttribute("role", "group");
				group.setAttribute("aria-label", "Devices in this note");
				const add = (button: HTMLElement, name: string, text: string, p?: Person) => {
					button.className = "ownsync-avatar";
					button.setAttribute("aria-label", name);
					button.setAttribute("data-tooltip-position", "bottom");
					const face = doc.createElement("span");
					face.className = "ownsync-avatar-face";
					face.textContent = text;
					if (p) {
						face.style.backgroundColor = p.colour;
						face.style.color = textColour(p.colour);
					} else face.classList.add("ownsync-avatar-more");
					button.append(face);
					group.append(button);
				};
				for (const p of people.slice(0, 3)) {
					const button = doc.createElement("button");
					button.type = "button";
					button.addEventListener("click", () => jump(p.session));
					add(button, p.name, initials(p.name), p);
				}
				const overflow = people.length - 3;
				if (overflow > 0) add(doc.createElement("div"), `+${overflow} more devices`, `+${overflow}`);
				return group;
			};
			header = createGroup("ownsync-avatars");
			floating = createGroup("ownsync-avatars ownsync-avatars-float");
			actions.prepend(header);
			view.append(floating);
			key = next;
		},
	};
}
