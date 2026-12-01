import { type PubSub } from '#fabric/pubsub.ts';
import { type Timers } from '#replication/timers.ts';
import type { RecordLibp2p } from './node.ts';
export declare const OUTBOUND_STREAM_WAIT_MS = 5000;
export declare const OUTBOUND_STREAM_POLL_MS = 50;
export declare const create_gossipsub_pubsub: ({ libp2p, timers }: {
    libp2p: RecordLibp2p;
    timers?: Timers;
}) => PubSub & {
    close: () => void;
};
