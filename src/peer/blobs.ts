// Content replication (§4.6.1, §4.6.2, §5.4.6): the audio and artwork a
// library's replication policy keeps, the avatar of a linked library's owner
// from its announced profile, and the blobs the identity library pins,
// fetched from peers over the content channel and pinned recursively.
// Fetches are bounded: a fixed number in flight, a timeout per blob, and a
// retry under backoff for one that fails, so a blob no peer serves never
// stalls log replication or another blob. Its track stays listed.

import { canonical_cid } from '#entry/identity-record.ts'
import { is_put } from '#entry/operations.ts'
import { visit_unixfs_file } from '#fabric/unixfs.ts'
import type { Network } from '#fabric/network.ts'
import type { VerifiedEntry } from '#oplog/accept.ts'
import { get_live_entry } from '#oplog/dag.ts'
import type { Timers } from '#replication/timers.ts'
import { ProtocolError } from '#types/errors.ts'
import type { PeerContext } from './context.ts'
import { linked_addresses, own_label_addresses } from './ownership.ts'
import { has_item_6, stored_item_6, type KeepsBlobs } from './pins.ts'
import { effective_policy, keeps_blobs } from './policy.ts'
import { run_bounded } from './bounded.ts'

const RETRY_FIRST_MS = 30_000
const READ_CONCURRENCY = 16
const RETRY_MAX_MS = 30 * 60_000

// Who wants a blob kept: libraries whose policy keeps it, each at the policy
// generation that asked, or a pin record.
interface Job {
  readonly cid: string
  readonly libraries: Map<string, number>
  pinned: boolean
  attempts: number
  retry_at: number
}

export interface BlobKeeper {
  // Entries merged, reindexed, or appended in a library: hold or fetch the
  // item 6 its policy keeps.
  entries: (library_address: string, entries: readonly VerifiedEntry[]) => Promise<void>
  // The library's policy changed: hold or fetch what it now keeps, and
  // release what it no longer does.
  policy_changed: (library_address: string) => Promise<void>
  // Hold or fetch the avatar of a linked library's owner, unless its policy
  // is index_only (§4.6.1).
  keep_avatar: (library_address: string) => Promise<void>
  // A library's labels changed for these track ids: re-decide the item 6 of
  // each selective library whose track view reads that library's labels.
  labels_changed: (library_address: string, track_ids: readonly string[]) => Promise<void>
  // The identity library's pins: the canonical CIDs to keep (§4.6.2).
  sync_pins: (pins: ReadonlySet<string>) => Promise<void>
  // Canonical CIDs pinned by pin records, which no library releases.
  retained: () => ReadonlySet<string>
  // A peer joined or replication resumed: retry what is waiting.
  retry: () => void
  // Resolves once no fetch or hold is in flight.
  settled: () => Promise<void>
  stop: () => void
}

export const create_blob_keeper = ({ context, network, timers, timeout_ms }: {
  context: PeerContext
  network: Network | undefined
  timers: Timers
  timeout_ms: number
}): BlobKeeper => {
  const { content_store, libraries, config } = context
  const jobs = new Map<string, Job>()
  // Jobs due now, in order, read from ready_at on; and jobs waiting out a
  // retry or a paused library.
  let ready: string[] = []
  let ready_at = 0
  const waiting = new Set<string>()
  const running = new Set<string>()
  const in_flight = new Set<Promise<void>>()
  // Bumped on every policy change, so a decision made under an earlier
  // policy never pins after the change released it.
  const generations = new Map<string, number>()
  let retained = new Set<string>()
  let timer: unknown
  // When the armed timer fires: the earliest retry it serves.
  let timer_due = Number.POSITIVE_INFINITY
  let stopped = false
  // Stop aborts every fetch in flight, so a peer never waits out a deadline.
  const stopping = new AbortController()

  const generation = (library_address: string) => generations.get(library_address) ?? 0

  // Every block of the blob, local or fetched from peers under one deadline.
  const fetch_blob = async (cid: string): Promise<boolean> => {
    const signal = AbortSignal.any([AbortSignal.timeout(timeout_ms), stopping.signal])
    try {
      return await visit_unixfs_file({
        cid,
        read: async (block) => await content_store.get(block) ??
          (network === undefined || signal.aborted ? undefined : await network.fetch_block(block, { signal }))
      })
    } catch (error) {
      if (error instanceof ProtocolError) return false
      throw error
    }
  }

  // Libraries whose policy still wants the blob at the generation that asked.
  const current_libraries = (job: Job): string[] =>
    [...job.libraries].filter(([address, asked]) => generation(address) === asked).map(([address]) => address)

  // A paused library suspends its fetches (§4.6.1); a pin applies regardless.
  const wanted_now = (job: Job): boolean =>
    job.pinned || current_libraries(job).some((address) => context.replication?.get(address)?.state() !== 'paused')

  const forget_if_unowned = (job: Job) => {
    if (job.pinned || current_libraries(job).length > 0) return
    jobs.delete(job.cid)
    waiting.delete(job.cid)
  }

  const land = async (job: Job) => {
    if (job.pinned) {
      await content_store.pin(job.cid, { recursive: true })
      context.events.emit({ type: 'track:pinned', payload: { cid: canonical_cid(job.cid) } })
    }
    for (const library_address of current_libraries(job)) await libraries.hold_blobs({ library_address, cids: [job.cid] })
  }

  // Arms the timer for a retry falling due at `due`, unless it is armed
  // sooner. When it fires, one pass moves every due job to ready and re-arms
  // for the earliest one left, so a retry costs no scan of its own.
  const schedule = (due: number) => {
    if (stopped || due >= timer_due) return
    if (timer !== undefined) timers.clear_timeout(timer)
    timer_due = due
    timer = timers.set_timeout(() => {
      timer = undefined
      timer_due = Number.POSITIVE_INFINITY
      const now = timers.now()
      let next = Number.POSITIVE_INFINITY
      for (const cid of [...waiting]) {
        const job = jobs.get(cid)
        if (job === undefined) {
          waiting.delete(cid)
        } else if (job.retry_at > now) {
          next = Math.min(next, job.retry_at)
        } else if (wanted_now(job)) {
          waiting.delete(cid)
          ready.push(cid)
        }
      }
      pump()
      if (Number.isFinite(next)) schedule(next)
    }, Math.max(0, due - timers.now()))
  }

  const run = (job: Job) => {
    running.add(job.cid)
    const attempt: Promise<void> = (async () => {
      if (await fetch_blob(job.cid) && !stopped) {
        jobs.delete(job.cid)
        await land(job)
        return
      }
      job.attempts += 1
      job.retry_at = timers.now() + Math.min(RETRY_FIRST_MS * 2 ** (job.attempts - 1), RETRY_MAX_MS)
      waiting.add(job.cid)
      schedule(job.retry_at)
    })()
      .catch((error: unknown) => { process.emitWarning(`blob fetch for ${job.cid} failed: ${(error as Error).message}`) })
      .finally(() => {
        running.delete(job.cid)
        in_flight.delete(attempt)
        pump()
      })
    in_flight.add(attempt)
  }

  function pump () {
    if (stopped) return
    while (running.size < config.traversal_concurrency && ready_at < ready.length) {
      const cid = ready[ready_at++] as string
      if (ready_at > 1024 && ready_at * 2 > ready.length) {
        ready = ready.slice(ready_at)
        ready_at = 0
      }
      const job = jobs.get(cid)
      if (job === undefined || running.has(cid)) continue
      forget_if_unowned(job)
      if (!jobs.has(cid)) continue
      if (!wanted_now(job)) {
        waiting.add(cid)
        continue
      }
      run(job)
    }
  }

  const want = ({ cid, library_address, pinned = false }: { cid: string, library_address?: string, pinned?: boolean }) => {
    const existing = jobs.get(cid)
    const job = existing ?? { cid, libraries: new Map<string, number>(), pinned: false, attempts: 0, retry_at: 0 }
    if (library_address !== undefined) job.libraries.set(library_address, generation(library_address))
    job.pinned ||= pinned
    if (existing === undefined) {
      jobs.set(cid, job)
      ready.push(cid)
    }
  }

  // Each entry's stored item 6, in entry order, read with bounded concurrency.
  // Read one at a time, every start's pass over a ~10k-entry linked library
  // waited on the VPS's disk for minutes (2026-12-23).
  const read_items = async (library_address: string, entries: readonly VerifiedEntry[]) => {
    const items: Array<Awaited<ReturnType<typeof stored_item_6>>> = new Array(entries.length)
    await run_bounded(entries.keys(), READ_CONCURRENCY, async (index) => {
      items[index] = await stored_item_6({ content_store, library_address, entry: entries[index] as VerifiedEntry })
    })
    return items
  }

  // A blob whose blocks are local is held at once; any other is fetched. Only
  // an entry still current holds, and a policy change made since `asked` wins.
  const hold_kept = async (library_address: string, entries: readonly VerifiedEntry[], items: ReadonlyArray<Awaited<ReturnType<typeof stored_item_6>>>, keeps: KeepsBlobs, asked: number) => {
    const handle = libraries.get(library_address)
    if (handle === undefined || generation(library_address) !== asked) return
    const cids = entries.flatMap((entry, index) => {
      const item = items[index]
      if (item === undefined || !has_item_6(entry) || handle.oplog.current.get(entry.state_keys[0] as string) !== entry) return []
      return keeps({ entry, content: item.content }) ? item.blobs : []
    })
    if (cids.length > 0) await libraries.hold_blobs({ library_address, cids })
    for (const cid of cids) if (handle.pins.get(cid) !== true) want({ cid, library_address })
    pump()
  }

  const keep_library_blobs = async (library_address: string, entries: readonly VerifiedEntry[]) => {
    const handle = libraries.get(library_address)
    if (handle === undefined) return
    const asked = generation(library_address)
    const current = entries.filter((entry) => has_item_6(entry) && handle.oplog.current.get(entry.state_keys[0] as string) === entry)
    await hold_kept(library_address, current, await read_items(library_address, current), keeps_blobs(context)(handle.chain), asked)
  }

  const live_item_6_entries = (library_address: string): VerifiedEntry[] =>
    [...libraries.get(library_address)?.oplog.current.values() ?? []].filter(has_item_6)

  // The avatar of the latest verified profile of a linked library's single
  // write-list key (§5.3.2). An own library's owner is this identity, whose
  // avatar the identity library keeps.
  const owner_avatar = (library_address: string): string | undefined => {
    const write_list = libraries.get(library_address)?.chain.write_list
    if (write_list?.length !== 1 || write_list[0] === context.identity?.key_pair.public_key) return undefined
    return context.announced.profiles.get(write_list[0] as string)?.record.avatar
  }

  // A filter reads a track view, which a profile has not, so only the mode
  // decides the avatar (§4.6.1).
  const keeps_avatar = (library_address: string): boolean => {
    const mode = effective_policy(context, library_address)?.mode
    return mode === 'full' || mode === 'selective'
  }

  const keep_avatar = async (library_address: string) => {
    const handle = libraries.get(library_address)
    const avatar = owner_avatar(library_address)
    if (stopped || handle === undefined || avatar === undefined || !keeps_avatar(library_address)) return
    await libraries.hold_blobs({ library_address, cids: [avatar] })
    if (handle.pins.get(avatar) !== true) want({ cid: avatar, library_address })
    pump()
  }

  // Each item 6 among the entries is released when the policy no longer
  // keeps it, then what it keeps is held or fetched, from one read of each
  // entry. A policy change made during the read wins and redecides itself.
  const redecide = async (library_address: string, entries: readonly VerifiedEntry[], keeps: KeepsBlobs) => {
    const asked = generation(library_address)
    const items = await read_items(library_address, entries)
    if (generation(library_address) !== asked) return
    const released = entries.flatMap((entry, index) => {
      const item = items[index]
      return item !== undefined && !keeps({ entry, content: item.content }) ? item.blobs : []
    })
    if (released.length > 0) await libraries.release_blobs({ library_address, cids: released })
    await hold_kept(library_address, entries, items, keeps, asked)
  }

  // The selective libraries whose track view reads a library's labels: the
  // library itself, or every one when it is an own label library (§4.6.1).
  const reading_labels_of = (library_address: string): string[] => {
    const selective = (address: string) => effective_policy(context, address)?.mode === 'selective'
    if (own_label_addresses(context).includes(library_address)) return linked_addresses(context).filter(selective)
    return selective(library_address) ? [library_address] : []
  }

  // Tracked with the fetches, so settled waits for its holds; none starts once stopped.
  const tracked = async (job: () => Promise<void>) => {
    if (stopped) return
    const running_job = job()
    const settled = running_job.catch(() => {})
    in_flight.add(settled)
    try {
      await running_job
    } finally {
      in_flight.delete(settled)
    }
  }

  return {
    entries: async (library_address, entries) => { await tracked(async () => { await keep_library_blobs(library_address, entries) }) },
    policy_changed: async (library_address) => {
      const handle = libraries.get(library_address)
      if (handle === undefined) return
      generations.set(library_address, generation(library_address) + 1)
      const avatar = owner_avatar(library_address)
      if (avatar !== undefined && !keeps_avatar(library_address)) await libraries.release_blobs({ library_address, cids: [avatar] })
      await redecide(library_address, live_item_6_entries(library_address), keeps_blobs(context)(handle.chain))
      await keep_avatar(library_address)
    },
    keep_avatar: async (library_address) => { await tracked(async () => { await keep_avatar(library_address) }) },
    labels_changed: async (library_address, track_ids) => await tracked(async () => {
      for (const address of reading_labels_of(library_address)) {
        const handle = libraries.get(address)
        if (handle === undefined) continue
        const entries = track_ids.flatMap((track_id) => {
          const live = get_live_entry({ oplog: handle.oplog, key: track_id })
          return live !== undefined && is_put(live.operation) ? [live] : []
        })
        if (entries.length > 0) await redecide(address, entries, keeps_blobs(context)(handle.chain))
      }
    }),
    sync_pins: async (pins) => {
      const previous = retained
      retained = new Set(pins)
      for (const cid of pins) {
        if (previous.has(cid)) continue
        try {
          await content_store.pin(cid, { recursive: true })
          context.events.emit({ type: 'track:pinned', payload: { cid } })
        } catch (error) {
          if (!(error instanceof ProtocolError && error.code === 'content_unavailable')) throw error
          want({ cid, pinned: true })
        }
      }
      const removed = [...previous].filter((cid) => !pins.has(cid))
      if (removed.length > 0) {
        // A removed pin releases the blob unless a library still keeps it,
        // judged once every open's re-pin pass has filled its pin set.
        await libraries.pins_settled()
        const kept = new Set(libraries.list().flatMap(({ pins: held }) =>
          [...held].flatMap(([cid, recursive]) => recursive ? [canonical_cid(cid)] : [])))
        for (const cid of removed) {
          const job = jobs.get(cid)
          if (job !== undefined) {
            job.pinned = false
            forget_if_unowned(job)
          }
          if (!kept.has(cid)) await content_store.unpin(cid)
          context.events.emit({ type: 'track:unpinned', payload: { cid } })
        }
      }
      pump()
    },
    retained: () => retained,
    retry: () => {
      for (const cid of waiting) {
        const job = jobs.get(cid)
        if (job !== undefined) job.retry_at = 0
      }
      ready = [...ready.slice(ready_at), ...waiting]
      ready_at = 0
      waiting.clear()
      pump()
    },
    settled: async () => {
      while (in_flight.size > 0) await Promise.allSettled([...in_flight])
    },
    stop: () => {
      stopped = true
      stopping.abort()
      if (timer !== undefined) timers.clear_timeout(timer)
      jobs.clear()
      ready = []
      ready_at = 0
      waiting.clear()
    }
  }
}
