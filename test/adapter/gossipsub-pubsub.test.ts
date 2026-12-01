// The gossipsub adapter reports a join only once this node can deliver to the
// peer: gossipsub drops a publish to a peer whose outbound stream it has not
// registered yet, and join handlers publish at once (§5.3.3).

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'

import { create_gossipsub_pubsub, OUTBOUND_STREAM_POLL_MS, OUTBOUND_STREAM_WAIT_MS } from '#adapter/libp2p/pubsub.ts'
import type { RecordLibp2p } from '#adapter/libp2p/node.ts'
import { RECORD_TOPIC } from '#fabric/pubsub.ts'
import { create_manual_timers } from '#test/helpers/timers.ts'

const warnings = spyOn(process, 'emitWarning').mockImplementation(() => {})
afterEach(() => { warnings.mockClear() })
afterAll(() => { warnings.mockRestore() })

const LIBRARY_TOPIC = '/record/library'
const REMOTE = 'remote-peer'

const peer_id_of = (id: string) => ({ toString: () => id })

// A libp2p node whose gossipsub registers outbound streams only when the test says so.
const create_fake_libp2p = () => {
  const gossipsub = Object.assign(new EventTarget(), {
    streamsOutbound: new Map<string, unknown>(),
    subscribers: new Map<string, string[]>(),
    getSubscribers (topic: string) { return (this.subscribers.get(topic) ?? []).map(peer_id_of) },
    subscribe: () => {},
    unsubscribe: () => {},
    publish: async () => ({ recipients: [] })
  })
  const libp2p = Object.assign(new EventTarget(), { peerId: peer_id_of('local-peer'), services: { pubsub: gossipsub } })
  const subscribe_remote = (topics: string[], subscribe = true) => {
    gossipsub.dispatchEvent(new CustomEvent('subscription-change', {
      detail: { peerId: peer_id_of(REMOTE), subscriptions: topics.map((topic) => ({ topic, subscribe })) }
    }))
  }
  const disconnect_remote = () => { libp2p.dispatchEvent(new CustomEvent('peer:disconnect', { detail: peer_id_of(REMOTE) })) }
  const open_outbound_stream = () => { gossipsub.streamsOutbound.set(REMOTE, {}) }
  return { libp2p: libp2p as unknown as RecordLibp2p, gossipsub, subscribe_remote, disconnect_remote, open_outbound_stream }
}

const create_adapter = () => {
  const fake = create_fake_libp2p()
  const timers = create_manual_timers()
  const pubsub = create_gossipsub_pubsub({ libp2p: fake.libp2p, timers })
  const joined: string[] = []
  const left: string[] = []
  for (const topic of [RECORD_TOPIC, LIBRARY_TOPIC]) {
    pubsub.on_peer_join(topic, (peer_id) => { joined.push(`${topic} ${peer_id}`) })
    pubsub.on_peer_leave(topic, (peer_id) => { left.push(`${topic} ${peer_id}`) })
  }
  return { ...fake, timers, pubsub, joined, left }
}

describe('gossipsub adapter joins', () => {
  test('a join is reported at once when the outbound stream is registered', () => {
    const { subscribe_remote, open_outbound_stream, joined, timers } = create_adapter()
    open_outbound_stream()
    subscribe_remote([RECORD_TOPIC])
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    expect(timers.pending()).toBe(0)
  })

  test('a join waits until the outbound stream is registered', () => {
    const { subscribe_remote, open_outbound_stream, joined, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    timers.advance(OUTBOUND_STREAM_POLL_MS * 3)
    expect(joined).toEqual([])
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    expect(timers.pending()).toBe(0)
    expect(warnings).not.toHaveBeenCalled()
  })

  test('one subscription change carrying several topics waits once and reports each topic', () => {
    const { subscribe_remote, open_outbound_stream, joined, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC, LIBRARY_TOPIC])
    expect(timers.pending()).toBe(1)
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`, `${LIBRARY_TOPIC} ${REMOTE}`])
  })

  test('a join is reported with a warning when no stream registers within the wait', () => {
    const { subscribe_remote, joined, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    timers.advance(OUTBOUND_STREAM_WAIT_MS - OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([])
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    expect(warnings).toHaveBeenCalledTimes(1)
    expect(timers.pending()).toBe(0)
  })

  test('an unsubscribe while waiting reports neither a join nor a leave', () => {
    const { subscribe_remote, open_outbound_stream, joined, left, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    subscribe_remote([RECORD_TOPIC], false)
    expect(timers.pending()).toBe(0)
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_WAIT_MS)
    expect(joined).toEqual([])
    expect(left).toEqual([])
  })

  test('a disconnect while waiting reports neither a join nor a leave', () => {
    const { subscribe_remote, disconnect_remote, joined, left, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC, LIBRARY_TOPIC])
    disconnect_remote()
    expect(timers.pending()).toBe(0)
    timers.advance(OUTBOUND_STREAM_WAIT_MS)
    expect(joined).toEqual([])
    expect(left).toEqual([])
  })

  test('a repeated subscription while waiting is reported once', () => {
    const { subscribe_remote, open_outbound_stream, joined, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    subscribe_remote([RECORD_TOPIC])
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    subscribe_remote([RECORD_TOPIC])
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
  })

  // Callers register their join handlers after subscribing, so this join
  // reaches none of them; their own first publish covers such a peer.
  test('a peer already subscribed when this node subscribes joins at once, without waiting', async () => {
    const { gossipsub, pubsub, subscribe_remote, joined, timers } = create_adapter()
    gossipsub.subscribers.set(RECORD_TOPIC, [REMOTE])
    await pubsub.subscribe(RECORD_TOPIC, () => {})
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    expect(timers.pending()).toBe(0)
    subscribe_remote([RECORD_TOPIC])
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
  })

  test('a peer that disconnects and reconnects waits for its new stream', () => {
    const { gossipsub, subscribe_remote, disconnect_remote, open_outbound_stream, joined, left, timers } = create_adapter()
    open_outbound_stream()
    subscribe_remote([RECORD_TOPIC])
    disconnect_remote()
    gossipsub.streamsOutbound.clear()
    subscribe_remote([RECORD_TOPIC])
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`, `${RECORD_TOPIC} ${REMOTE}`])
    expect(left).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
  })

  test('leaving a joined topic while waiting on another reports the leave and keeps waiting', () => {
    const { gossipsub, subscribe_remote, open_outbound_stream, joined, left, timers } = create_adapter()
    open_outbound_stream()
    subscribe_remote([RECORD_TOPIC])
    gossipsub.streamsOutbound.clear()
    subscribe_remote([LIBRARY_TOPIC])
    subscribe_remote([RECORD_TOPIC], false)
    expect(left).toEqual([`${RECORD_TOPIC} ${REMOTE}`])
    expect(timers.pending()).toBe(1)
    open_outbound_stream()
    timers.advance(OUTBOUND_STREAM_POLL_MS)
    expect(joined).toEqual([`${RECORD_TOPIC} ${REMOTE}`, `${LIBRARY_TOPIC} ${REMOTE}`])
  })

  test('unsubscribing locally drops the topic from waits and members', async () => {
    const { pubsub, subscribe_remote, open_outbound_stream, joined, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    await pubsub.unsubscribe(RECORD_TOPIC)
    expect(timers.pending()).toBe(0)
    open_outbound_stream()
    subscribe_remote([LIBRARY_TOPIC])
    await pubsub.unsubscribe(LIBRARY_TOPIC)
    subscribe_remote([LIBRARY_TOPIC])
    expect(joined).toEqual([`${LIBRARY_TOPIC} ${REMOTE}`, `${LIBRARY_TOPIC} ${REMOTE}`])
  })

  test('construction fails loudly when gossipsub does not expose streamsOutbound', () => {
    const { libp2p, gossipsub } = create_fake_libp2p()
    Reflect.deleteProperty(gossipsub, 'streamsOutbound')
    expect(() => create_gossipsub_pubsub({ libp2p })).toThrow('streamsOutbound')
  })

  test('close leaves no timer behind', () => {
    const { subscribe_remote, pubsub, timers } = create_adapter()
    subscribe_remote([RECORD_TOPIC])
    pubsub.close()
    expect(timers.pending()).toBe(0)
  })
})
