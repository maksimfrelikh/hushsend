import { WORDLIST } from '../words/words';

/**
 * A stand-in for what the client talks to — the signaling server and the WebRTC engine — for the unit
 * tests of the invite and its coordinator (SessionController.invite.test.ts,
 * invite/InviteCoordinator.test.ts). Replaces SignalingClient and PeerConnection through `vi.mock`.
 *
 * The hub models the server's rooms as hush-signaling-server's README states them: the 4-digit lobby,
 * word rooms, join-or-create token rooms, and the invite — one 1:1 room under two names, a token the
 * client takes and a word the hub allocates, with `via` told to its creator only. `kick` and `destroy`
 * are honoured from the creating socket alone. Every destroy, kick and close is written to `events` in
 * order, which is what "destroy before close" is checked against. The crypto on top is the real one.
 */

interface Handlers {
  onWelcome?: (selfId: string, room: string, peers: { id: string; joinedAt: number }[]) => void;
  onPeerJoined?: (peer: { id: string; joinedAt: number }, via?: 'word' | 'token') => void;
  onPeerLeft?: (peerId: string) => void;
  onSignal?: (from: string, data: unknown) => void;
  onRoomClosed?: (reason: string) => void;
  onClose?: (code: number, reason: string) => void;
}

type Kind = 'lobby' | 'word' | 'token' | 'invite';

interface Room {
  kind: Kind;
  names: string[];
  members: FakeSignaling[];
  creator: FakeSignaling | null;
}

type ConnectOpts =
  | { create: true; codeType?: 'word' | 'token' | 'invite'; room?: string }
  | { join: string; codeType?: 'word' | 'token' };

const NO_TURN = { urls: [] as string[], username: '', credential: '' };

export const hub = {
  rooms: new Map<string, Room>(),
  sockets: [] as FakeSignaling[],
  /** destroy / kick / close, in order: `destroy p0001`, `kick p0001 p0002`, `close p0001` */
  events: [] as string[],
  /** every relayed frame */
  frames: [] as { from: string; to: string; data: unknown }[],
  seq: 0,
  words: 0,
  /** a server from before invites: `codeType=invite` is the 4-digit room */
  inviteUnsupported: false,
  /** the next N invite creates find their token taken (4012) */
  tokenTaken: 0,
  /** while true every connect() fails to open */
  connectFail: false,
  /** the next creates of this kind are refused with this close code */
  refuseCreate: null as { kind: Kind; code: number; reason: string } | null,
  /** the hub lies about the name a newcomer used */
  viaOverride: undefined as 'word' | 'token' | 'none' | undefined,
  reset(): void {
    hub.rooms.clear();
    hub.sockets.length = 0;
    hub.events.length = 0;
    hub.frames.length = 0;
    hub.seq = 0;
    hub.words = 0;
    hub.inviteUnsupported = false;
    hub.tokenTaken = 0;
    hub.connectFail = false;
    hub.refuseCreate = null;
    hub.viaOverride = undefined;
  },
  open(): FakeSignaling[] {
    return hub.sockets.filter((s) => s.isOpen());
  },
  allocateWord(): string {
    for (;;) {
      const word = WORDLIST[(hub.words += 7) % WORDLIST.length];
      if (!hub.rooms.has(word)) return word;
    }
  },
};

const later = (fn: () => void): void => {
  setTimeout(fn, 0);
};

export class FakeSignaling {
  id = '';
  room: Room | null = null;
  closed = false;
  /** the SERVER closed it */
  dead = false;
  opened = false;
  /** the options of the last connect() */
  opts: ConnectOpts | null = null;
  constructor(
    _url: string,
    public handlers: Handlers,
  ) {
    hub.sockets.push(this);
  }

  isOpen(): boolean {
    return this.opened && !this.closed && !this.dead;
  }

  async connect(opts: ConnectOpts): Promise<void> {
    this.opts = opts;
    if (hub.connectFail) throw new Error('signaling connection failed');
    hub.seq += 1;
    this.id = `p${String(hub.seq).padStart(4, '0')}`;
    this.opened = true;
    later(() => this.arrive(opts));
  }

  private arrive(opts: ConnectOpts): void {
    if (!this.isOpen()) return;
    if ('create' in opts) {
      let kind: Kind =
        opts.codeType === 'invite' && hub.inviteUnsupported ? 'lobby' : (opts.codeType ?? 'lobby');
      if (opts.codeType === 'token') kind = 'token';
      if (hub.refuseCreate && hub.refuseCreate.kind === kind) {
        this.serverClose(hub.refuseCreate.code, hub.refuseCreate.reason);
        return;
      }
      let names: string[];
      if (kind === 'invite') {
        const token = opts.room ?? '';
        if (hub.tokenTaken > 0 || hub.rooms.has(token)) {
          hub.tokenTaken = Math.max(0, hub.tokenTaken - 1);
          this.serverClose(4012, 'token taken');
          return;
        }
        names = [hub.allocateWord(), token];
      } else if (kind === 'word') names = [hub.allocateWord()];
      else names = [String(1000 + hub.seq)];
      const room: Room = { kind, names, members: [this], creator: this };
      for (const name of names) hub.rooms.set(name, room);
      this.room = room;
      this.handlers.onWelcome?.(this.id, names[0], []);
      return;
    }
    let room = hub.rooms.get(opts.join);
    if (!room && opts.codeType === 'token') {
      room = { kind: 'token', names: [opts.join], members: [], creator: this };
      hub.rooms.set(opts.join, room);
    }
    if (!room) {
      this.serverClose(4009, 'room not found');
      return;
    }
    const oneToOne = room.kind !== 'lobby';
    if (oneToOne && room.members.length >= 2) {
      this.serverClose(4002, 'room full');
      return;
    }
    const earlier = [...room.members];
    room.members.push(this);
    this.room = room;
    this.handlers.onWelcome?.(
      this.id,
      opts.join,
      earlier.map((m) => ({ id: m.id, joinedAt: 0 })),
    );
    const honest: 'word' | 'token' = opts.codeType === 'word' ? 'word' : 'token';
    for (const m of earlier) {
      let via: 'word' | 'token' | undefined;
      if (room.kind === 'invite' && m === room.creator) {
        via = hub.viaOverride === 'none' ? undefined : (hub.viaOverride ?? honest);
      }
      m.handlers.onPeerJoined?.({ id: this.id, joinedAt: 0 }, via);
    }
  }

  send(to: string, data: unknown): void {
    if (!this.isOpen() || !this.room) return;
    hub.frames.push({ from: this.id, to, data });
    const target = this.room.members.find((m) => m.id === to);
    const from = this.id;
    if (target) later(() => target.isOpen() && target.handlers.onSignal?.(from, data));
  }

  destroyRoom(): void {
    if (!this.isOpen()) return;
    hub.events.push(`destroy ${this.id}`);
    const room = this.room;
    if (!room || room.creator !== this) return;
    for (const name of room.names) hub.rooms.delete(name);
    for (const m of room.members) if (m !== this) m.serverClose(4010, 'destroyed', true);
    room.members = [this];
  }

  kick(peerId: string): void {
    if (!this.isOpen()) return;
    hub.events.push(`kick ${this.id} ${peerId}`);
    const room = this.room;
    if (!room || room.creator !== this || room.kind === 'lobby') return;
    // As signaling-server.js: the seat is free at once and the creator hears `peer-left` in the same
    // turn, not after the kicked socket's close has gone round.
    room.members
      .find((m) => m.id === peerId)
      ?.serverClose(4013, 'removed', false, /* leftNow */ true);
  }

  async requestTurnCredentials(): Promise<typeof NO_TURN> {
    return NO_TURN;
  }

  private leave(now = false): void {
    const room = this.room;
    if (!room) return;
    room.members = room.members.filter((m) => m !== this);
    const id = this.id;
    for (const m of room.members) {
      if (now) m.handlers.onPeerLeft?.(id);
      else later(() => m.isOpen() && m.handlers.onPeerLeft?.(id));
    }
    if (room.members.length === 0)
      for (const name of room.names) if (hub.rooms.get(name) === room) hub.rooms.delete(name);
  }

  /** Our own close, as SignalingClient.close(): no handler of ours fires. */
  close(): void {
    if (this.closed) return;
    if (this.opened && !this.dead) hub.events.push(`close ${this.id}`);
    this.closed = true;
    if (!this.dead) this.leave();
  }

  /** The SERVER closes this socket (a room-closed frame first when the room went away). */
  serverClose(code: number, reason: string, roomClosed = false, leftNow = false): void {
    if (!this.isOpen()) return;
    if (roomClosed) this.handlers.onRoomClosed?.(reason);
    this.dead = true;
    this.leave(leftNow);
    this.handlers.onClose?.(code, reason);
  }
}

interface PcHandlers {
  onSignal: (data: unknown) => void;
  onOpen: () => void;
  onClose: (why?: string) => void;
  onMessage: (data: string | ArrayBuffer) => void;
  onIceFailed: () => void;
  onTampered: (reason: string) => void;
}

export const pcs: MockPeerConnection[] = [];
let certs = 0;

/** Linked PeerConnections: the offer and answer carry a certificate per connection, the channel
 *  delivers what one side sends to the connection whose certificate it holds. `open()` is the channel
 *  opening, `failIce()` ICE giving up. */
export class MockPeerConnection {
  readonly fp = `AA:BB:${String(++certs).padStart(4, '0')}`;
  remoteFp: string | null = null;
  closed = false;
  /** the channel opened on this side */
  opened = false;
  readonly sent: (string | ArrayBuffer)[] = [];
  constructor(
    public handlers: PcHandlers,
    public config: { iceServers: { urls: string | string[] }[]; filterRelay: boolean },
  ) {
    pcs.push(this);
  }
  start(initiator: boolean): void {
    if (initiator) this.handlers.onSignal({ type: 'offer', fp: this.fp });
  }
  async handleSignal(data: unknown): Promise<void> {
    const d = data as { type?: string; fp?: string };
    if (this.closed || !d.fp) return;
    if (d.type === 'offer') {
      this.remoteFp = d.fp;
      this.handlers.onSignal({ type: 'answer', fp: this.fp });
    } else if (d.type === 'answer') this.remoteFp = d.fp;
  }
  async send(data: string | ArrayBuffer): Promise<void> {
    this.sent.push(data);
    const other = pcs.find((p) => p.fp === this.remoteFp);
    if (other) later(() => !other.closed && other.handlers.onMessage(data));
  }
  /** Closing an open channel closes it for the other side too, as a DataChannel does. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.opened) return;
    const other = pcs.find((p) => p.fp === this.remoteFp && p.remoteFp === this.fp);
    if (other)
      later(() => !other.closed && other.opened && other.handlers.onClose('data channel closed'));
  }
  localFingerprint(): string | null {
    return this.fp;
  }
  remoteFingerprint(): string | null {
    return this.remoteFp;
  }
  maxMessageSize(): number {
    return 16384;
  }
  async localAddresses(): Promise<string[]> {
    return ['192.0.2.7'];
  }
  async selectedRemoteAddress(): Promise<string | null> {
    return '192.0.2.7';
  }
  async selectedPathRelayed(): Promise<boolean> {
    return false;
  }
  failIce(): void {
    if (this.config.filterRelay) this.handlers.onIceFailed();
    else this.handlers.onClose('ICE failed');
  }
  open(): void {
    this.opened = true;
    this.handlers.onOpen();
  }
}

export function resetTransport(): void {
  hub.reset();
  pcs.length = 0;
}
