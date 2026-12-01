// PubSub over gossipsub (§5.5.1). Joins come from gossipsub subscription
// changes; a peer leaves a topic when it unsubscribes or disconnects, which
// gossipsub does not report as a subscription change.
//
// A join is reported only once this node can deliver to the peer. A remote's
// subscription arrives on the remote's own stream, often before gossipsub has
// negotiated and registered its outbound stream to that peer, and gossipsub
// silently drops a publish to a peer with no registered outbound stream. Join
// handlers publish at once (the §5.3.3 announcement, a library's heads), so a
// join waits, per peer, until gossipsub registers that stream. After
// OUTBOUND_STREAM_WAIT_MS it is reported anyway with a warning, so peer events
// are never withheld, though a publish made then is still lost. Peers already
// subscribed when this node subscribes are members without a report: this
// node's own first publish on the topic is their announcement.

import type { GossipSubEvents, Message } from '@libp2p/gossipsub'
import type { PeerId } from '@libp2p/interface'

import { notify_all, type MessageHandler, type PeerHandler, type PubSub } from '#fabric/pubsub.ts'
import { SYSTEM_TIMERS, type Timers } from '#replication/timers.ts'
import type { RecordLibp2p } from './node.ts'

export const OUTBOUND_STREAM_WAIT_MS = 5_000
export const OUTBOUND_STREAM_POLL_MS = 50

// A remote peer subscribed to these topics before this node could deliver to it.
interface AwaitingOutboundStream {
  readonly topics: Set<string>
  readonly deadline: number
  timer: unknown
}

const sender_of = (message: Message): string | undefined =>
  message.type === 'signed' ? message.from.toString() : undefined

export const create_gossipsub_pubsub = ({ libp2p, timers = SYSTEM_TIMERS }: { libp2p: RecordLibp2p, timers?: Timers }): PubSub & { close: () => void } => {
  const gossipsub = libp2p.services.pubsub
  // A public field of the pinned gossipsub class that its interface omits.
  const streams_outbound = (gossipsub as unknown as { streamsOutbound?: unknown }).streamsOutbound
  if (!(streams_outbound instanceof Map)) throw new Error('gossipsub no longer exposes streamsOutbound; the join gate needs it')
  const handlers = new Map<string, MessageHandler>()
  const joins = new Map<string, Set<PeerHandler>>()
  const leaves = new Map<string, Set<PeerHandler>>()
  // Topic to the remote peers known to be subscribed.
  const members = new Map<string, Set<string>>()
  const awaiting_outbound_stream = new Map<string, AwaitingOutboundStream>()

  const add_handler = (map: Map<string, Set<PeerHandler>>, topic: string, handler: PeerHandler) => {
    const set = map.get(topic) ?? new Set()
    map.set(topic, set.add(handler))
    return () => { set.delete(handler) }
  }

  const join = (topic: string, peer_id: string) => {
    const set = members.get(topic) ?? new Set()
    members.set(topic, set)
    if (set.has(peer_id)) return
    set.add(peer_id)
    notify_all(joins.get(topic), peer_id)
  }

  const stop_waiting = (peer_id: string) => {
    const waiting = awaiting_outbound_stream.get(peer_id)
    if (waiting === undefined) return undefined
    awaiting_outbound_stream.delete(peer_id)
    timers.clear_timeout(waiting.timer)
    return waiting
  }

  const release = (peer_id: string) => {
    for (const topic of stop_waiting(peer_id)?.topics ?? []) join(topic, peer_id)
  }

  const poll = (peer_id: string) => {
    const waiting = awaiting_outbound_stream.get(peer_id)
    if (waiting === undefined) return
    if (streams_outbound.has(peer_id)) {
      release(peer_id)
    } else if (timers.now() >= waiting.deadline) {
      process.emitWarning(`no outbound gossipsub stream to ${peer_id} after ${OUTBOUND_STREAM_WAIT_MS} ms; reporting its join anyway`)
      release(peer_id)
    } else {
      waiting.timer = timers.set_timeout(() => { poll(peer_id) }, OUTBOUND_STREAM_POLL_MS)
    }
  }

  const join_when_deliverable = (topic: string, peer_id: string) => {
    if (members.get(topic)?.has(peer_id) === true) return
    const waiting = awaiting_outbound_stream.get(peer_id)
    if (waiting !== undefined) {
      waiting.topics.add(topic)
    } else if (streams_outbound.has(peer_id)) {
      join(topic, peer_id)
    } else {
      awaiting_outbound_stream.set(peer_id, {
        topics: new Set([topic]),
        deadline: timers.now() + OUTBOUND_STREAM_WAIT_MS,
        timer: timers.set_timeout(() => { poll(peer_id) }, OUTBOUND_STREAM_POLL_MS)
      })
    }
  }

  // A peer still awaiting its stream was never reported, so leaving emits nothing.
  const leave = (topic: string, peer_id: string) => {
    const waiting = awaiting_outbound_stream.get(peer_id)
    if (waiting?.topics.delete(topic) === true && waiting.topics.size === 0) stop_waiting(peer_id)
    if (members.get(topic)?.delete(peer_id) !== true) return
    notify_all(leaves.get(topic), peer_id)
  }

  const on_message = ({ detail }: GossipSubEvents['message']) => {
    const from = sender_of(detail)
    if (from === undefined || from === libp2p.peerId.toString()) return
    handlers.get(detail.topic)?.({ from, data: detail.data })
  }

  const on_subscription_change = ({ detail }: GossipSubEvents['subscription-change']) => {
    const peer_id = detail.peerId.toString()
    for (const { topic, subscribe } of detail.subscriptions) {
      if (subscribe) join_when_deliverable(topic, peer_id)
      else leave(topic, peer_id)
    }
  }

  const on_disconnect = ({ detail }: CustomEvent<PeerId>) => {
    const peer_id = detail.toString()
    // A peer awaiting its stream may be in no members set yet.
    stop_waiting(peer_id)
    for (const topic of members.keys()) leave(topic, peer_id)
  }

  gossipsub.addEventListener('message', on_message)
  gossipsub.addEventListener('subscription-change', on_subscription_change)
  libp2p.addEventListener('peer:disconnect', on_disconnect)

  return {
    peer_id: libp2p.peerId.toString(),
    // Gossipsub carries a topic of any length, so none is refused here.
    subscribe: async (topic, handler) => {
      handlers.set(topic, handler)
      gossipsub.subscribe(topic)
      // A peer already subscribed before this one was listening counts as joined.
      for (const peer of gossipsub.getSubscribers(topic)) join(topic, peer.toString())
    },
    unsubscribe: async (topic) => {
      handlers.delete(topic)
      members.delete(topic)
      for (const [peer_id, waiting] of [...awaiting_outbound_stream]) {
        if (waiting.topics.delete(topic) && waiting.topics.size === 0) stop_waiting(peer_id)
      }
      gossipsub.unsubscribe(topic)
    },
    publish: async (topic, data) => { await gossipsub.publish(topic, data) },
    on_peer_join: (topic, handler) => add_handler(joins, topic, handler),
    on_peer_leave: (topic, handler) => add_handler(leaves, topic, handler),
    subscribers: (topic) => gossipsub.getSubscribers(topic).map((peer) => peer.toString()),
    close: () => {
      for (const peer_id of [...awaiting_outbound_stream.keys()]) stop_waiting(peer_id)
      gossipsub.removeEventListener('message', on_message)
      gossipsub.removeEventListener('subscription-change', on_subscription_change)
      libp2p.removeEventListener('peer:disconnect', on_disconnect)
    }
  }
}
