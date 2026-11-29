# What your Worker can and can't see

Every edit is encrypted on your device before it leaves. Only your devices hold the vault key, so your Worker, and anyone who controls your Cloudflare account, can't read your notes.

## It can't see

Note text, attachment content, file names, folders, or the vault key. Your vault's address on your Worker is a hash of its ID.

## It can see

- How many notes and attachments a vault has, as meaningless IDs, and when and by how much each changes.
- Attachments as encrypted pieces of up to 1 MB: how many, their sizes, and when two files hold the same content.
- Encrypted copies from your note history, grouped by opaque note tags. Your Worker can see when each copy arrives and its padded size.
- If you turn on vault snapshots, your Worker stores them as encrypted parts. It can see when you upload them, how many parts there are, and their padded sizes.
- When a note is open in an editor and its cursor moves (not where, and not your device's name).
- Whether an identified device was refused because its plugin needs an update. If the connection is refused before it identifies itself, the Worker stores only the time of the first such refusal on the latest UTC date.
- When each device is online, its IP address, its random device ID, its Ownsync version, whether it's a phone or a computer, whether it syncs notes only, and how many conflict copies a vault has.

Names are stored on your Worker as they are: the vault's name and your device names as Obsidian has them (so the dashboard can show them), and any names you type on the dashboard. The dashboard has no key to encrypt them with. Everything else about your notes stays encrypted.

- Since 0.2.6, each file keeps a permanent ID on your Worker, so it can tell one file's changes, renames and deletion apart from another's, and when a name is reused. Names themselves are keyed hashes, never readable.

It can hold back or replay old edits, but it can't forge or change one: every edit is authenticated with the vault key.

Once devices running 0.2.7 or later learn of a removal, they accept file names, versions and deletions sealed with the current key. Remaining upgraded devices re-seal the files they already knew when connected to an upgraded Worker. A device still running 0.2.6 does not perform this check or re-seal. A newly paired device may have to wait for one of them to connect. On upgrade from 0.2.6 an existing device also confirms whether each attachment it knew was deleted.

**Upgrading a 0.2.6 device after a key rotation.** The upgrade trusts the file records that device had already saved. Version 0.2.6 did not record when it accepted them. A removed device working with a hostile Worker could have supplied an old-key record even after that device learned of the removal. When it upgrades, it can re-seal that record with the current key, and other devices can accept it. This limit applies only to vaults that have already rotated their key.

**Recovery limit.** Recovering with the recovery code accepts file records sealed with older keys. For 0.2.6 attachments, recovery also trusts the Worker's deletion flag. A removed device working with a hostile Worker could forge file changes during recovery. A Worker that hides a rotation from a device can also give it forged old-key changes before it learns of the removal.

## The setup key and the dashboard

- The setup key adds your first passkey, once, in the first 10 minutes after you deploy. Then it does nothing.
- The browser sends a hash of it tied to your Worker's address, never the key itself.
- Wrong keys are counted per internet connection: after 10 in an hour, that connection has to wait.
- The page looks the same whether or not your Worker is set up.

## Adding a device

The QR code opens your Worker's own page, which hands a one-time code to Obsidian. The code sits after the `#` in the address, which browsers never send to a server. But the page comes from your Worker: someone who had taken over your Cloudflare account could change it to catch a code while you add a device, and with it the vault key. On a computer, **Copy link** skips the page.

## On your devices

The vault key lives in Obsidian's secret storage (Obsidian 1.11.4 or later), never in the vault folder, so it doesn't end up in iCloud, Dropbox or git with your notes. A device that already syncs ignores pairing and connect links, so a link from a web page can't move it elsewhere.

**Leaving offline.** Ownsync forgets this installation’s vault keys when it leaves. Until it can tell the Worker, secret storage keeps the Worker origin, vault and device identifiers, and a proof limited to marking that installation as having left. Leave does not rotate the vault key. Remove a device from another device to revoke access.

## Network use and accounts

- **Account:** a Cloudflare account (the free plan is enough) runs your Worker. I can't see it or sign in to it.
- **Updates:** your Worker runs code I publish. Its updater installs only releases signed with my own release key, which never leaves my laptop, and only 3 days after it first sees one. You can turn it off ([updating](updating.md)).
- **Plugin updates** come from Obsidian, which downloads them from this project's GitHub releases without checking a signature. So the plugin is only as safe as my GitHub account. Each release carries a build attestation, so you can check its files were built by GitHub from the signed release tag: `gh attestation verify main.js -R humanglitch191/ownsync`.
- **Network:** the plugin connects only to your Worker.
- **Your vault:** to sync it, the plugin lists and reads every file in it (except Obsidian's settings folder), and writes what arrives from your other devices.
- **Clipboard:** written only when you press a Copy button (a pairing link, a code); never read.
- **No telemetry, no ads, no payments.** Open source, MIT.

The full threat model and every trade-off are in the [design notes](DESIGN.md).
