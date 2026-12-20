# Updating and moving a vault

If you already run 0.3.0, you can update to [0.3.1](releases/0.3.1.md) without moving your vault. To use **Check reporting only**, [replace the workflow file](#set-up-automatic-updates) once.

For older versions, follow the upgrade path for your vault. Existing standard 0.2.17 vaults can keep syncing with a standard 0.2.17 Worker while you update the plugin. Vaults still on 0.2.6 need the Worker updated first, then **Move this vault** on each device. See the [0.3.0 release notes](releases/0.3.0.md) for what changed.

Sync stays automatic. Use an ordinary vault edited through Obsidian, without linked files or folders. Stop other editors and sync services from writing to the same vault at the same time. Their changes could be lost.

<a id="update-the-worker-first"></a>

## Update the Worker

For the 0.2.6 move, check that the Worker dashboard reports 0.3.0 or later before updating the plugin. Standard 0.2.17 vaults can update the Worker and plugin separately. Experimental checkpoint vaults need a compatible Worker and plugin on every device.

**To update now**, open the repository Cloudflare created in your GitHub account. Choose **Actions → Update Ownsync → Run workflow** on the default branch. Leave **Check reporting only** unchecked. This skips the wait and approves changes to Worker storage. It still checks the release signature. If you have no workflow or deployed before 0.2.0, install the signed-release workflow first.

### Set up automatic updates

The 0.3 workflow checks hourly for published stable releases. It verifies the release signature, checks that the version matches and only installs newer versions. GitHub pushes the selected code to your repository and Cloudflare deploys it. Check **Running Ownsync** on your Worker dashboard under **Updates** to confirm the deployment.

| Channel | Earliest automatic installation |
| --- | --- |
| **Stable** (default) | 24 hours after the workflow first verifies the release |
| **Immediate** | The first check that verifies it |
| **Conservative** | 72 hours after the first verification |

A scheduled run can start late. Each release has its own wait. If a signed tag changes commit, that run stops and the wait restarts. Changes to Durable Object bindings or migrations require **Run workflow** on every channel. If the workflow cannot compare storage settings, it also stops for manual review. Check the run log and both versions of `wrangler.toml` before approving.

**Existing installations need a one-time workflow update.** Updating the plugin or Worker leaves your workflow file alone. The previous scheduled workflow keeps its daily check and three-day delay. If you want to keep that delay with hourly checks, set the variable below to `conservative` before replacing the file.

1. In your Worker repository, open `.github/workflows/update-ownsync.yml` and choose **Edit**. If missing, use **Add file → Create new file** with that path.
2. Open [the released workflow](https://github.com/humanglitch191/ownsync/blob/release/server/.github/workflows/update-ownsync.yml), choose **Raw**, copy the whole file into yours and commit to the default branch. Enable Actions if GitHub asks.
3. If you want another channel without linking the dashboard, open **Settings → Secrets and variables → Actions → Variables**. Add a repository variable named `OWNSYNC_UPDATE_CHANNEL` with the value `stable`, `immediate` or `conservative`.

To stay on your version, choose **Actions → Update Ownsync → ⋯ → Disable workflow**.

### See update progress in Obsidian

The plugin shows available plugin and Worker releases separately. Open **Ownsync: Show sync status** to find them again after dismissing a notice. To see your actual schedule, manual approvals and reported failures, link GitHub Actions once after the 0.3 Worker is running.

1. Sign in to your Worker dashboard, open **Updates**, choose a channel and click **Save channel**. The linked workflow uses this choice instead of the repository variable, starting at its next check.
2. Choose **Create link** and **Copy**. Keep the link private. Anyone holding it can read the channel and submit status reports.
3. In your Worker repository, choose **Settings → Secrets and variables → Actions → New repository secret**. Name the secret `OWNSYNC_UPDATE_LINK`, paste the entire link and save. Return to the dashboard and choose **Done**.
4. After the next scheduled run, choose **Refresh** on the dashboard. A waiting time is the earliest possible install. A pushed update still needs Cloudflare to deploy it. Ownsync confirms an upgrade when it sees the newer Worker running.

Ownsync checks through your Worker while Obsidian is open, visible and synced, reusing a one-hour cache. There are no notifications while the app is closed. Reports over three hours old appear as stale. If a report is missing or stale, check **Actions → Update Ownsync** for the latest run. For a deployment delay, check the Cloudflare build log.

A linked scheduled run stops if it cannot read the channel. You can still run the workflow manually. To replace a lost link, choose **Replace link** and update the GitHub secret. To unlink, choose **Revoke link** and delete the secret from GitHub. The workflow then uses the repository variable or Stable.

### Test the reporting link

Creating a link only sets up the Worker side. A successful manual install can still show a warning if the workflow could not reach the dashboard.

In **Actions → Update Ownsync → Run workflow**, select **Check reporting only**. This option requires the workflow from 0.3.1 or later. It reads the channel without installing anything. When the repository is current, the run confirms that the Worker accepted the report. Choose **Refresh** on the dashboard. If a newer release is listed, the check leaves the previous report alone. The next regular run handles the update.

If the check fails, open the run log. Keep the link private.

- **HTTP 401** means the Worker could not authorize the request. Check that you saved the entire link from the right dashboard. If you replaced it, update the repository secret too.
- **HTTP 403**, a challenge or a redirect means the request was refused or redirected. Check Cloudflare events and Worker logs for `POST /api/update-run` at the run time before replacing your link. A 403 alone doesn’t establish that the secret is wrong.
- **Timeout** means the workflow did not get a reply in time. Retry the reporting check later.

## Update from 0.2.17

These steps apply to vaults already on the sync engine, including vaults that finished their move from 0.2.6.

1. Before updating each device, reconnect it, check **Ownsync: Show sync status**, and confirm recent edits reached another device. Review **Unsaved typing** and **Review clashes** if they appear. Copy any private work you still need and back up the vault files. Preserve the device’s local Obsidian app data as well, since Ownsync stores pending edits there. Keep your [recovery kit](setup.md#devices-and-the-recovery-key) separately.
2. Start with one device. Install the standard 0.3.x plugin through **Settings → Community plugins → Check for updates** when the update is available. Open the existing vault. Ownsync automatically updates its local sync database from IndexedDB version 1 or 2 to version 3 and checks the saved sync data and pending work. You can keep editing in Obsidian while it checks. Open **Ownsync: Show sync status** for progress.
3. Repeat on the other devices as they return. Keep the files and local Ownsync data on any device that was offline until you have checked its edits. Its latest work may exist only there.

**Checking local upgrade…** means Ownsync is checking saved data on this device. If Obsidian closes before the check finishes, Ownsync tries again the next time you open the vault. If you see **Local upgrade blocked**, close any other Obsidian windows using this vault. The check resumes when they release local storage.

The count **with pending work at startup** includes edits that have since synced. **Waiting to sync** lists current sync work. A caught-up connection can still show **Local upgrade needs review** if Ownsync could not verify something saved on this device.

If you see that warning on 0.3.0, update the plugin to 0.3.1 or later and reopen this vault on each affected device. Version 0.3.0 could count recovery text from completed deletions as pending work. The new check keeps that text and clears the warning once verification succeeds.

If the warning remains, keep the vault files and local app data. Open **Ownsync: Show sync status** to read the reason and suggested action for each issue. The panel shows up to 50 details, with filenames when available. Check **Unsaved typing** and **Review clashes** and save copies of any edits you need before choosing which version to keep. Close and reopen the vault to retry. **Show diagnostics** gives support the counts without the filenames.

**Local upgrade verified** reports the result for this device’s saved data. Check the connection status and the **Sync server** row separately. After sync catches up, open recent notes and attachments and check that an edit reaches another device.

## Downgrading a device

Opening an existing replica in 0.3.x upgrades its local IndexedDB database to version 3. This upgrade is irreversible in place. The 0.2.17 plugin requests an earlier version and will fail to open that replica. If you already tried to downgrade, reinstall 0.3.x and review and copy any unsent work. Deleting the database can erase the only copy of pending changes.

If you need to run 0.2.17 again on an ordinary engine vault, use a separate local replica and pair it from a device that still syncs. Keep the upgraded replica and backups until you have checked the new copy and reconciled any private work. Keep the 0.3.x Worker in place during a plugin downgrade. For a checkpoint vault, keep compatible clients and Worker in service.

## Choose your 0.2.6 migration path

Each 0.2.6 device needs its own explicit **Move this vault** and verified backup, even if another device already moved.

- **The attachment table is complete.** Update the Worker, then follow [Start the legacy vault move](#start-the-legacy-vault-move) with the standard 0.3.x plugin. The Worker still serves legacy reads, while ordinary 0.2.6 writes are refused.
- **The attachment table still needs migration.** Keep 0.2.6 installed on the device you’ll use to finish it. After updating the Worker, open the vault on that device and let it finish the table migration. The Worker accepts the migration frames during this process. Once the table is ready, start the legacy vault move on that device.

A legacy handshake can succeed before the Worker refuses a later frame, so a 0.2.6 device can **show offline while its edits are still on that device**. Keep the vault files and old plugin data on every device until that device finishes its own move and backup.

<a id="check-free-space-on-android"></a>

### Check free space before moving

Before each attempt to **Move this vault** or **Back up local work**, check available space on the device holding the vault. Ownsync cannot measure it directly.

- On **desktop**, check your system’s storage settings for the drive holding this vault.
- On **Android**, check **Settings → Storage**.
- On **iPhone and iPad**, check available storage yourself. Ownsync shows where the backup goes and skips the free-space prompt.

On desktop and Android, **Check free storage** asks for the available GB. Round down. Ownsync estimates a minimum for this vault and limits backup writes using the amount you enter, reserving 0.5 GB for working space. History and large attachments may need more. If you’re unsure or below the minimum, cancel and free up space outside the vault.

Running out of space can close the local database and put unsent edits and the device’s identity at risk. If that happens, keep Obsidian open, copy unsaved edits somewhere safe and free up space outside the vault. Keep the vault, backups and app data. Don’t leave or pair again. Get help before continuing.

## Start the legacy vault move

On every platform, Ownsync writes a **plaintext** backup to a hidden `.ownsync-backup-*` folder at the vault root. It shares the vault’s permissions. Ownsync skips it, but other services may sync it. Exclude these folders from other sync tools before starting. Keep a separate private copy outside the vault once verified.

1. If you just finished the table migration, start on that device. Otherwise, choose the most up-to-date device with room for a backup. If the move needs an attachment the phone cannot open, use a computer. The Worker refuses ordinary 0.2.6 writes, so edits still on an old device stay there until it moves. On the chosen device, use Obsidian's **Settings → Community plugins → Check for updates** to install the standard 0.3.x build when available, then reopen the vault if needed.
2. [Check free space](#check-free-space-before-moving), then press **Move this vault**. Follow the storage prompt if it appears. To find the backup, show hidden folders in your file manager.
3. Wait until Ownsync says **Vault moved.** Keep the vault open while the backup and final checks run. Avoid adding or removing devices while the move is being prepared. If the connection drops or you need to close Obsidian, reopen the vault and continue on the same device.

Ownsync reads back what it copies and checks it against the inventory. On any device, a vault file above the device’s opening allowance stays in the vault, uncopied. The move screen names it. The backup records its path, size and modification time, and Ownsync checks those details again at the end of the backup.

The archive can include local edits, old History, snapshots and deleted copies. Those copies do not all appear in the new History or snapshot lists. The inventory can record old attachment versions whose bodies were already cleaned up or were too large to fetch on the phone.

The Worker pauses old sync for the final check and switch. Before the switch, the owner can use **Cancel move** in the dashboard's **Storage** page. After the switch, the Worker rejects the old plugin. A 0.2.6 plugin shows **offline** until updated; updated devices and the dashboard name it when the Worker knows which device stopped syncing, or show the UTC date if an older device tried to connect before identifying itself (dismiss that date warning once until a later UTC date). Files and existing note links keep their identity through the move. Existing attachment chunks can stay where they are on the Worker.

A damaged 0.2.6 record can stop the move on that device. Ownsync shows the note path when it can recover it. Start the move on another caught-up device. If the move pauses for the daily write allowance, resume after midnight UTC. Free up space if the backup cannot fit. If the move needs the contents of a file the phone cannot open, it stops, names the file and tells you to move the vault on a computer first. Then open it on the phone. If a large note is still open with unsaved changes, the message may also tell you to close it.

### Resume an older desktop move

If the saved Move journal points to a backup outside the vault, Ownsync prompts you to copy it into the vault.

1. Show hidden folders in your file manager. At the vault root, create the exact `.ownsync-backup-legacy-…` folder named in the prompt. Exclude it from other sync tools.
2. Copy the **entire** `verified` folder from the external path shown into that new folder. Copy real files and folders, without links. Keep the original.
3. Check that `inventory.json` sits directly inside `.ownsync-backup-legacy-…/verified/`. Retry **Move this vault** on the same computer.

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
