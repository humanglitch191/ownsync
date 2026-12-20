# Ownsync

Real-time sync for Obsidian, end-to-end encrypted, through your own Cloudflare account. **[ownsync.dev](https://ownsync.dev)**

<picture>
<source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/humanglitch191/ownsync/main/docs/images/hero-dark.png?v=0.2.5">
<img src="https://raw.githubusercontent.com/humanglitch191/ownsync/main/docs/images/hero.png?v=0.2.5" alt="The Ownsync dashboard's Storage page, and the page a phone opens to join">
</picture>

I wanted my notes on my laptop and my phone, in sync as I type, without handing them to anyone. Ownsync runs on a free Cloudflare Worker in your own account. Every edit is encrypted on your device before it leaves, so your Worker only ever holds scrambled data. It couldn't read a note if it tried.

> **Work in progress.** Ownsync is very new, and I'm the only one testing it so far, on my own vault and phone. Expect rough edges, and keep a backup of your vault while you try it.

- **Live.** Edits show up on your other devices as you type.
- **Yours.** Only your devices hold the key. No account with me, nothing collected.
- **Offline first.** Edit anywhere. It merges when you're back.
- **History.** Earlier versions of each note, Recently deleted notes, and if you turn them on, daily encrypted snapshots of the whole vault on your Worker.
- **Tested hard.** 0.2.7 passed 359 plugin and 126 Worker tests, and was walked through in real Obsidian on two devices: moving a vault, offline edits, clashes, pairing and Leave. [Results](https://ownsync.dev/docs/stress-test-results/).
- **Free.** Runs on Cloudflare's free plan. Open source.

<p align="center"><img src="https://raw.githubusercontent.com/humanglitch191/ownsync/main/docs/images/how-it-works.svg" width="720" alt="How Ownsync works: your devices encrypt and hold the key; your Cloudflare Worker only relays scrambled data"></p>

## Get started

Use an ordinary vault and edit it through Obsidian. Ownsync syncs automatically. Avoid linked files or folders and don’t let another editor or sync service write to the same vault at the same time. Those changes can be lost.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/humanglitch191/ownsync/tree/release/server)

1. **Deploy.** Press the button and choose a setup key.
2. **Sign in.** Open your Worker's address within 10 minutes, enter the setup key, and add a passkey.
3. **Connect.** Install Ownsync from Obsidian's community plugins, then press **Open in Obsidian** on your dashboard.

Already on 0.2.6? Read [Updating](https://ownsync.dev/docs/updating/) first: every device moves its vault to the new format.

To add your phone, scan the QR code under Settings → Ownsync → Add a device. The [setup guide](https://ownsync.dev/docs/setup/) has every step, with screenshots.

## Good to know

- Working with someone else? They can join your vault as a device. They then see and edit every note, and their edits show up live like yours.
- It needs a free Cloudflare account, and the free plan is plenty for one person's notes. For more, Workers Paid is $5 a month. [Cost and limits](https://ownsync.dev/docs/cost-and-limits/).
- The plugin connects to your Worker for setup, pairing and encrypted sync. It lists visible vault files to find notes and attachments to sync, and skips hidden paths and Obsidian’s settings folder. It shows links and recovery text in selectable fields for you to copy. No telemetry, no ads.
- Ownsync uses Obsidian’s vault APIs for file access. Move backups and desktop exports of unsent notes contain **plaintext** in hidden `.ownsync-backup-*` folders at the vault root. They share the vault’s permissions. Ownsync skips them, but other tools may sync them. Exclude these folders from other sync tools and keep a separate private copy.
- Your Worker sees when your devices connect and how much is stored, never what you wrote. [What it can and can't see](https://ownsync.dev/docs/security/).
- I built Ownsync with AI. The calls on what it should be, and how it keeps notes safe, were mine. [How it was built](https://ownsync.dev/docs/how-it-was-built/).

[ownsync.dev](https://ownsync.dev) · [Setup guide](https://ownsync.dev/docs/setup/) · [Security](https://ownsync.dev/docs/security/) · [Cost and limits](https://ownsync.dev/docs/cost-and-limits/) · [Updating](https://ownsync.dev/docs/updating/) · [Stress test results](https://ownsync.dev/docs/stress-test-results/) · [How it was built](https://ownsync.dev/docs/how-it-was-built/) · [Design notes](https://ownsync.dev/docs/design/) · [Protocol](https://ownsync.dev/docs/protocol/) · [Development](https://ownsync.dev/docs/development/)

MIT © humanglitch191
