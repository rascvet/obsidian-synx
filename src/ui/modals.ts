import { Modal, Setting, type App, type ButtonComponent } from "obsidian";
import type { DeletionAction } from "../sync/SyncEngine";

/** Yes/no decision. Resolves false when dismissed. */
export function confirm(
	app: App,
	options: { title: string; body: string; confirmText: string; danger?: boolean },
): Promise<boolean> {
	return new Promise((resolve) => {
		new ConfirmModal(app, options, resolve).open();
	});
}

class ConfirmModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private readonly options: { title: string; body: string; confirmText: string; danger?: boolean },
		private readonly resolve: (ok: boolean) => void,
	) {
		super(app);
	}

	override onOpen(): void {
		this.setTitle(this.options.title);
		for (const paragraph of this.options.body.split("\n\n")) this.contentEl.createEl("p", { text: paragraph });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish(false)))
			.addButton((b) => {
				b.setButtonText(this.options.confirmText).onClick(() => this.finish(true));
				if (this.options.danger) destructive(b);
				else b.setCta();
			});
	}

	override onClose(): void {
		this.contentEl.empty();
		if (!this.decided) this.resolve(false);
	}

	private finish(ok: boolean): void {
		this.decided = true;
		this.resolve(ok);
		this.close();
	}
}

export type DeletionDecision = "delete" | "restore" | "later";

/** Lists held deletions and lets the user apply or undo them. */
export class DeletionReviewModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private readonly deletions: readonly DeletionAction[],
		private readonly reason: "mass-deletion" | "incomplete-snapshot" | null,
		private readonly onDecision: (decision: DeletionDecision) => void,
	) {
		super(app);
	}

	override onOpen(): void {
		const { contentEl } = this;
		this.setTitle(`Review ${this.deletions.length} deletions`);
		contentEl.addClass("synx-review");
		contentEl.createEl("p", {
			text:
				this.reason === "incomplete-snapshot"
					? "A large part of the vault looked missing on one side, which can happen while files are still loading. Nothing was deleted yet."
					: "These files were deleted on one side. Because there are many of them, nothing was deleted yet.",
		});
		const local = this.deletions.filter((d) => d.type === "delete-local");
		const remote = this.deletions.filter((d) => d.type === "delete-remote");
		this.group(contentEl, `Deleted on Google Drive or another device – will be moved to trash here (${local.length})`, local);
		this.group(contentEl, `Deleted on this device – will be moved to the Google Drive trash (${remote.length})`, remote);
		contentEl.createEl("p", {
			cls: "synx-muted",
			text: "Restoring brings every listed file back from the side that still has it.",
		});
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Decide later").onClick(() => this.finish("later")))
			.addButton((b) => b.setButtonText("Restore files").onClick(() => this.finish("restore")))
			.addButton((b) =>
				destructive(b.setButtonText(`Delete ${this.deletions.length} files`)).onClick(() => this.finish("delete")),
			);
	}

	override onClose(): void {
		this.contentEl.empty();
		if (!this.decided) this.onDecision("later");
	}

	private group(parent: HTMLElement, title: string, items: readonly DeletionAction[]): void {
		if (!items.length) return;
		const details = parent.createEl("details", { cls: "synx-review-group" });
		details.open = items.length <= 20;
		details.createEl("summary", { text: title });
		const list = details.createEl("ul", { cls: "synx-list" });
		for (const item of items.slice(0, 500)) list.createEl("li", { cls: "synx-path", text: item.path });
		if (items.length > 500) list.createEl("li", { cls: "synx-muted", text: `…and ${items.length - 500} more` });
	}

	private finish(decision: DeletionDecision): void {
		this.decided = true;
		this.onDecision(decision);
		this.close();
	}
}

/** Destructive styling: `setDestructive` (Obsidian 1.13+) or its predecessor. */
export function destructive(button: ButtonComponent): ButtonComponent {
	const modern = button as ButtonComponent & { setDestructive?: () => ButtonComponent };
	if (typeof modern.setDestructive === "function") return modern.setDestructive.call(button);
	// Obsidian < 1.13 only has the older name.
	return (button as unknown as { setWarning(): ButtonComponent }).setWarning();
}
