/** Show plain text for the user's normal copy shortcut or touch selection menu. */
export function selectableText(parent: HTMLElement, label: string, value: string, rows = 5) {
	const field = parent.createEl("textarea", {
		cls: "ownsync-selectable-text",
		attr: { "aria-label": label, dir: "auto" },
	});
	field.readOnly = true;
	field.rows = rows;
	field.value = value;
	parent.createEl("p", {
		cls: "setting-item-description",
		text: "Copy with Ctrl+C, Command+C, or the touch selection menu.",
	});
	parent.createEl("button", { text: "Select text" }).addEventListener("click", () => {
		field.focus();
		field.select();
	});
}
