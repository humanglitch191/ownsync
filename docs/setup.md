# Setup and everyday use

## Deploy your Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/humanglitch191/ownsync/tree/release/server)

Sign in to Cloudflare. Choose a setup key when you deploy. Open the address Cloudflare gives you and choose **First time? Use setup key**. Enter the key promptly after deployment and add a passkey. Use that passkey to sign in after setup.

If the setup window expires or you lose your dashboard passkeys, set a new `SETUP_KEY` in your Worker settings and open the dashboard again. Keep your vault recovery kit separately. The dashboard passkey cannot open the vault's files.

## Connect and pair

Install and enable Ownsync in Obsidian. In the Worker dashboard, choose **Connect a vault** and **Open in Obsidian**. You can also paste the dashboard code into Ownsync's setup screen. Confirm the Worker's address and choose whether this device should sync attachments. Press **Connect**. Check the Worker address in **Settings → Ownsync** and only use your own settings. See [Security](security.md#pairing-local-data-and-leave).

Ownsync offers a recovery kit with your Worker's address, the vault ID and a recovery code. Save it somewhere private. If you skip it and later lose every authorized device, the Worker cannot recover your files for you.

To pair, open **Settings → Ownsync → Add a device** on a device that already syncs. Scan the code on the new device, or use **Copy link** and paste the link into Ownsync's pairing screen. Compare the device IDs shown on both screens. Keep that link or QR code private. Someone who uses it first can join your vault. Use **New code** after a code expires or has been used. If the new device already holds the vault's files, pair once the other device shows synced. Files it hadn't uploaded yet end up as separate copies.

## Read Status

Open **Ownsync: Show sync status** from the command palette or select the Ownsync status indicator. **Review clashes** opens the list of unresolved versions. When a device keeps a clash copy, that device shows a notice. Another device can find it in the list, and a Markdown note can show its own banner. Ordinary saves and clean merges do not produce that notice.

**Too large to sync from this device** means the local file stays on disk. **Too large for this device** can also describe an incoming file. Files above this build’s limit stay on the device that has them and show as too large when attachments are on. **Largest attachment** sets a preference within that limit. Ownsync retries eligible files when you raise it or enable **Sync attachments** in **Settings → Ownsync**. With attachments off, Status shows size warnings only for files it already knows are notes. These size rows have no **Download** button. If another device deleted a file while its download was paused for size, the row can stay until this device can process it.

**No room on this device** is a separate case. Free disk space and use **Download**. Reopening Obsidian also lets Ownsync try again.

## Recover or stop syncing

Use **History** for earlier versions, **Recently deleted** for deleted files and **Vault snapshots** for snapshots that were enabled for this vault. Restoring a version sends a new change through sync.

Use **Settings → Ownsync → Devices** to remove a lost or stolen device. The remaining devices get a new key. The removed device can keep anything it already saved locally. On desktop it can be offered an export of unsent work. On a phone its ordinary files stay in place and private drafts and copies can be reviewed and copied.

If you lose every authorized device, use **Recover from a recovery kit** in Ownsync setup. Recovery removes the other devices from the vault. Pair them again if you still have them.

Use **Leave this vault** to stop syncing here and keep your ordinary files. Review any private work before you finish leaving. If you are still moving from 0.2.6, follow the [move and Leave instructions](updating.md#leave-before-or-after-the-move).
