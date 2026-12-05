# Updating and moving a vault

## Update the Worker first

Your Worker updates itself. Once a day, a workflow in **your Ownsync repository** (the one Cloudflare created in your account when you deployed) looks for a new Ownsync release. It installs one only if:

- it's signed with my release key, which never leaves my laptop. A release from anyone else, or one changed after I signed it, installs nothing, and the run fails so GitHub emails you.
- it's newer than yours. It never goes back to an older one.
- it has been at least 3 days since your updater first saw the signed release, and it has pointed to the same signed commit since then. If that commit changes, the wait starts again. The daily run picks the newest release that has completed its own wait.

Then Cloudflare redeploys your Worker from it in a minute or two. Your vaults, devices and passkeys stay as they are.

**Don't want to wait?** Sign in to your Worker's dashboard. If it offers **Update**, open the workflow it links to and choose **Run workflow**. You can also open **Actions → Update Ownsync → Run workflow** in the repository created when you deployed your Worker. That skips the 3-day wait, never the signature check.

**Updates that change how your Worker stores data** never install on their own. The daily run fails with `"Ownsync x.y.z changes how your Worker stores data; press Run workflow to install it."`, and GitHub emails you. Press **Run workflow** when you're ready.

**To stay on your version,** turn the updater off: **Actions → Update Ownsync → ⋯ → Disable workflow**. Enable it again to catch up.

**Deployed before 0.2.0?** Your updater only runs when you press it, and doesn't check signatures. GitHub doesn't let a workflow change itself, so replace it once: in your repository, open `.github/workflows/update-ownsync.yml`, press the pencil, replace everything with [this file](https://raw.githubusercontent.com/humanglitch191/ownsync/main/server/.github/workflows/update-ownsync.yml), and commit. (No such file? Choose **Add file → Create new file**, with that name.) If GitHub asks you to enable workflows, do that.

Update the Worker to 0.2.13 first. Then check which kind of vault you have before updating the plugin. If your vault still needs the attachment table migration, keep 0.2.6 on the device you'll use to finish it.

## Choose your vault's path in 0.2.13

- **An engine vault**, already moved or created with 0.2.7 or newer, continues syncing. You can update the plugin normally through Obsidian's **Settings → Community plugins → Check for updates**.
- **A legacy vault with its attachment table finished** can still read from the Worker. The Worker refuses ordinary legacy writes. Follow the move steps below.
- **A legacy vault that still needs its attachment table** must finish that migration before it can move. The 0.2.13 Worker accepts the three frames needed for the migration. After updating the Worker, open the vault on a device still running 0.2.6 and let it finish the table migration. Ordinary legacy writes are refused during this process. Once the table is ready, follow the move steps below on that device.

A legacy handshake can succeed before the Worker refuses a later frame, so a 0.2.6 device can **show offline while its edits are still on that device**. Keep the vault files and old plugin data on every device until that device finishes its own move and backup.

## Start the legacy vault move

1. If you just finished the table migration, start on that device. Otherwise, choose the most up-to-date device with room for a backup. If the move needs an attachment the phone cannot open, use a computer. The Worker refuses ordinary 0.2.6 writes, so edits still on an old device stay there until it moves. On the chosen device, use Obsidian's **Settings → Community plugins → Check for updates** to install 0.2.13, then reopen the vault if needed.
2. In **Move this vault**, press **Move this vault**. On desktop, choose a folder outside the vault. Ownsync makes a backup folder inside the location you choose. On a phone or tablet, look for the hidden `.ownsync-backup-<date>` folder at the root of the vault. Ownsync excludes it from sync. Keep the backup.
3. Wait until Ownsync says **Vault moved.** Keep the vault open while the backup and final checks run. Avoid adding or removing devices while the move is being prepared. If the connection drops or you need to close Obsidian, reopen the vault and continue on the same device.

Ownsync reads back what it copies and checks it against the inventory. On any device, a vault file above the device’s opening allowance stays in the vault, uncopied. The move screen names it. The backup records its path, size and modification time, and Ownsync checks those details again at the end of the backup.

The archive can include local edits, old History, snapshots and deleted copies. Those copies do not all appear in the new History or snapshot lists. The inventory can record old attachment versions whose bodies were already cleaned up or were too large to fetch on the phone.

The Worker pauses old sync for the final check and switch. Before the switch, the owner can use **Cancel move** in the dashboard's **Storage** page. After the switch, the Worker rejects the old plugin. A 0.2.6 plugin shows **offline** until updated; updated devices and the dashboard name it when the Worker knows which device stopped syncing, or show the UTC date if an older device tried to connect before identifying itself (dismiss that date warning once until a later UTC date). Files and existing note links keep their identity through the move. Existing attachment chunks can stay where they are on the Worker.

A damaged 0.2.6 record can stop the move on that device. Ownsync shows the note path when it can recover it. Start the move on another caught-up device. If the move pauses for the daily write allowance, resume after midnight UTC. Free up space if the backup cannot fit. If the move needs the contents of a file the phone cannot open, it stops, names the file and tells you to move the vault on a computer first. Then open it on the phone. If a large note is still open with unsaved changes, the message may also tell you to close it.

## Update each device, even one that was away

Open the same vault on each device with the updated plugin and complete **Move this vault** there too. Keep that device's files and old plugin data until it finishes. Its own backup matters. The first device's backup cannot contain edits the other device never sent.

A returning device backs up its local work before replay. The same rule applies to files over its opening allowance. They stay in the vault uncopied, are named on screen and have their size and modification time checked again. If Ownsync cannot safely combine conflicting work, it can keep a separate version for review. A file that exists only on disk and is too large to sync can stay on that device. Check **Status** after the move.

Move checks the device list before connecting, so a still-authorized device can catch up if the vault key changed while it was away. If access is refused, use **Back up local work** on the Move screen. It works offline and leaves the current setup in place. Keep your old vault and the verified backup. If the device was removed, pair a new local vault from a device that still syncs, then review the backup for edits you need to bring back.

The owner's **Storage** page lists devices still waiting to finish. Keep waiting for any device you expect to return. Use **Mark gone** only for one that will never finish. Once the waiting period and device checks allow it, **Finish cleanup** can remove the old recovery data from the Worker. Marking a device gone can therefore cost it the evidence used to reconcile old edits. The updated plugin can still back up work that survives locally.

## Leave before or after the move

During an unfinished move or return, **Leave this vault** refuses while this device still has the key. Finish the move first, or disable Ownsync on that device. Disabling keeps its ordinary files, private work and key.

After the move, Leave keeps the ordinary files and offers a chance to review private work. It erases the old vault store only if it holds the same signing identity. It clears the key before erasing the new identity. The old local History store and verified backups stay in place. If Leave is interrupted, try it again to finish cleaning up the connection settings. If an unfinished move already lost its key, Leave can tidy those settings without erasing the old identity, vault files, move records or backups. Leave can report the departure when the device reconnects. Use removal from another device if you need to revoke access.

## Changes in 0.2.12

- **Named remote cursors** are back: another device's caret or selection shows in its colour, with its device name from pairing. The name label shows while that device is typing or moving its cursor, hides about 5 s after it stops, and reappears on mouse hover.
- **Header avatars** are back: up to 3 initials avatars, plus `+N`, sit in the note header for other devices that have the note open. The tooltip shows the device's full name, and clicking an avatar scrolls to that device's cursor. On a phone, a floating copy shows while Obsidian hides the header.
- Live letters, **Typing…** and the paragraph marker stay as they are.
- **Mixed versions:** a 0.2.11 device still shows live letters from a 0.2.12 device, but not the paragraph marker carried inside its edits.

## Changes from 0.2.6

- Live typing shows **Typing…** and a paragraph marker. The old avatars and exact remote cursors were removed in 0.2.7, and named cursors and header avatars returned in 0.2.12.
- Use **New code** when a pairing code expires or is used. The QR screen has no countdown or automatic renewal.
- When you pair a device that already has files, its first catch-up joins identical files at the same paths. It keeps a separate copy when they differ.
- Use **Review clashes** for competing versions. Attachment versions can be kept for recovery without a side-by-side comparison.
- Live bulk deletions have no confirmation brake. When files are missing at startup, **Gone from this device** lets you review what to bring back or delete.
- Per-note History clearing, restoring a selection into a new folder and manually cleaning up old engine attachments are gone. History retention and automatic cleanup manage old engine data.
- Your smaller device attachment limit and snapshot preference carry forward. On an idle vault, due snapshots and dashboard changes are picked up through sync or when Obsidian returns to the foreground.

See [Setup and everyday use](setup.md) for Status and [Design](DESIGN.md#known-limits) for known limits.
