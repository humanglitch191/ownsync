# Cost and limits

Ownsync runs on your own Cloudflare account. For one person's notes, the free plan is usually all you need. Prices are Cloudflare's, as of November 2026. Use **Your Worker** on the dashboard to see reported usage. Other vaults on the same Worker share the budget.

## Free plan: $0

| What Cloudflare counts | Free, per day | What it means for Ownsync |
|---|---|---|
| Rows written | 100,000 | One authenticated engine save writes 5 rows. Keeping copies, chunks, snapshots and usage updates can add work. |
| Requests | 100,000 | 20 messages from your devices count as one request, so about 2 million messages a day. |
| Active time | 13,000 GB-s | About 29 hours a day of your Worker actively relaying. It sleeps between edits, so idle devices cost nothing. |
| Storage | 5 GB in total | Notes are small. Attachments are what fill it, then history backups and vault snapshots if you turn them on. Keep each vault under about 1 GB, those included. |

The counts reset at midnight UTC. If a vault hits a limit, syncing pauses until then. Nothing is lost: your devices keep your edits and send them after the reset.

**Several vaults:** a vault's Worker is only active while someone is working in it. Left alone, it sleeps and costs nothing; a note open on a device that nobody is looking at doesn't keep it awake. So the active time adds up per vault in use, not per device or per person. The free allowance is shared by every Worker on your Cloudflare account, not only Ownsync's.

**When you might hit a limit:**
- Moving a very large vault or uploading gigabytes of attachments in one day. The work pauses at the limit and carries on the next day.
- A lot of attachments in total: past 5 GB across your vaults, or about 1 GB in one vault, history backups and snapshots included.

Your dashboard shows today's storage, requests and rows written against these limits, and warns from 80%. Usage counters in the dashboard are approximate.

## Workers Paid: $5 a month

The paid plan swaps the daily limits for much larger monthly ones. Nothing changes in Ownsync.

| | Included each month | Beyond that |
|---|---|---|
| Rows written | 50 million | $1.00 per million |
| Requests | 1 million (about 20 million device messages) | $0.15 per million |
| Active time | 400,000 GB-s | $12.50 per million GB-s |
| Storage | 5 GB | $0.20 per GB a month |

For one person's notes, the $5 covers everything. Storage past the included 5 GB costs $0.20 per GB a month, so even several full vaults add only cents.

**To switch:** in your Cloudflare dashboard, go to **Workers & Pages → Plans** and choose **Workers Paid**. Your Worker, vaults and passkeys stay as they are.

## SQL measured during sync

The measurements below count SQL activity in local workerd.

| Operation | Rows read | Rows written |
| --- | ---: | ---: |
| One authenticated engine put | 5 | 5 |
| Cold wake of an ordinary engine vault, before serving the request | 55 | 0 |

Keeping new copies, adding chunks, snapshots and usage updates can add work.

## Moving a large vault

Ownsync holds back 25,000 daily writes from move staging so ordinary activity has room. Other vaults and activity on this Worker reduce the allowance available to the move. When the move pauses, resume after midnight UTC.

A local move of 30,000 inline notes used 150,210 row writes through publication. At the free-plan budget used by the mover, with its reserve and no competing work, that amount spans at least three days. Use this measurement as a planning example. Attachments, edits during the move and other vaults can change it. Later cleanup uses a separate share of the write budget.

## Limits on a device

An attachment limit is set per device in **Settings → Ownsync**. A device can also leave attachments off. Large encrypted payloads need room to open in memory as well as room on disk. Changing the attachment preference cannot increase a device's opening allowance. Read [Status](setup.md#read-status) for the size and disk-space messages and [known limits](DESIGN.md#known-limits) for large vaults on phones.

Sources: Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).
