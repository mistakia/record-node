// The §5.5.1 libp2p profile: gossipsub as the pubsub router, the Record
// pre-shared key on every connection, and Helia with bitswap over it for
// content-addressed fetch. Peer discovery (§5.2) is configuration here: a
// bootstrap list, mDNS, the content network's own DHT, and the mainline
// rendezvous. The §5.6 network mode decides which of those run, the §5.5.2
// NAT traversal set, and what the node may listen on, advertise and dial.

import { getCiphers } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { autoNAT } from '@libp2p/autonat'
import { bootstrap } from '@libp2p/bootstrap'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { dcutr } from '@libp2p/dcutr'
import { gossipsub, type GossipSub } from '@libp2p/gossipsub'
import { identify, identifyPush } from '@libp2p/identify'
import { FaultTolerance, type ConnectionGater, type Libp2p, type PeerId, type PeerInfo } from '@libp2p/interface'
import { kadDHT, passthroughMapper, removePrivateAddressesMapper } from '@libp2p/kad-dht'
import { mdns } from '@libp2p/mdns'
import { noise, pureJsCrypto } from '@libp2p/noise'
import { ping } from '@libp2p/ping'
import { preSharedKey } from '@libp2p/pnet'
import { tcp } from '@libp2p/tcp'
import { uPnPNAT } from '@libp2p/upnp-nat'
import { isPrivate } from '@libp2p/utils'
import { yamux } from '@libp2p/yamux'
import { withBitswap } from '@helia/bitswap'
import { withLibp2pLight } from '@helia/libp2p'
import * as dag_cbor from '@ipld/dag-cbor'
import { sha3_512 } from '#encoding/sha3.ts'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { createHeliaLight, type Helia } from 'helia'
import type { Libp2pOptions } from 'libp2p'
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr'
import { from as hasher_from } from 'multiformats/hashes/hasher'

import { SHA3_512_CODE } from '#encoding/cid.ts'
import type { NetworkConfig, NetworkMode } from './config.ts'
import { mainline_rendezvous, type MainlineRendezvousService } from './mainline-rendezvous.ts'
import { tor_transport } from './tor-transport.ts'

// The swarm key file (§5.5.1): peers with any other key cannot connect.
export const RECORD_SWARM_KEY = '/key/swarm/psk/1.0.0/\n/base16/\n759610a71c3687e6644664f722dbc6d83c6c0651266f4b2f4c91beecbfb61a55'

export type RecordServices = {
  identify: ReturnType<ReturnType<typeof identify>>
  ping: ReturnType<ReturnType<typeof ping>>
  pubsub: GossipSub
  dht?: unknown
  mainline_rendezvous?: MainlineRendezvousService
}

export type RecordLibp2p = Libp2p<RecordServices>
export type NetworkedHelia = Helia & { libp2p: RecordLibp2p }

type HeliaInit = NonNullable<Parameters<typeof createHeliaLight>[0]>
type HeliaHasher = NonNullable<HeliaInit['hashers']>[number]
type Libp2pInit = Parameters<typeof withLibp2pLight>[1]

// Entries and protocol objects are sha3-512 (§2.1), so bitswap must know the
// hasher to verify a block it receives. Helia is on multiformats 14 and the
// core on 13, whose hasher types differ only nominally.
const SHA3_512_HASHER = hasher_from({ name: 'sha3-512', code: SHA3_512_CODE, encode: (bytes) => sha3_512(bytes) }) as unknown as HeliaHasher

// Noise switches to node:crypto's chacha20-poly1305 for larger frames; a
// runtime without that cipher (Bun 1.4) would drop every such frame, so it
// gets the pure-JS implementation instead.
const NOISE_INIT = getCiphers().includes('chacha20-poly1305') ? {} : { crypto: pureJsCrypto }

const VERSION = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version

// §5.6.4: the mode, and no runtime or operating system.
export const agent_string = (mode: NetworkMode, version = VERSION): string =>
  `record-node/${version.split('.').slice(0, 2).join('.')} (${mode})`

const CIRCUIT = '/p2p-circuit'

const is_circuit = (address: Multiaddr) => address.getComponents().some(({ name }) => name === 'p2p-circuit')

// The address before /p2p-circuit names the relay; true when it is the named
// relay, by peer id.
const through_relay = (address: Multiaddr, relay_peer_id: string): boolean => {
  const text = address.toString()
  const before = text.slice(0, text.indexOf(CIRCUIT))
  return before.endsWith(`/p2p/${relay_peer_id}`)
}

const same_host_and_port = (left: Multiaddr, right: Multiaddr): boolean => {
  const [left_host, left_port] = left.getComponents()
  const [right_host, right_port] = right.getComponents()
  return left_host?.value === right_host?.value && left_port?.name === 'tcp' && left_port.value === right_port?.value
}

const peer_id_of = (address: Multiaddr): string => address.getComponents().findLast(({ name }) => name === 'p2p')?.value as string

// The dials a mode refuses (§5.6.2, §5.6.3), the own-peers relay's
// reservation rule (§5.6.3), and the peer allowlist.
export const create_connection_gater = ({ mode, relay_address, relay_server, peer_allowlist }: NetworkConfig): ConnectionGater => {
  const gater: ConnectionGater = {}
  if (mode === 'relayed' && relay_address !== undefined) {
    const relay = multiaddr(relay_address)
    const relay_peer_id = peer_id_of(relay)
    // Only the relay, and peers through it: no public address, and no LAN
    // address a remote peer could steer the node into dialing.
    gater.denyDialMultiaddr = (address) => is_circuit(address)
      ? !through_relay(address, relay_peer_id)
      : !same_host_and_port(address, relay)
  }
  if (mode === 'masked') {
    // Tor exits cannot reach private addresses, and asking one to is a leak.
    gater.denyDialMultiaddr = (address) => {
      const direct = is_circuit(address) ? multiaddr(address.toString().slice(0, address.toString().indexOf(CIRCUIT))) : address
      return isPrivate(direct) === true
    }
  }
  if (relay_server !== false && relay_server.allowed_peer_ids.length > 0) {
    const allowed = new Set(relay_server.allowed_peer_ids)
    gater.denyInboundRelayReservation = (peer: PeerId) => !allowed.has(peer.toString())
  }
  if (peer_allowlist !== undefined) {
    // Checked on the remote peer id once a connection is encrypted, relayed
    // ones included, so an unlisted peer never opens a stream: no topics,
    // heads or bitswap. The relay always passes, or nothing could reach it.
    const listed = new Set([...peer_allowlist, ...(relay_address === undefined ? [] : [peer_id_of(multiaddr(relay_address))])])
    const unlisted = (peer: PeerId) => !listed.has(peer.toString())
    gater.denyDialPeer = unlisted
    gater.denyInboundEncryptedConnection = unlisted
    gater.denyOutboundEncryptedConnection = unlisted
  }
  return gater
}

const transports_for = (config: NetworkConfig) => {
  if (config.mode === 'masked') {
    // Client-only relay transport: it dials relayed peers, its hop dial going
    // through Tor, and never reserves since nothing listens on /p2p-circuit.
    return [tor_transport({ socks_address: (config.tor as { socks_address: string }).socks_address }), circuitRelayTransport()]
  }
  return [tcp(), circuitRelayTransport()]
}

const addresses_for = ({ mode, listen, announce_addresses, relay_address }: NetworkConfig): NonNullable<Libp2pOptions['addresses']> => {
  if (mode === 'masked') return { listen: [] }
  if (mode === 'relayed') {
    return {
      listen: [`${relay_address as string}${CIRCUIT}`],
      announceFilter: (addresses) => addresses.filter(is_circuit)
    }
  }
  // A bare /p2p-circuit reserves on a discovered relay while the node is not
  // itself reachable; a node whose operator vouches for its address skips it.
  if (announce_addresses.length > 0) return { listen: [...listen], announce: [...announce_addresses] }
  return { listen: [...listen, CIRCUIT] }
}

// A DNS client that refuses every query. libp2p resolves /dnsaddr addresses
// with it before the connection gater sees them, so in masked and relayed
// modes a peer could otherwise make the node query the local resolver for a
// name of the peer's choosing.
const NO_DNS = { query: async () => { throw new Error('this network mode does no DNS lookups') } }

// A Tor circuit often takes longer to open than libp2p's 6 s per address.
const MASKED_DIAL_TIMEOUT_MS = 60_000

const connection_manager_for = (mode: NetworkMode): NonNullable<Libp2pOptions['connectionManager']> => {
  if (mode === 'public') return {}
  return {
    resolvers: {},
    ...(mode === 'masked' ? { dialTimeout: MASKED_DIAL_TIMEOUT_MS, addressDialTimeout: MASKED_DIAL_TIMEOUT_MS } : {})
  }
}

export const create_libp2p_options = (config: NetworkConfig): Libp2pOptions<RecordServices> => {
  const { mode, bootstrap: bootstrap_list, mdns: use_mdns, dht, upnp, mainline_rendezvous: rendezvous, relay_server } = config
  const is_public = mode === 'public'
  return {
    connectionManager: connection_manager_for(mode),
    // A relayed node whose relay is down still starts; the reservation keeper
    // reserves once the relay is back.
    ...(mode === 'relayed' ? { transportManager: { faultTolerance: FaultTolerance.NO_FATAL } } : {}),
    ...(is_public ? {} : { dns: NO_DNS as unknown as NonNullable<Libp2pOptions['dns']> }),
    addresses: addresses_for(config),
    transports: transports_for(config),
    connectionEncrypters: [noise(NOISE_INIT)],
    streamMuxers: [yamux()],
    connectionProtector: preSharedKey({ psk: utf8ToBytes(RECORD_SWARM_KEY) }),
    connectionGater: create_connection_gater(config),
    nodeInfo: { name: 'record-node', version: VERSION, userAgent: agent_string(mode) },
    peerDiscovery: [
      ...(bootstrap_list.length > 0 ? [bootstrap({ list: [...bootstrap_list] })] : []),
      ...(use_mdns ? [mdns()] : [])
    ],
    services: {
      identify: identify(),
      // Tells connected peers when this node's addresses or protocols change:
      // a relay reservation's circuit address, a DHT turning server.
      identify_push: identifyPush(),
      ping: ping(),
      // Heads go out on a peer join, before the mesh has formed, so publishing
      // floods to every subscriber and never fails for want of one.
      pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, floodPublish: true }),
      // A private network's peers are reachable on local addresses too, except
      // to a masked node, which may only dial through Tor. A relayed node
      // starts as a client and serves once it has its circuit address.
      ...(dht
        ? {
            dht: kadDHT({
              clientMode: mode !== 'public',
              peerInfoMapper: mode === 'masked' ? removePrivateAddressesMapper : passthroughMapper
            })
          }
        : {}),
      ...(is_public ? { autonat: autoNAT(), dcutr: dcutr() } : {}),
      ...(is_public && upnp ? { upnp: uPnPNAT({ autoConfirmAddress: true }) } : {}),
      ...(relay_server !== false
        ? { relay: circuitRelayServer({ reservations: { applyDefaultLimit: relay_server.allowed_peer_ids.length === 0 } }) }
        : {}),
      ...(rendezvous !== false ? { mainline_rendezvous: mainline_rendezvous(rendezvous) } : {})
    }
  } as Libp2pOptions<RecordServices>
}

// Dials each discovered peer, since libp2p only records discoveries.
const dial_discovered = (libp2p: RecordLibp2p) => {
  libp2p.addEventListener('peer:discovery', ({ detail }: CustomEvent<PeerInfo>) => {
    if (libp2p.getConnections(detail.id).length > 0) return
    libp2p.dial(detail.id).catch(() => {})
  })
}

// A relayed node's DHT turns server once its reservation gives it a circuit
// address. A peer adds a DHT server to its routing table when identify first
// shows the DHT protocol, taking the addresses it holds then; served from the
// start, the relay would see the protocol before the circuit address exists
// and never list the node, which leaves it unfindable by peer id (§5.6.3).
const serve_dht_once_reachable = (libp2p: RecordLibp2p) => {
  const dht = libp2p.services.dht as { getMode: () => string, setMode: (mode: 'server') => Promise<void> } | undefined
  if (dht === undefined) return
  const on_update = () => {
    if (dht.getMode() === 'server' || !libp2p.getMultiaddrs().some(is_circuit)) return
    libp2p.removeEventListener('self:peer:update', on_update)
    dht.setMode('server').catch(() => {})
  }
  libp2p.addEventListener('self:peer:update', on_update)
  on_update()
}

// How often a relayed node checks it still holds its circuit address.
export const RESERVATION_CHECK_MS = 10_000

// The relay grants a 2 h reservation and circuit-relay-v2 refreshes it
// silently 5 minutes before expiry; when that silent refresh fails without
// dropping the underlying connection (seen 2026-10-10: a 22-hour-old relay
// connection answering NO_RESERVATION while still advertised), libp2p's
// local address list keeps the stale circuit address and nothing notices.
// Forcing a fresh reservation on a clock inside the relay's own window,
// independent of what the node believes it holds, closes that gap without
// a restart.
export const RESERVATION_REFRESH_MS = 90 * 60 * 1000

interface CircuitListener { getAddrs: () => unknown[], close: () => Promise<void>, reservationStore?: unknown }
interface TransportManagerInternals {
  getListeners: () => CircuitListener[]
  listen: (addrs: Multiaddr[]) => Promise<void>
}

// circuit-relay-v2 reserves on a configured relay once, when it starts
// listening, and drops the reservation for good when the relay goes away. A
// relayed node is unreachable without it, so while it has no circuit address
// this closes the dead circuit listener and listens on the relay again -- and,
// since a lapsed reservation does not always clear the local circuit address
// (see RESERVATION_REFRESH_MS above), the same forced re-listen also runs on
// its own clock regardless of what the node's address list currently shows.
// libp2p offers no public call for this; the transport manager is reached
// through its components, and a libp2p that moves it fails here loudly.
export const keep_relay_reservation = (
  libp2p: RecordLibp2p,
  relay_address: string,
  { check_interval_ms = RESERVATION_CHECK_MS, refresh_after_ms = RESERVATION_REFRESH_MS }: { check_interval_ms?: number, refresh_after_ms?: number } = {}
) => {
  const transport_manager = (libp2p as unknown as { components?: { transportManager?: Partial<TransportManagerInternals> } }).components?.transportManager
  if (typeof transport_manager?.getListeners !== 'function' || typeof transport_manager.listen !== 'function') {
    throw new Error('libp2p no longer exposes its transport manager; the relay reservation keeper needs updating')
  }
  const manager = transport_manager as TransportManagerInternals
  const circuit = multiaddr(`${relay_address}${CIRCUIT}`)
  let checking = false
  let reserved_at = Date.now()
  const check = async () => {
    if (checking || libp2p.status !== 'started') return
    const missing = !libp2p.getMultiaddrs().some(is_circuit)
    const overdue = Date.now() - reserved_at >= refresh_after_ms
    if (!missing && !overdue) return
    checking = true
    try {
      for (const listener of manager.getListeners()) {
        if ('reservationStore' in listener) await listener.close()
      }
      await manager.listen([circuit])
      reserved_at = Date.now()
    } catch {
      // The relay is still down; the next check retries.
    } finally {
      checking = false
    }
  }
  const timer = setInterval(() => { check().catch(() => {}) }, check_interval_ms)
  timer.unref()
  libp2p.addEventListener('stop', () => { clearInterval(timer) }, { once: true })
}

interface ExpirySignal extends AbortSignal { reset: (ms?: number) => void, clear: () => void }
interface ServerReservation { signal: ExpirySignal }
interface ServerReservationStore {
  reservationTtl: number
  reservations: { get: (peer: PeerId) => ServerReservation | undefined, delete: (peer: PeerId) => void }
  reserve: (peer: PeerId, ...rest: unknown[]) => unknown
}

// An abort signal that fires `ms` after it was made or last reset.
const expiry_signal = (ms: number): ExpirySignal => {
  const controller = new AbortController()
  const signal = controller.signal as ExpirySignal
  let timer: ReturnType<typeof setTimeout> | undefined
  signal.reset = (after = ms) => {
    clearTimeout(timer)
    timer = setTimeout(() => { controller.abort() }, after)
    timer.unref()
  }
  signal.clear = () => { clearTimeout(timer) }
  signal.reset(ms)
  return signal
}

// A relay server's reservation lapses when its signal fires, which also cuts
// every circuit open through it. circuit-relay-v2 4.2.13 times it with
// retimeable-signal 1.0.1, whose reset arms each new timer with a listener
// the next reset cannot remove, so a reservation dropped one TTL after its
// first refresh however often its client refreshed it (canonical lost its
// reservation for hours on 2026-12-03). Each new reservation gets a signal
// whose reset does move its expiry, and the library's timer is disarmed
// before anything could reset it. libp2p offers no public hook for this; a
// circuit-relay-v2 that moves the store fails here loudly.
export const keep_relay_reservations_to_ttl = (libp2p: RecordLibp2p) => {
  const store = (libp2p.services as { relay?: { reservationStore?: Partial<ServerReservationStore> } }).relay?.reservationStore
  if (typeof store?.reserve !== 'function' || typeof store.reservations?.get !== 'function' || typeof store.reservationTtl !== 'number') {
    throw new Error('circuit-relay-v2 no longer exposes its reservation store; the relay reservation timer fix needs updating')
  }
  const { reservations } = store as ServerReservationStore
  const reserve = store.reserve.bind(store)
  store.reserve = (peer: PeerId, ...rest: unknown[]) => {
    const known = reservations.get(peer)
    const result = reserve(peer, ...rest)
    const reservation = reservations.get(peer)
    if (reservation !== undefined && reservation !== known) {
      reservation.signal.clear()
      reservation.signal = expiry_signal((store as ServerReservationStore).reservationTtl)
      reservation.signal.addEventListener('abort', () => {
        if (reservations.get(peer) === reservation) reservations.delete(peer)
      }, { once: true })
    }
    return result
  }
}

// A started Helia whose blockstore fetches from peers over bitswap unless a
// read passes offline.
export const create_networked_helia = async ({ blockstore, datastore, network }: {
  blockstore: NonNullable<HeliaInit['blockstore']>
  datastore: NonNullable<HeliaInit['datastore']>
  network: NetworkConfig
}): Promise<NetworkedHelia> => {
  const helia = withBitswap(withLibp2pLight(
    createHeliaLight({ blockstore, datastore, codecs: [dag_cbor], hashers: [SHA3_512_HASHER] }),
    create_libp2p_options(network) as unknown as Libp2pInit
  )) as unknown as NetworkedHelia
  await helia.start()
  dial_discovered(helia.libp2p)
  if (network.relay_server !== false) keep_relay_reservations_to_ttl(helia.libp2p)
  if (network.mode === 'relayed') {
    serve_dht_once_reachable(helia.libp2p)
    keep_relay_reservation(helia.libp2p, network.relay_address as string)
  }
  return helia
}
