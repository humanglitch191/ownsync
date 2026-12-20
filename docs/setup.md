# Setup guide

About five minutes, from your browser and Obsidian.

<img src="images/how-it-works.svg" width="720" alt="How Ownsync works">

Your devices encrypt every edit and hold the key. Your Worker, on your own Cloudflare account, only ever relays scrambled data. A one-time QR code carries the key from one device to the next.

## 1. Deploy your Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/humanglitch191/ownsync/tree/release/server)

Press the button and sign in to Cloudflare, or create a free account. Cloudflare asks for a name and a **setup key**: a passphrase of at least 12 characters that isn't easy to guess. A few random words work well. When the deploy finishes, Cloudflare shows your Worker's address, like `https://ownsync.yourname.workers.dev`.

**Your own domain** (optional), like `sync.yourdomain.com`, instead of the `workers.dev` address: do it now, before signing in, because your passkey belongs to the address you create it on. In your Cloudflare dashboard, open **Workers & Pages → ownsync → Settings → Domains & Routes → Add → Custom domain** (the domain's DNS has to be on Cloudflare; it's free). Then set a new `SETUP_KEY` under **Settings → Variables and Secrets**, which restarts the 10 minutes, and open your own domain for the next step.

## 2. Sign in and add a passkey

Open the address **within 10 minutes**. Press **First time? Use setup key**, enter it, then create a passkey: your fingerprint, face or device PIN. From then on you sign in with the passkey, and the setup key stops working.

<img src="images/sign-in.png" width="560" alt="First visit: sign in with a passkey, or enter the setup key">

Keep your vault recovery kit separately. The dashboard passkey cannot open the vault's files.

## 3. Connect a vault

Use an ordinary vault on each device and edit it through Obsidian. Sync runs automatically. Avoid filesystem links to files or folders, and don’t let other editors or sync services write to the same vault at the same time. A simultaneous outside save can be lost.

Setup carries on in steps on the left, while your dashboard fills in on the right as each device connects.

<img src="images/setup.png" width="720" alt="Setup: the steps on the left, your dashboard filling in on the right">

In Obsidian, open Settings → Community plugins, turn them on, choose **Browse**, search for **Ownsync**, then **Install** and **Enable**. A welcome screen opens.

<img src="images/obsidian-welcome.png" width="520" alt="Ownsync's welcome screen in Obsidian">

In the setup steps, press **Open in Obsidian**, or copy the dashboard code and paste it into Ownsync's setup screen. Obsidian shows the address of the Worker it's about to connect to, and asks whether this device should **sync attachments too** (images, PDFs and other files) or notes only. Press **Connect**. Check the Worker address in **Settings → Ownsync** and only use your own settings. See [Security](security.md#pairing-local-data-and-leave).

<img src="images/obsidian-connect.png" width="520" alt="Connect this vault, with your Worker's address shown">

Ownsync then offers a **recovery kit**: your Worker's address, vault ID and a recovery code. Save it somewhere safe, printed or in a password manager. If you skip it and later lose every authorized device, the Worker cannot recover your files for you. Your notes start syncing, encrypted.

<img src="images/obsidian-done.png" width="520" alt="You're all set">

Another vault? Press **Connect another vault** on your dashboard, or **Add another vault** in Settings → Ownsync, which opens it. The same steps walk you through it, and each vault gets its own key.

## 4. Add your phone and other devices

On a device that already syncs, open Settings → Ownsync → **Add a device**. Scan the QR code with your phone's camera and tap **Open in Obsidian**. On a computer, select and copy the pairing link, then paste it into the new device's welcome screen under **Join a vault from another device**. Check that both devices show the same ID for the new device. The name you give the device while pairing is the same one shown in Settings, on the dashboard, on its cursor and in the note header.

<img src="images/add-device-phone.png" width="260" alt="The page your phone opens">

Each code works once, for 2 minutes. Use **New code** after a code expires or has been used. Anyone who scans a code first gets your vault's key, so don't share or screenshot it. If the new device already holds the vault's files, pair once the other device shows synced. Files it hadn't uploaded yet end up as separate copies.

## Your dashboard

Your Worker's address is your dashboard. Pick a vault at the top of the sidebar. **Overview** sums it up in one line and lists its devices by the names you gave them in Obsidian (Settings → Ownsync → Device name), or their random ID until you do: phone or computer, when each was last online, which version it runs, and any conflict copies. **Devices** lets you rename them and add one. **Storage** shows what the vault takes up on your Worker, turns snapshots and history backup on or off, and shows move progress while moving from 0.2.6. Under **Your Worker**: all vaults, how much of Cloudflare's free plan you use, updates and passkeys. From Obsidian: Settings → Ownsync → **Open dashboard**.

<p>
<picture>
<source media="(prefers-color-scheme: dark)" srcset="images/dashboard-dark.png">
<img src="images/dashboard.png" width="660" alt="The dashboard: a vault's overview">
</picture>
</p>

**Moved to your own domain later?** Add the domain as above, set a new `SETUP_KEY`, and set up again at the new address. Your vaults and devices carry on; devices you already connected keep using the `workers.dev` address, which keeps working.

**Missed the 10 minutes, or lost every passkey?** In your Cloudflare dashboard, open Workers → your Worker → Settings → Variables and Secrets, and set a new `SETUP_KEY`. It works for 10 minutes, and the passkey you add with it replaces all the old ones.

### Delete an offline vault

In the dashboard, open **All vaults**, choose **Delete vault** beside the vault, and confirm with your passkey. Disconnect syncing devices first. You can delete a vault even if you no longer have a device or its recovery kit.

This permanently removes the vault’s encrypted copy, snapshots, history backups, and device entries from Ownsync on your Worker. Local files stay on your devices.

## Keeping your Worker updated

Your Worker updates itself, or it doesn't, depending on one file in the repository Cloudflare made in your account when you deployed.

**Have an Update Ownsync workflow** (on GitHub under **Actions → Update Ownsync**)? It checks daily and installs an unchanged signed release at least three days after it first saw it. **Run workflow** skips the wait and is required for releases that change how your Worker stores data. Cloudflare then redeploys your Worker in a minute or two. See [Updating](updating.md#update-the-worker-first) for details.

**No Update Ownsync workflow?** Cloudflare's Deploy button doesn't add one, so your Worker stays on the version you deployed until you add it yourself:

1. In the repository Cloudflare created, choose **Add file → Create new file** and name it `.github/workflows/update-ownsync.yml` (typing the folders creates them).
2. Open [the workflow in Ownsync's repository](https://github.com/humanglitch191/ownsync/blob/release/server/.github/workflows/update-ownsync.yml), press **Raw**, copy everything, and paste it into your file. Commit.
3. If GitHub asks you to enable workflows, do that.

After the Worker updates, update the plugin in Obsidian under **Settings → Community plugins → Check for updates**.

## Read Status

Open **Ownsync: Show sync status** from the command palette or select the Ownsync status indicator. **Review clashes** opens the list of unresolved versions. When a device keeps a clash copy, that device shows a notice. Another device can find it in the list, and a Markdown note can show its own banner. Ordinary saves and clean merges do not produce that notice.

**Too large to sync from this device** means the local file stays on disk. **Too large for this device** can also describe an incoming file. Files above this build’s limit stay on the device that has them and show as too large when attachments are on. **Largest attachment** sets a preference within that limit. Ownsync retries eligible files when you raise it or enable **Sync attachments** in **Settings → Ownsync**. With attachments off, Status shows size warnings only for files it already knows are notes. These size rows have no **Download** button. If another device deleted a file while its download was paused for size, the row can stay until this device can process it.

**No room on this device** is a separate case. Free disk space and use **Download**. Reopening Obsidian also lets Ownsync try again.

## Devices and the recovery key

Settings → Ownsync lists your vault's devices by name and short ID.

- **Remove** a device that's lost, stolen or retired. The remaining devices get a new key. The removed device keeps its local files and can no longer send or receive changes. Removal offers to replace the recovery kit in the same step.
- **Replace** the recovery key if someone may have seen the code.
- **Recover from a recovery kit** in Ownsync setup on a new device with your recovery kit. Recovery removes the other devices from the vault; pair them again afterwards if you still have them.

Recovery setup in the current plugin requires a vault already on the sync engine, including a legacy vault after its move. If you see “this recovery code doesn't open the vault,” the kit's code did not unlock the sealed recovery key for that vault ID. This check happens before any move.

Use **History** for earlier versions, **Recently deleted** for deleted files and **Vault snapshots** for snapshots that were enabled for this vault. Restoring a version sends a new change through sync.

### Save work from a removed device

Before leaving the vault, open **Settings → Ownsync** on the removed device. On a phone or tablet, choose **Unsaved typing** and copy any private text you need.

On a computer, choose **Save unsent notes**. The export can include locally deleted notes, clash copies, typing copies and notes that never synced. It saves plaintext Markdown under `.ownsync-backup-unsent-…/verified/copies` in the vault. The folder shares the vault’s permissions. Ownsync skips it, but other services could upload it. Exclude the destination shown from other sync tools before pressing **Save**. Show hidden folders in your file manager, check the exported notes and keep a separate private copy outside the vault.

## Good to know

- Attachments sync too, up to 20 MB by default (**Settings → Ownsync → Largest attachment**), within this build's opening allowance. Each device can sync notes only instead (**Settings → Ownsync → Sync attachments**): handy on a phone. A notes-only device leaves attachments on your other devices alone.
- When the same note or file changes on two devices while one is offline, both changes are kept. Text merges; ambiguous edits keep both versions in **History** and **Review clashes**, with an inline banner on Markdown notes.
- If Obsidian closes with unsaved typing that couldn't be matched, it stays available under **Unsaved typing**.
- Without a recovery kit, losing every device loses the vault: nothing on your Worker can be opened.
- Obsidian's settings folder doesn't sync.
- To stop syncing a device: Settings → Ownsync → **Leave this vault**. Your notes stay as ordinary files, and you can review any private work before leaving. Leave removes this installation from the active count once its report reaches your Worker. If you leave offline, Ownsync sends that report when you next open Obsidian online or regain a connection. If you are still moving from 0.2.6, follow the [move and Leave instructions](updating.md#leave-before-or-after-the-move). Giving this device away? Remove it from another device instead.
- **Linux: "Encryption not available"?** That's Obsidian saying it can't find your system keyring, so it keeps secrets (like Ownsync's vault key) unencrypted in its settings folder. Your notes sit unencrypted in the vault folder anyway, so it changes little. On desktops Obsidian doesn't recognise (Hyprland, Sway and others), add the line `--password-store=gnome-libsecret` to `~/.config/obsidian/user-flags.conf` and restart Obsidian. Best done before connecting a vault: after the switch, Obsidian can't read what it saved before, so a vault connected earlier would need adding again.
