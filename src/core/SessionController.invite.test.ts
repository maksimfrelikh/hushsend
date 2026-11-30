import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

/**
 * The invite (README § Invite — one link and one set of words for one receiver), at the controller:
 * one 1:1 room under two names, both secrets made at create, and the name the newcomer used — `via`,
 * from the untrusted server — picking EXACTLY ONE of them for the attempt. Two real controllers against
 * the hub of testing/fakeTransport.ts; the crypto (CPace, key-confirmation) is the real one.
 *
 * What is pinned: each name runs its own path and only its own secret; a missing or unknown `via` is
 * refused and counted; an attempt that holds both secrets (or neither) fails, both at the start of
 * CPace and at key-confirmation; one counter across both names, a `kick` after each failure, `destroy`
 * at the cap; a server from before invites is refused at its 4-digit answer; a server that lies about
 * `via`, either way, gets a failed attempt and never a connection.
 */

vi.mock('./signaling/SignalingClient', async () => ({
  SignalingClient: (await import('./testing/fakeTransport')).FakeSignaling,
}));
vi.mock('./webrtc/PeerConnection', async () => ({
  PeerConnection: (await import('./testing/fakeTransport')).MockPeerConnection,
}));

import {
  SessionController,
  ATTEMPTS_REASON,
  INVITE_UNSUPPORTED_REASON,
  ROOM_ENDED_BY_OWNER_REASON,
  type SessionHooks,
} from './SessionController';
import { hub, resetTransport, type MockPeerConnection } from './testing/fakeTransport';
import { Keystore, MemoryKeystoreBackend } from './keystore';
import { parseLink } from './link/link';
import { peerJoinedSchema } from '../types/protocol';
import connection, { connectionActions } from '../store/connectionSlice';
import transfer from '../store/transferSlice';
import history from '../store/historySlice';
import dev from '../store/devSlice';
import invite from '../store/inviteSlice';

interface Internals {
  keystore: Keystore;
  identityPromise: unknown;
  method: string | null;
  peer: MockPeerConnection | null;
  peerId: string | null;
  signaling: { id: string } | null;
  linkSecret: Uint8Array | null;
  prs: Uint8Array | null;
  sessionKey: Uint8Array | null;
  cpaceState: unknown;
  established: boolean;
  invite: {
    prs: Uint8Array;
    linkSecret: Uint8Array;
    word: string | null;
    token: string;
    engaged: boolean;
  } | null;
  onPeerJoined(peer: { id: string; joinedAt: number }, via?: string): void;
  beginCpaceAsInitiator(): void;
  pendingPathAttest: string[] | null;
  pendingEnrollFrame: unknown;
}

function side(hooks?: (store: Store) => SessionHooks) {
  const store = configureStore({ reducer: { connection, transfer, history, dev, invite } });
  const sc = new SessionController(store.dispatch, { hooks: hooks?.(store) });
  const internals = sc as unknown as Internals;
  internals.keystore = new Keystore(new MemoryKeystoreBackend());
  internals.identityPromise = null;
  return { sc, store, internals, state: () => store.getState().connection };
}
type Store = ReturnType<
  typeof configureStore<{
    connection: ReturnType<typeof connection>;
    transfer: ReturnType<typeof transfer>;
    history: ReturnType<typeof history>;
    dev: ReturnType<typeof dev>;
    invite: ReturnType<typeof invite>;
  }>
>;
type Side = ReturnType<typeof side>;

/** The creator, with hooks that do what the coordinator does to `connection` (the projection only). */
function creator() {
  const calls = {
    engaged: [] as (string | null)[],
    attemptFailed: 0,
    failed: [] as [string, number | null][],
    established: 0,
  };
  const s = side((store) => ({
    onEngage: (info) => {
      calls.engaged.push(info.via);
      store.dispatch(
        connectionActions.createStarted({ method: info.via === 'word' ? 'words' : 'link' }),
      );
      store.dispatch(
        connectionActions.roomReady({ room: info.room ?? '', credential: info.credential ?? null }),
      );
      return true;
    },
    onAttemptFailed: () => {
      calls.attemptFailed += 1;
      store.dispatch(connectionActions.reset());
    },
    onFailed: (reason, code) => calls.failed.push([reason, code]),
    onEstablished: () => {
      calls.established += 1;
    },
  }));
  return { ...s, calls };
}

const settle = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const pc = (s: Side): MockPeerConnection => {
  if (!s.internals.peer) throw new Error('no PeerConnection on this side');
  return s.internals.peer;
};
const codes = (a: Side) => a.store.getState().invite.pair;
const attempts = (a: Side): number => a.store.getState().dev.pairingAttempts;
const cpaceFramesFrom = (id: string): unknown[] =>
  hub.frames.filter((f) => f.from === id && (f.data as { kind?: string }).kind === 'cpace');

async function made(): Promise<ReturnType<typeof creator>> {
  const a = creator();
  void a.sc.createInviteSession();
  await settle();
  expect(codes(a).state).toBe('ready');
  return a;
}

async function joinByWord(a: Side, wrong = false): Promise<Side> {
  const b = side();
  const words = [...codes(a).words!];
  if (wrong) words[4] = words[4] === words[3] ? words[2] : words[3];
  void b.sc.joinWordsSession(words);
  await settle();
  return b;
}

async function joinByToken(a: Side, secret?: Uint8Array): Promise<Side> {
  const b = side();
  const url = codes(a).link!;
  const link = parseLink(url.slice(url.indexOf('#')))!;
  void b.sc.joinLinkSession(link.rendezvous, secret ?? link.secret, 'link');
  await settle();
  return b;
}

async function openChannel(a: Side, b: Side): Promise<void> {
  pc(a).open();
  pc(b).open();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  resetTransport();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the invite: one room, two names, two secrets in reserve', () => {
  it('is made under the client’s token, and the server’s word arrives in welcome', async () => {
    const a = await made();
    const words = codes(a).words!;
    expect(words).toHaveLength(5);
    const link = parseLink(codes(a).link!.slice(codes(a).link!.indexOf('#')))!;
    expect(hub.rooms.get(words[0])).toBe(hub.rooms.get(link.rendezvous));
    expect(a.internals.invite!.word).toBe(words[0]);
    // While it waits, `connection` is untouched and no secret is in the working fields.
    expect(a.state().status).toBe('idle');
    expect(a.internals.prs).toBeNull();
    expect(a.internals.linkSecret).toBeNull();
    // Neither secret reached the server.
    const seen = JSON.stringify(hub.frames) + JSON.stringify([...hub.rooms.keys()]);
    for (const w of words.slice(1)) expect(seen.includes(w)).toBe(false);
  });

  it('a newcomer by the WORD: CPace over the four words — the link secret never enters the attempt', async () => {
    const a = await made();
    const b = await joinByWord(a);
    expect(a.calls.engaged).toEqual(['word']);
    expect(a.internals.method).toBe('words');
    expect(a.internals.linkSecret).toBeNull();
    expect(a.internals.prs).toBe(a.internals.invite!.prs);
    expect(a.state().credential).toEqual(codes(a).words); // the words, not the link
    await openChannel(a, b);
    expect(a.state().status).toBe('connected');
    expect(b.state().status).toBe('connected');
    expect(a.calls.established).toBe(1);
  });

  it('a newcomer by the TOKEN: key-confirmation over S — the words never enter the attempt', async () => {
    const a = await made();
    const b = await joinByToken(a);
    expect(a.calls.engaged).toEqual(['token']);
    expect(a.internals.method).toBe('link');
    expect(a.internals.prs).toBeNull();
    expect(a.internals.linkSecret).toBe(a.internals.invite!.linkSecret);
    expect(a.state().credential).toEqual([codes(a).link]);
    await openChannel(a, b);
    expect(a.state().status).toBe('connected');
    expect(b.state().status).toBe('connected');
    expect(a.internals.sessionKey).toBeNull();
    expect(cpaceFramesFrom(a.internals.signaling!.id)).toEqual([]);
  });

  it('no via: refused and counted, the newcomer let go — no pairing begins', async () => {
    const a = await made();
    hub.viaOverride = 'none';
    const b = await joinByWord(a);
    const [aId, bId] = [a.internals.signaling!.id, b.internals.signaling!.id];
    expect(a.calls.engaged).toEqual([]);
    expect(a.internals.peerId).toBeNull();
    expect(attempts(a)).toBe(1);
    expect(hub.events).toContain(`kick ${aId} ${bId}`);
    expect(b.state().status).toBe('failed');
    expect(a.state().status).toBe('idle');
  });

  it('an unknown via (one the schema would have dropped): refused and counted the same', async () => {
    const a = await made();
    a.internals.onPeerJoined({ id: 'zzzz', joinedAt: 0 }, 'carrier-pigeon');
    expect(a.calls.engaged).toEqual([]);
    expect(attempts(a)).toBe(1);
  });
});

describe('exactly one secret per attempt — the two closed checks', () => {
  it('key-confirmation refuses an attempt that holds both secrets: counted, no connection', async () => {
    const a = await made();
    const b = await joinByToken(a);
    a.internals.prs = a.internals.invite!.prs; // both in the working fields — whatever put them there
    pc(b).open();
    pc(a).open();
    await settle();
    expect(a.internals.established).toBe(false);
    expect(attempts(a)).toBe(1);
    expect(a.calls.attemptFailed).toBe(1);
    expect(a.internals.method).toBe('invite');
    expect(a.state().status).toBe('idle');
  });

  it('CPace refuses to start (initiator) with both secrets: counted, no frame sent', async () => {
    const a = await made();
    await joinByWord(a);
    const before = cpaceFramesFrom(a.internals.signaling!.id).length;
    a.internals.cpaceState = null;
    a.internals.linkSecret = a.internals.invite!.linkSecret;
    a.internals.beginCpaceAsInitiator();
    expect(cpaceFramesFrom(a.internals.signaling!.id)).toHaveLength(before);
    expect(attempts(a)).toBe(1);
    expect(a.calls.attemptFailed).toBe(1);
  });

  it('CPace refuses to answer (responder) with both secrets: no reply, the attempt fails', async () => {
    const a = await made();
    const b = side();
    void b.sc.joinWordsSession([...codes(a).words!]);
    b.internals.linkSecret = new Uint8Array(16).fill(7); // a second secret on the joiner's side
    await settle();
    expect(cpaceFramesFrom(b.internals.signaling!.id)).toEqual([]);
    expect(b.state().status).toBe('failed');
    expect(b.internals.established).toBe(false);
  });
});

describe('one counter across both names, a kick after each failure, destroy at the cap', () => {
  it('a wrong guess by the word and a guest by the token that leaves count against the same invite', async () => {
    const a = await made();
    const aId = a.internals.signaling!.id;
    const b1 = await joinByWord(a, /* wrong */ true);
    const b1Id = b1.internals.signaling!.id;
    await openChannel(a, b1);
    expect(a.internals.established).toBe(false);
    expect(attempts(a)).toBe(1);
    expect(hub.events).toContain(`kick ${aId} ${b1Id}`);
    // Waiting again, with the same codes.
    expect(codes(a).state).toBe('ready');
    expect(a.internals.method).toBe('invite');

    const b2 = await joinByToken(a);
    expect(a.calls.engaged).toEqual(['word', 'token']);
    b2.sc.dispose(); // gone before any transport: its attempt ends, counted
    await settle();
    expect(a.internals.established).toBe(false);
    expect(attempts(a)).toBe(2);
    expect(codes(a).state).toBe('ready');
    expect(a.calls.failed).toEqual([]);
  });

  it('at the cap the room is destroyed before the socket closes — both names gone', async () => {
    const a = await made();
    const aId = a.internals.signaling!.id;
    const [word, token] = [a.internals.invite!.word!, a.internals.invite!.token];
    hub.viaOverride = 'none';
    for (let i = 0; i < 10; i++) await joinByWord(a);
    expect(attempts(a)).toBe(10);
    expect(a.calls.failed).toEqual([[ATTEMPTS_REASON, null]]);
    const destroy = hub.events.indexOf(`destroy ${aId}`);
    expect(destroy).toBeGreaterThanOrEqual(0);
    expect(hub.events.indexOf(`close ${aId}`)).toBeGreaterThan(destroy);
    expect(hub.rooms.has(word)).toBe(false);
    expect(hub.rooms.has(token)).toBe(false);
  });
});

const TAMPERED =
  'the connection description was tampered with — it must name exactly one certificate (possible man-in-the-middle)';

describe('what ends the invite for good, as compromised — the link path only', () => {
  it('a wrong secret by the TOKEN: no honest cause — failed as a mismatch, both names destroyed before close, not counted', async () => {
    const a = await made();
    const aId = a.internals.signaling!.id;
    const [word, token] = [a.internals.invite!.word!, a.internals.invite!.token];
    const b = await joinByToken(a, new Uint8Array(16).fill(9));
    await openChannel(a, b);
    await settle();
    expect(a.internals.established).toBe(false);
    expect(a.calls.attemptFailed).toBe(0);
    expect(attempts(a)).toBe(0);
    expect(a.calls.failed).toHaveLength(1);
    expect(a.calls.failed[0][0]).toMatch(/key-confirmation mismatch/);
    expect(a.state()).toMatchObject({ status: 'failed' });
    const destroy = hub.events.indexOf(`destroy ${aId}`);
    expect(destroy).toBeGreaterThanOrEqual(0);
    expect(hub.events.indexOf(`close ${aId}`)).toBeGreaterThan(destroy);
    expect(hub.rooms.has(word)).toBe(false);
    expect(hub.rooms.has(token)).toBe(false);
  });

  it('a description refused by the one-fingerprint rule by the TOKEN: ended for good, not counted', async () => {
    const a = await made();
    const aId = a.internals.signaling!.id;
    await joinByToken(a);
    pc(a).handlers.onTampered?.(TAMPERED);
    await settle();
    expect(a.internals.established).toBe(false);
    expect(a.calls.attemptFailed).toBe(0);
    expect(attempts(a)).toBe(0);
    expect(a.calls.failed[0]?.[0]).toMatch(/tampered with/);
    expect(a.state()).toMatchObject({ status: 'failed' });
    const destroy = hub.events.indexOf(`destroy ${aId}`);
    expect(destroy).toBeGreaterThanOrEqual(0);
    expect(hub.events.indexOf(`close ${aId}`)).toBeGreaterThan(destroy);
  });

  it('by the WORD the same refusal is one counted attempt — the word is public, so one guess must not end the invite', async () => {
    const a = await made();
    const aId = a.internals.signaling!.id;
    const before = { ...codes(a) };
    await joinByWord(a, /* wrong */ true);
    pc(a).handlers.onTampered?.(TAMPERED);
    await settle();
    expect(a.internals.established).toBe(false);
    expect(a.calls.failed).toEqual([]);
    expect(a.calls.attemptFailed).toBe(1);
    expect(attempts(a)).toBe(1);
    expect(codes(a)).toEqual(before);
    expect(hub.events).not.toContain(`destroy ${aId}`);
  });

  it('a wrong guess by the WORDS stays a counted attempt (not compromise): the same codes, waiting again', async () => {
    const a = await made();
    const b = await joinByWord(a, /* wrong */ true);
    await openChannel(a, b);
    await settle();
    expect(a.calls.failed).toEqual([]);
    expect(a.calls.attemptFailed).toBe(1);
    expect(codes(a).state).toBe('ready');
  });
});

describe('a joiner whose 1:1 room its owner ended', () => {
  it('by the words, mid-pairing: the room-closed `destroyed` reads as ended by its owner, not as expired', async () => {
    const a = await made();
    const b = await joinByWord(a, /* wrong */ true);
    expect(b.state().status).toBe('pairing');
    (a.internals.signaling as unknown as { destroyRoom(): void }).destroyRoom();
    await settle();
    expect(b.state()).toMatchObject({ status: 'failed', error: ROOM_ENDED_BY_OWNER_REASON });
  });

  it('a member of a 4-digit lobby whose room was destroyed: the room is gone (4010 destroyed), not a wait that ran out', async () => {
    const a = side();
    void a.sc.createRoomSession();
    await settle();
    const b = side();
    void b.sc.joinRoomSession(a.state().room!);
    await settle();
    expect(b.state().status).toBe('awaitingPeer');
    (a.internals.signaling as unknown as { destroyRoom(): void }).destroyRoom();
    await settle();
    expect(b.state().status).toBe('failed');
    expect(b.state().error).toMatch(/code 4010: destroyed/);
  });
});

describe('the server', () => {
  it('from before invites (a 4-digit answer): refused at once, socket closed', async () => {
    hub.inviteUnsupported = true;
    const a = creator();
    void a.sc.createInviteSession();
    await settle();
    expect(a.calls.failed).toEqual([[INVITE_UNSUPPORTED_REASON, null]]);
    expect(hub.open()).toEqual([]);
    expect(codes(a).state).toBe('creating'); // never shown as ready
    expect(a.internals.signaling).not.toBeNull();
    expect(hub.events).toContain(`close ${a.internals.signaling!.id}`);
  });

  it('says "token" for a newcomer by the word: the attempt fails — no connection, nothing of the words sent', async () => {
    const a = await made();
    hub.viaOverride = 'token';
    const b = await joinByWord(a);
    expect(a.calls.engaged).toEqual(['token']);
    await openChannel(a, b);
    await settle(120_000);
    expect(a.internals.established).toBe(false);
    expect(b.internals.established).toBe(false);
    expect(attempts(a)).toBe(1);
    expect(cpaceFramesFrom(a.internals.signaling!.id)).toEqual([]);
  });

  it('says "word" for a newcomer by the token: CPace finds nobody — the attempt fails, no connection', async () => {
    const a = await made();
    hub.viaOverride = 'word';
    const b = await joinByToken(a);
    expect(a.calls.engaged).toEqual(['word']);
    await settle(120_000);
    expect(a.internals.established).toBe(false);
    expect(b.internals.established).toBe(false);
    expect(attempts(a)).toBe(1);
    expect(a.state().status).not.toBe('connected');
  });
});

describe('protocol: via', () => {
  it('is optional and one of word | token; anything else drops the frame', () => {
    const base = { type: 'peer-joined', peerId: 'p1', joinedAt: 1 };
    expect(peerJoinedSchema.safeParse(base).success).toBe(true);
    expect(peerJoinedSchema.parse({ ...base, via: 'word' }).via).toBe('word');
    expect(peerJoinedSchema.parse({ ...base, via: 'token' }).via).toBe('token');
    expect(peerJoinedSchema.safeParse({ ...base, via: 'room' }).success).toBe(false);
    expect(peerJoinedSchema.safeParse({ ...base, via: 1 }).success).toBe(false);
  });
});

const sent = (s: Side, to: string, data: unknown): void =>
  hub.sockets.find((x) => x.id === s.internals.signaling!.id)!.send(to, data);

describe('a failed attempt is counted once and leaves nothing to the next', () => {
  it('a mismatch followed by the channel closing counts ONE attempt (invite and words creator alike)', async () => {
    const a = await made();
    const b = await joinByWord(a, /* wrong */ true);
    await openChannel(a, b);
    await settle(1_000);
    expect(attempts(a)).toBe(1);

    resetTransport();
    const w = side();
    void w.sc.createWordsSession();
    await settle();
    const words = [...w.state().credential!];
    words[4] = words[4] === words[3] ? words[2] : words[3];
    const j = side();
    void j.sc.joinWordsSession(words);
    await settle();
    await openChannel(w, j);
    await settle(1_000);
    expect(w.store.getState().dev.pairingAttempts).toBe(1);
  });

  it('two failure signals of one attempt in one stack count once (the per-attempt guard itself)', async () => {
    // Everything after the teardown is shut out by the connection's own handler guard; this is the
    // case that guard cannot see — two signals before the stack unwinds.
    const w = side();
    void w.sc.createWordsSession();
    await settle();
    const j = side();
    void j.sc.joinWordsSession([...w.state().credential!]);
    await settle();
    const fail = (
      w.sc as unknown as { onWordsPairingFailure(r: string): void }
    ).onWordsPairingFailure.bind(w.sc);
    fail('key-confirmation mismatch');
    fail('channel closed during pairing');
    expect(w.store.getState().dev.pairingAttempts).toBe(1);
  });

  it('invite: a mismatch, then the channel closing inside the teardown, counts ONE attempt', async () => {
    // The window the invite's own guard (`attemptResolved`) exists for: between the first failure and
    // `engaged = false` the attempt's channel is closed, and a transport that reports that close at
    // once re-enters the failure path with the attempt still engaged. Here the mock's close does so —
    // through the controller's own handler, which passes because `this.peer` is still that channel.
    const a = await made();
    const b = await joinByWord(a, /* wrong */ true);
    const ch = pc(a);
    const close = ch.close.bind(ch);
    ch.close = () => {
      ch.handlers.onClose('data channel closed');
      close();
    };
    await openChannel(a, b);
    await settle(1_000);
    expect(attempts(a)).toBe(1);
    expect(a.calls.attemptFailed).toBe(1);
    expect(codes(a).state).toBe('ready'); // and it waits again, below the cap
  });

  it('words creator: a path-attest slipped in by a failing joiner does not reach the next pairing', async () => {
    const w = side();
    void w.sc.createWordsSession();
    await settle();
    const right = [...w.state().credential!];
    const wrong = [...right];
    wrong[4] = wrong[4] === wrong[3] ? wrong[2] : wrong[3];
    const j1 = side();
    void j1.sc.joinWordsSession(wrong);
    await settle();
    pc(w).open();
    void pc(j1).send(JSON.stringify({ kind: 'path-attest', addrs: ['203.0.113.66'] }));
    await settle(1);
    pc(j1).open();
    await settle();
    expect(w.store.getState().dev.pairingAttempts).toBe(1);
    expect(w.internals.pendingPathAttest).toBeNull();
    expect(w.internals.pendingEnrollFrame).toBeNull();
    const j2 = side();
    void j2.sc.joinWordsSession(right);
    await settle();
    await openChannel(w, j2);
    await settle(50);
    expect(w.state().status).toBe('connected');
    expect(w.store.getState().dev.pathPeerAddrs).toEqual(['192.0.2.7']);
    expect(w.store.getState().dev.pathVerdict).toBe('ok');
  });

  it('a late failure of the tag send belongs to its own attempt, not to the next', async () => {
    const a = await made();
    const b = await joinByToken(a);
    pc(a).send = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 60));
    pc(a).open();
    a.sc.abandonAttempt(); // attempt 1 ends here, counted
    await settle();
    expect(attempts(a)).toBe(1);
    void b;
    await joinByToken(a); // attempt 2 is under way when attempt 1's send fails
    expect(a.internals.invite!.engaged).toBe(true);
    await settle(80);
    expect(attempts(a)).toBe(1);
    expect(a.internals.invite!.engaged).toBe(true);
  });
});

describe('the invite room is the only one an invite destroys', () => {
  it('equal ids from the server: the attempt fails closed and the invite room goes, destroy first', async () => {
    const a = await made();
    const id = a.internals.signaling!.id;
    a.internals.onPeerJoined({ id, joinedAt: 0 }, 'token');
    expect(a.calls.failed.map(([r]) => r)).toEqual([
      'cannot resolve pairing role — missing peer id',
    ]);
    const destroy = hub.events.indexOf(`destroy ${id}`);
    expect(destroy).toBeGreaterThanOrEqual(0);
    expect(hub.events.indexOf(`close ${id}`)).toBeGreaterThan(destroy);
  });

  it('after "Retry with relay" the retry room is closed plainly — no destroy sent there', async () => {
    const a = await made();
    const b = await joinByToken(a);
    pc(a).failIce();
    pc(b).failIce();
    await settle();
    expect(a.state().relayRetry).toBe('offered');
    void a.sc.retryWithRelay();
    await settle();
    const retryId = a.internals.signaling!.id;
    expect(a.state()).toMatchObject({ status: 'awaitingPeer', relayRetry: 'active' });
    a.sc.dispose();
    expect(hub.events).toContain(`close ${retryId}`);
    expect(hub.events).not.toContain(`destroy ${retryId}`);
  });
});

describe('a busy from the engaged peer on the SAS screen', () => {
  it('returns the store to the lobby with the core, the words gone', async () => {
    const a = side();
    void a.sc.createRoomSession();
    await settle();
    const b = side();
    void b.sc.joinRoomSession(a.state().room!);
    await settle();
    b.sc.pickPeer(a.internals.signaling!.id);
    await settle();
    await openChannel(a, b);
    await settle(50);
    expect(a.state().status).toBe('awaitingSas');
    sent(b, a.internals.signaling!.id, { kind: 'busy' });
    await settle();
    expect(a.state()).toMatchObject({
      status: 'awaitingPeer',
      sas: null,
      sasRole: null,
      peerId: null,
    });
    expect(a.internals.peerId).toBeNull();
  });
});
