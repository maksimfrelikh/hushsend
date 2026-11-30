import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureStore, type UnknownAction } from '@reduxjs/toolkit';

/**
 * The coordinator of the two waits (README § Invite — one link and one set of words for one receiver):
 * the invite and the 4-digit room held open at once by two SessionControllers, the session on screen
 * driven by whichever of them — or `main` — is active, and the lens that keeps a waiting controller out
 * of `connection`. Real controllers and real crypto against the hub of testing/fakeTransport.ts; the
 * other devices are plain SessionControllers.
 */

const hoisted = vi.hoisted(() => ({
  checkNat: vi.fn(async () => ({ verdict: 'symmetric' as const, ipv6: false })),
  probeStunViews: vi.fn(async () => ({ verdict: 'unknown' as const, addresses: [] as string[] })),
  sweepIncoming: vi.fn(async () => {}),
  sweepDownloadWorker: vi.fn(async () => {}),
  getOrCreateIdentity: vi.fn(() => Promise.reject(new Error('no keystore in this test'))),
}));

vi.mock('../signaling/SignalingClient', async () => ({
  SignalingClient: (await import('../testing/fakeTransport')).FakeSignaling,
}));
vi.mock('../webrtc/PeerConnection', async () => ({
  PeerConnection: (await import('../testing/fakeTransport')).MockPeerConnection,
}));
vi.mock('../natCheck', async (orig) => ({ ...(await orig<object>()), checkNat: hoisted.checkNat }));
vi.mock('../iceServers', async (orig) => ({
  ...(await orig<object>()),
  natCheckUrls: () => ['stun:a.test:3478', 'stun:b.test:3478'],
}));
vi.mock('../stunCheck', async (orig) => ({
  ...(await orig<object>()),
  probeStunViews: hoisted.probeStunViews,
}));
vi.mock('../transfer/opfs', async (orig) => ({
  ...(await orig<object>()),
  sweepIncoming: hoisted.sweepIncoming,
}));
vi.mock('../transfer/streamDownload', async (orig) => ({
  ...(await orig<object>()),
  sweepDownloadWorker: hoisted.sweepDownloadWorker,
}));
vi.mock('../crypto/identity', async (orig) => ({
  ...(await orig<object>()),
  getOrCreateIdentity: hoisted.getOrCreateIdentity,
}));

import { InviteCoordinator, INVITE_TTL_MS, lostCause } from './InviteCoordinator';
import { SessionController, INVITE_UNSUPPORTED_REASON } from '../SessionController';
import { hub, resetTransport, type MockPeerConnection } from '../testing/fakeTransport';
import { Keystore, MemoryKeystoreBackend } from '../keystore';
import { parseLink } from '../link/link';
import type { AppDispatch } from '../../store';
import connection, { connectionActions } from '../../store/connectionSlice';
import transfer from '../../store/transferSlice';
import history from '../../store/historySlice';
import dev from '../../store/devSlice';
import invite, {
  codesBlockState,
  codesDue,
  inviteActions,
  serverUnreachable,
} from '../../store/inviteSlice';
import type { PrivacyMode } from '../iceServers';

const DIRECT = "couldn't connect directly (Max privacy)";

function newStore() {
  return configureStore({ reducer: { connection, transfer, history, dev, invite } });
}

interface CtrlInternals {
  signaling: { id: string } | null;
  peer: MockPeerConnection | null;
  privacyMode: PrivacyMode;
  established: boolean;
}
interface CoInternals {
  main: SessionController;
  active: SessionController;
  pair: { ctrl: SessionController } | null;
  room: { ctrl: SessionController } | null;
}
const inner = (c: SessionController): CtrlInternals => c as unknown as CtrlInternals;

/** This page: the coordinator, its store, and every action type it dispatched. */
function page() {
  const store = newStore();
  const types: string[] = [];
  const dispatch = ((action: UnknownAction) => {
    types.push(action.type);
    return store.dispatch(action);
  }) as AppDispatch;
  const co = new InviteCoordinator(dispatch, store.getState);
  const internals = co as unknown as CoInternals;
  return {
    co,
    store,
    types,
    internals,
    conn: () => store.getState().connection,
    inv: () => store.getState().invite,
    pairCtrl: () => internals.pair!.ctrl,
    roomCtrl: () => internals.room!.ctrl,
  };
}
type Page = ReturnType<typeof page>;

/** Another device: a plain controller. */
function device() {
  const store = newStore();
  const sc = new SessionController(store.dispatch);
  (sc as unknown as { keystore: Keystore }).keystore = new Keystore(new MemoryKeystoreBackend());
  return { sc, store, conn: () => store.getState().connection, internals: inner(sc) };
}
type Device = ReturnType<typeof device>;

const settle = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const pcOf = (c: SessionController): MockPeerConnection => {
  const peer = inner(c).peer;
  if (!peer) throw new Error('no PeerConnection');
  return peer;
};

async function started(): Promise<Page & { pairId: string; roomId: string }> {
  const p = page();
  p.co.startInvite();
  await settle();
  expect(p.inv().pair.state).toBe('ready');
  expect(p.inv().room.state).toBe('ready');
  return {
    ...p,
    pairId: inner(p.pairCtrl()).signaling!.id,
    roomId: inner(p.roomCtrl()).signaling!.id,
  };
}

async function joinByWord(p: Page, wrong = false): Promise<Device> {
  const d = device();
  const words = [...p.inv().pair.words!];
  if (wrong) words[4] = words[4] === words[3] ? words[2] : words[3];
  void d.sc.joinWordsSession(words);
  await settle();
  return d;
}

async function joinByToken(p: Page): Promise<Device> {
  const d = device();
  const url = p.inv().pair.link!;
  const link = parseLink(url.slice(url.indexOf('#')))!;
  void d.sc.joinLinkSession(link.rendezvous, link.secret, 'link');
  await settle();
  return d;
}

async function joinRoom(p: Page): Promise<Device> {
  const d = device();
  void d.sc.joinRoomSession(p.inv().room.code!);
  await settle();
  return d;
}

/** `destroy` reached the server before the socket closed. */
function destroyedThenClosed(id: string): void {
  const destroy = hub.events.indexOf(`destroy ${id}`);
  expect(destroy, `destroy ${id}`).toBeGreaterThanOrEqual(0);
  expect(hub.events.indexOf(`close ${id}`), `close ${id}`).toBeGreaterThan(destroy);
}
const openIds = (): string[] => hub.open().map((s) => s.id);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  resetTransport();
  for (const fn of Object.values(hoisted)) fn.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('two waits, and the session stays idle while they wait', () => {
  it('startInvite: the invite (a link and five words) and the room (a code), connection untouched', async () => {
    const p = await started();
    expect(p.inv().pair.words).toHaveLength(5);
    expect(p.inv().pair.link).toMatch(/#[A-Za-z0-9_-]{22}\./);
    expect(p.inv().room.code).toMatch(/^\d+$/);
    expect(p.inv().attempts).toEqual({ count: 0, max: 10 });
    expect(p.conn().status).toBe('idle');
    expect(p.types.filter((t) => t.startsWith('connection/'))).toEqual([]);
  });
});

describe('an attempt through the invite', () => {
  it('wins: connection follows it, the room is closed in the same call — no socket left at connected', async () => {
    const p = await started();
    const b = await joinByWord(p);
    expect(p.conn()).toMatchObject({
      status: 'pairing',
      method: 'words',
      credential: p.inv().pair.words,
    });
    expect(p.inv().engaged).toBe(true);
    expect(p.store.getState().dev.selfId).toBe(p.pairId); // kept while it waited
    let atConnected: string[] | null = null;
    p.store.subscribe(() => {
      if (p.conn().status === 'connected' && atConnected === null) {
        atConnected = [];
        queueMicrotask(() => {
          atConnected = openIds().filter((id) => id === p.pairId || id === p.roomId);
        });
      }
    });
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('connected');
    expect(b.conn().status).toBe('connected');
    expect(atConnected).toEqual([]);
    destroyedThenClosed(p.roomId);
    // The quiet close of the room said nothing to `connection`.
    expect(p.types.filter((t) => t === 'connection/reset')).toEqual([]);
    expect(p.inv().pair.state).toBe('none');
    expect(p.inv().room.state).toBe('none');
  });

  it('pauses the room: a newcomer there is only cached, a pick is answered busy', async () => {
    const p = await started();
    await joinByToken(p);
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'link' });
    const c = await joinRoom(p);
    expect(p.inv().room.roster.map((r) => r.id)).toEqual([c.internals.signaling!.id]);
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'link' }); // not promoted
    c.sc.pickPeer(p.roomId);
    await settle();
    expect(c.conn().notice).toEqual({ kind: 'busy', peerId: p.roomId });
    expect(c.conn().status).toBe('awaitingPeer');
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'link' });
    expect(inner(p.roomCtrl()).peer).toBeNull();
  });

  it('fails for good (no direct path): the room is closed with it', async () => {
    const p = await started();
    await joinByToken(p);
    pcOf(p.pairCtrl()).failIce();
    await settle();
    expect(p.conn()).toMatchObject({ status: 'failed', error: DIRECT, relayRetry: 'offered' });
    destroyedThenClosed(p.roomId);
    expect(p.inv().room.state).toBe('none');
    expect(p.inv().engaged).toBe(false);
  });

  it('fails, nobody in the room: back to waiting with the SAME codes, connection idle', async () => {
    const p = await started();
    const before = { link: p.inv().pair.link, words: p.inv().pair.words, code: p.inv().room.code };
    const b = await joinByWord(p, /* wrong */ true);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('idle');
    expect(p.inv()).toMatchObject({
      pair: { state: 'ready', link: before.link, words: before.words },
      room: { state: 'ready', code: before.code },
      attempts: { count: 1, max: 10 },
      engaged: false,
    });
    expect(openIds()).toEqual(expect.arrayContaining([p.pairId, p.roomId]));
  });

  it('fails, somebody in the room: the invite is closed and the lobby takes over', async () => {
    const p = await started();
    const b = await joinByWord(p, true);
    const c = await joinRoom(p);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn()).toMatchObject({ status: 'awaitingPeer', method: 'room', room: c.conn().room });
    expect(p.conn().roster.map((r) => r.id)).toEqual([c.internals.signaling!.id]);
    destroyedThenClosed(p.pairId);
    expect(p.internals.active).toBe(p.internals.room!.ctrl);
    // …and the lobby works: the member picks this page and they pair.
    c.sc.pickPeer(p.roomId);
    await settle();
    expect(p.conn().status).toBe('pairing');
  });

  it('cancelAttempt: the attempt ends as a failed one and the invite waits again', async () => {
    const p = await started();
    await joinByToken(p);
    p.co.cancelAttempt();
    await settle();
    expect(p.conn().status).toBe('idle');
    expect(p.inv()).toMatchObject({
      pair: { state: 'ready' },
      attempts: { count: 1 },
      engaged: false,
    });
  });
});

describe('somebody enters the room while the invite only waits', () => {
  it('the room becomes the lobby, the invite is destroyed and closed', async () => {
    const p = await started();
    const c = await joinRoom(p);
    expect(p.conn()).toMatchObject({ status: 'awaitingPeer', method: 'room' });
    expect(p.conn().roster.map((r) => r.id)).toEqual([c.internals.signaling!.id]);
    destroyedThenClosed(p.pairId);
    expect(p.inv().pair.state).toBe('none');
    // its own id, kept while it waited, is the session's now (the DEV diagnostics read it)
    expect(p.store.getState().dev.selfId).toBe(p.roomId);
  });
});

describe('time, the server, and a taken token', () => {
  it('the TTL closes both waits — destroy before close — and the block says expired', async () => {
    const p = await started();
    await settle(INVITE_TTL_MS);
    expect(p.inv().pair.state).toBe('expired');
    expect(p.inv().room.state).toBe('expired');
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    expect(openIds()).toEqual([]);
    expect(p.types.filter((t) => t.startsWith('connection/'))).toEqual([]);
  });

  it('no server: both waits are lost', async () => {
    hub.connectFail = true;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv().pair.state).toBe('lost');
    expect(p.inv().room.state).toBe('lost');
    expect(p.conn().status).toBe('idle');
    hub.connectFail = false;
    p.co.retryServer();
    await settle();
    expect(p.inv().pair.state).toBe('ready');
    expect(p.inv().room.state).toBe('ready');
  });

  it('a create refused with 4005: that wait is lost, the other stands', async () => {
    hub.refuseCreate = { kind: 'invite', code: 4005, reason: 'no free rooms' };
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv().pair.state).toBe('lost');
    expect(p.inv().room.state).toBe('ready');
  });

  it('4012 token taken: one more try with new secrets, then lost', async () => {
    hub.tokenTaken = 1;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv().pair.state).toBe('ready');

    resetTransport();
    hub.tokenTaken = 2;
    const q = page();
    q.co.startInvite();
    await settle();
    expect(q.inv().pair.state).toBe('lost');
    expect(q.inv().room.state).toBe('ready');
  });
});

describe('an entry while the waits are open', () => {
  it('a code typed: both waits are destroyed and closed first, then the join runs', async () => {
    const other = device();
    void other.sc.createRoomSession();
    await settle();
    const p = await started();
    void p.co.joinRoomSession(other.conn().room!);
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    await settle();
    expect(p.conn()).toMatchObject({
      status: 'awaitingPeer',
      method: 'room',
      room: other.conn().room,
    });
    expect(p.internals.active).toBe(p.internals.main);
    expect(p.inv().pair.state).toBe('none');
    expect(p.inv().room.state).toBe('none');
  });

  it('a link opened (the page loaded with one, or hashchange): the waits close, the link is followed', async () => {
    const other = device();
    void other.sc.createLinkSession('link');
    await settle();
    const url = other.conn().credential![0];
    const link = parseLink(url.slice(url.indexOf('#')))!;
    const p = await started();
    void p.co.joinLinkSession(link.rendezvous, link.secret, 'link');
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    await settle();
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'link' });
  });
});

describe('cancelInvite (Back on Invite)', () => {
  it('while waiting: both waits destroyed and closed, the block empty — the screen is the home', async () => {
    const p = await started();
    p.co.cancelInvite();
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    expect(openIds()).toEqual([]);
    expect(codesBlockState(p.inv())).toBe('none');
    expect(p.conn().status).toBe('idle');
  });

  it('after the codes expired: nothing is open, and the block is emptied all the same', async () => {
    const p = await started();
    await settle(INVITE_TTL_MS);
    expect(codesBlockState(p.inv())).toBe('expired');
    p.co.cancelInvite();
    expect(codesBlockState(p.inv())).toBe('none');
    expect(p.inv().attempts).toEqual({ count: 0, max: 0 });
  });

  it('after the server could not be reached: the block is emptied', async () => {
    hub.connectFail = true;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(codesBlockState(p.inv())).toBe('lost');
    p.co.cancelInvite();
    expect(codesBlockState(p.inv())).toBe('none');
  });

  it('an entry after the codes expired (a link from the address bar) empties the block too', async () => {
    const other = device();
    void other.sc.createRoomSession();
    await settle();
    const p = await started();
    await settle(INVITE_TTL_MS);
    void p.co.joinRoomSession(other.conn().room!);
    expect(codesBlockState(p.inv())).toBe('none');
    await settle();
    expect(p.conn()).toMatchObject({ status: 'awaitingPeer', method: 'room' });
  });

  it('leaves an attempt under way alone', async () => {
    const p = await started();
    await joinByToken(p);
    expect(p.conn().status).toBe('pairing');
    p.co.cancelInvite();
    expect(p.conn().status).toBe('pairing');
    expect(p.inv().pair.state).toBe('ready');
  });
});

describe('an attempt that ends the invite as compromised', () => {
  it("a refused description by the link: connection fails as tampered, the room goes with it, the session is marked as this page's own", async () => {
    const p = await started();
    await joinByToken(p);
    pcOf(p.pairCtrl()).handlers.onTampered?.(
      'the connection description was tampered with — it must name exactly one certificate (possible man-in-the-middle)',
    );
    await settle();
    expect(p.conn()).toMatchObject({ status: 'failed' });
    expect(p.conn().error).toMatch(/tampered with/);
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    expect(p.inv()).toMatchObject({ engaged: false, ownSession: true });
    expect(codesBlockState(p.inv())).toBe('none');
    p.co.regenerate(); // the screen's way on: new codes
    await settle();
    expect(p.inv().pair.state).toBe('ready');
    expect(p.inv().ownSession).toBe(false);
  });

  it('a refused description by the word: one counted attempt, back to the same codes, the room kept', async () => {
    const p = await started();
    const before = { pair: p.inv().pair, room: p.inv().room.code };
    await joinByWord(p);
    pcOf(p.pairCtrl()).handlers.onTampered?.(
      'the connection description was tampered with — it must name exactly one certificate (possible man-in-the-middle)',
    );
    await settle();
    expect(p.conn().status).toBe('idle');
    expect(p.inv()).toMatchObject({
      pair: before.pair,
      attempts: { count: 1, max: 10 },
      ownSession: false,
    });
    expect(p.inv().room.code).toBe(before.room);
    expect(openIds()).toEqual(expect.arrayContaining([p.pairId, p.roomId]));
  });

  it("a joiner of somebody else's codes is not marked as its own session", async () => {
    const q = page();
    void q.co.joinWordsSession(['bathrobe', 'gadget', 'spider', 'ladder', 'digit']);
    await settle(1_000);
    expect(q.conn().status).toBe('failed');
    expect(q.inv().ownSession).toBe(false);
  });
});

describe('"New words" on a failure screen opens a new invite', () => {
  it('a joiner by the words that failed: the session ends, both waits open — no other create path', async () => {
    const q = page();
    void q.co.joinWordsSession(['bathrobe', 'gadget', 'spider', 'ladder', 'digit']); // nobody there
    await settle(1_000);
    expect(q.conn().status).toBe('failed');
    q.co.regenerate();
    expect(q.conn().status).toBe('idle');
    await settle();
    expect(q.inv().pair.state).toBe('ready');
    expect(q.inv().room.state).toBe('ready');
    expect(q.internals.active).toBe(q.internals.main);
  });

  it('after an invite that failed for good: its codes are let go and new ones are made', async () => {
    const p = await started();
    const old = { link: p.inv().pair.link, code: p.inv().room.code };
    await joinByToken(p);
    pcOf(p.pairCtrl()).failIce();
    await settle();
    expect(p.conn().status).toBe('failed');
    p.co.regenerate();
    expect(p.conn().status).toBe('idle');
    await settle();
    expect(p.inv().pair.state).toBe('ready');
    expect(p.inv().pair.link).not.toBe(old.link);
    expect(p.internals.active).toBe(p.internals.main);
  });
});

describe('the privacy mode and the network check', () => {
  it('the mode reaches every controller', async () => {
    const p = await started();
    p.co.setPrivacyMode('reliable');
    for (const c of [p.internals.main, p.pairCtrl(), p.roomCtrl()])
      expect(inner(c).privacyMode).toBe('reliable');
  });

  it('runs ONCE per generation of codes, into the invite slice — not once per wait', async () => {
    const p = await started();
    expect(hoisted.checkNat).toHaveBeenCalledTimes(1);
    expect(p.inv().nat).toEqual({ verdict: 'symmetric', ipv6: false });
    expect(p.conn().nat).toBeNull();
    p.co.setPrivacyMode('reliable');
    p.co.setPrivacyMode('max');
    await settle();
    expect(hoisted.checkNat).toHaveBeenCalledTimes(1);
    // A failed attempt resets `connection`; the result stays where it is. (The joining device runs its
    // own check, as every Max-privacy entry does — that is the second call.)
    const b = await joinByWord(p, true);
    expect(hoisted.checkNat).toHaveBeenCalledTimes(2);
    expect(p.conn().nat).toEqual({ verdict: 'symmetric', ipv6: false }); // followed the invite in
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('idle');
    expect(p.inv().nat).toEqual({ verdict: 'symmetric', ipv6: false });
    p.co.newCodes();
    await settle();
    expect(hoisted.checkNat).toHaveBeenCalledTimes(3); // one more for the new codes
  });

  it('switching to Max with codes up starts the check the generation has not had', async () => {
    const p = page();
    p.co.setPrivacyMode('reliable');
    p.co.startInvite();
    await settle();
    expect(hoisted.checkNat).not.toHaveBeenCalled();
    p.co.setPrivacyMode('max');
    await settle();
    expect(hoisted.checkNat).toHaveBeenCalledTimes(1);
  });
});

describe('the page’s one-time work', () => {
  it('runs once however many controllers the page holds, and the identity is made once', async () => {
    const p = page();
    p.co.boot();
    p.co.startInvite();
    await settle();
    p.co.boot();
    p.co.newCodes(); // disposes two controllers and makes two more
    await settle();
    expect(hoisted.probeStunViews).toHaveBeenCalledTimes(1);
    expect(hoisted.sweepIncoming).toHaveBeenCalledTimes(1);
    expect(hoisted.sweepDownloadWorker).toHaveBeenCalledTimes(1);
    expect(hoisted.getOrCreateIdentity).toHaveBeenCalledTimes(1);
  });
});

describe('the page goes away', () => {
  it('pagehide closes every socket of every controller, the invite destroyed first', async () => {
    const p = await started();
    p.co.closeOnPageHide();
    expect(openIds()).toEqual([]);
    destroyedThenClosed(p.pairId);
  });
});

/** The hub's socket of a controller. */
const sockOf = (c: SessionController) => hub.sockets.find((s) => s.id === inner(c).signaling!.id)!;
const peerIdOf = (c: SessionController): string | null =>
  (c as unknown as { peerId: string | null }).peerId;
/** Controllers of this page engaged in a pairing right now — never more than one. */
function pairingsOn(p: Page): number {
  const ctrls = [p.internals.main, p.internals.pair?.ctrl, p.internals.room?.ctrl];
  return ctrls.filter((c) => c && peerIdOf(c) !== null).length;
}

describe('one pairing on the page at a time', () => {
  it('a pair-request into the WAITING room from nobody in it starts nothing; the real member pairs', async () => {
    const p = await started();
    sockOf(p.roomCtrl()).handlers.onSignal?.('pzzzz', { kind: 'pair-request' });
    await settle();
    expect(peerIdOf(p.roomCtrl())).toBeNull();
    expect(inner(p.roomCtrl()).peer).toBeNull();
    expect(hub.frames.filter((f) => f.to === 'pzzzz')).toEqual([]);
    expect(p.conn().status).toBe('idle');
    const c = await joinRoom(p);
    expect(p.conn()).toMatchObject({ status: 'awaitingPeer', method: 'room' });
    c.sc.pickPeer(p.roomId);
    await settle();
    expect(c.conn().notice).toBeNull();
    expect(p.conn().status).toBe('pairing');
    expect(peerIdOf(p.roomCtrl())).toBe(c.internals.signaling!.id);
    expect(pairingsOn(p)).toBe(1);
  });

  it('a forged pair-request, then a guest by the token: only the invite pairs', async () => {
    const p = await started();
    sockOf(p.roomCtrl()).handlers.onSignal?.('pzzzz', { kind: 'pair-request' });
    await settle();
    await joinByToken(p);
    expect(peerIdOf(p.roomCtrl())).toBeNull();
    expect(peerIdOf(p.pairCtrl())).not.toBeNull();
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'link' });
    expect(pairingsOn(p)).toBe(1);
  });

  it('a member in the room makes it the lobby first, and its pick is the one pairing', async () => {
    const p = await started();
    // The member is in the room — so the room is the lobby by then; the request reaches the lobby.
    const c = await joinRoom(p);
    expect(p.internals.active).toBe(p.internals.room!.ctrl);
    c.sc.pickPeer(p.roomId);
    await settle();
    expect(pairingsOn(p)).toBe(1);
  });
});

describe('cancelling a lobby pick on the SAS screen', () => {
  it('goes back to the lobby in the store as in the core: no stale words, the next pick works', async () => {
    const p = await started();
    const c = await joinRoom(p);
    c.sc.pickPeer(p.roomId);
    await settle();
    pcOf(p.roomCtrl()).open();
    pcOf(c.sc).open();
    await settle(50);
    expect(p.conn().status).toBe('awaitingSas');
    p.co.cancelAttempt();
    await settle();
    expect(p.conn()).toMatchObject({
      status: 'awaitingPeer',
      method: 'room',
      sas: null,
      sasRole: null,
    });
    expect(peerIdOf(p.roomCtrl())).toBeNull();
    // The peer's channel closed under it: it fails its SAS pairing, and the lobby takes the next one.
    expect(c.conn().status).toBe('failed');
    const d = device(); // the lobby's code is on the lobby screen now (connection.room)
    void d.sc.joinRoomSession(p.conn().room!);
    await settle();
    d.sc.pickPeer(p.roomId);
    await settle();
    expect(p.conn().status).toBe('pairing');
  });
});

describe('a guest that leaves an attempt by the link', () => {
  it('before any transport (Max): a failed attempt — counted, the same codes, no retry offered', async () => {
    const p = await started();
    const before = { link: p.inv().pair.link, words: p.inv().pair.words };
    const b = await joinByToken(p);
    expect(pcOf(p.pairCtrl()).remoteFingerprint()).not.toBeNull(); // the descriptions crossed
    b.sc.dispose();
    await settle();
    expect(p.conn()).toMatchObject({ status: 'idle', relayRetry: 'none' });
    expect(p.inv()).toMatchObject({
      pair: { state: 'ready', ...before },
      attempts: { count: 1 },
      engaged: false,
    });
    expect(openIds()).toEqual(expect.arrayContaining([p.pairId, p.roomId]));
  });

  it('but ICE failing with the guest still there stays the direct failure, with the relay retry', async () => {
    const p = await started();
    await joinByToken(p);
    pcOf(p.pairCtrl()).failIce();
    await settle();
    expect(p.conn()).toMatchObject({ status: 'failed', error: DIRECT, relayRetry: 'offered' });
    expect(p.inv().attempts.count).toBe(0);
  });
});

describe('a failed attempt leaves nothing to the next', () => {
  it('a path-attest the failing guest slipped in does not decide the next attempt’s path', async () => {
    const p = await started();
    const b = await joinByWord(p, /* wrong */ true);
    pcOf(p.pairCtrl()).open();
    void pcOf(b.sc).send(JSON.stringify({ kind: 'path-attest', addrs: ['203.0.113.66'] }));
    await settle(1);
    pcOf(b.sc).open();
    await settle();
    expect(p.inv().attempts.count).toBe(1);
    expect(
      (p.pairCtrl() as unknown as { pendingPathAttest: unknown }).pendingPathAttest,
    ).toBeNull();
    const c = await joinByToken(p);
    pcOf(p.pairCtrl()).open();
    await settle(5);
    pcOf(c.sc).open();
    await settle(50);
    expect(p.conn().status).toBe('connected');
    const devState = p.store.getState().dev;
    expect(devState.pathPeerAddrs).toEqual(['192.0.2.7']);
    expect(devState.pathVerdict).toBe('ok');
  });

  it('the room is unpaused: after a failed attempt a room member’s pick is taken, not answered busy', async () => {
    const p = await started();
    const b = await joinByWord(p, true);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('idle');
    const c = await joinRoom(p);
    c.sc.pickPeer(p.roomId);
    await settle();
    expect(c.conn().notice).toBeNull();
    expect(p.conn()).toMatchObject({ status: 'pairing', method: 'room' });
  });
});

describe('the generation’s time', () => {
  it('retryServer does not lengthen it: a wait made again ends with the generation', async () => {
    hub.refuseCreate = { kind: 'lobby', code: 4005, reason: 'no free rooms' };
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv()).toMatchObject({ pair: { state: 'ready' }, room: { state: 'lost' } });
    hub.refuseCreate = null;
    await settle(INVITE_TTL_MS / 2);
    p.co.retryServer();
    await settle();
    expect(p.inv().room.state).toBe('ready');
    await settle(INVITE_TTL_MS / 2);
    expect(p.inv().pair.state).toBe('expired');
    expect(p.inv().room.state).toBe('expired');
  });
});

describe('whether the last session connected (the desktop home makes codes by itself otherwise)', () => {
  const due = (p: Page): boolean => codesDue(p.inv(), p.conn().status);

  it('a fresh page is due codes; the codes being made, or ready, are not due again', async () => {
    const p = page();
    expect(due(p)).toBe(true);
    p.co.startInvite();
    expect(due(p)).toBe(false);
    await settle();
    expect(due(p)).toBe(false);
  });

  it('connected through the invite, then "Close channel": the flag outlives the reset, no codes are due', async () => {
    const p = await started();
    const b = await joinByWord(p);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('connected');
    expect(p.inv().wasConnected).toBe(true);
    p.co.dispose();
    expect(p.conn().status).toBe('idle');
    expect(codesBlockState(p.inv())).toBe('none');
    expect(p.inv().wasConnected).toBe(true);
    expect(due(p)).toBe(false);
    // "New codes": the flag goes, a generation starts
    p.co.newCodes();
    expect(p.inv().wasConnected).toBe(false);
    await settle();
    expect(p.inv()).toMatchObject({ pair: { state: 'ready' }, room: { state: 'ready' } });
  });

  it('connected, then the channel lost: the failure screen and "Back home" keep the flag', async () => {
    const p = await started();
    const b = await joinByToken(p);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('connected');
    pcOf(b.sc).close();
    await settle();
    expect(p.conn().status).toBe('failed');
    expect(p.inv().wasConnected).toBe(true);
    p.co.dispose(); // "Back home"
    expect(p.conn().status).toBe('idle');
    expect(due(p)).toBe(false);
  });

  it('a failed attempt, a failure for good and a cancel never set it: codes are due again at home', async () => {
    const p = await started();
    const b = await joinByWord(p, /* wrong */ true);
    pcOf(p.pairCtrl()).open();
    pcOf(b.sc).open();
    await settle();
    expect(p.conn().status).toBe('idle'); // back to the same codes
    expect(p.inv().wasConnected).toBe(false);
    await joinByToken(p);
    pcOf(p.pairCtrl()).failIce();
    await settle();
    expect(p.conn().status).toBe('failed');
    p.co.dispose(); // "Back home"
    expect(due(p)).toBe(true);
  });

  it('any authenticated session sets it, the reset of the session keeps it, the next entry clears it', async () => {
    const p = page();
    p.store.dispatch(connectionActions.connectionEstablished());
    expect(p.inv().wasConnected).toBe(true);
    p.store.dispatch(inviteActions.reset());
    expect(p.inv().wasConnected).toBe(true);
    // an entry: the server sees it anyway, and only a session of its own that connects sets it again
    void p.co.joinRoomSession('1234');
    expect(p.inv().wasConnected).toBe(false);
    await settle();
  });
});

describe('why the codes are lost: the server out of reach, or a refusal', () => {
  it('lostCause: an application close, 1011 and 1013 are a refusal; no open, 1006 and the rest are the network', () => {
    expect(lostCause('closed', 4011)).toBe('server');
    expect(lostCause('closed', 4005)).toBe('server');
    expect(lostCause('closed', 1011)).toBe('server');
    expect(lostCause('closed', 1013)).toBe('server');
    expect(lostCause('closed', 1000)).toBe('network');
    expect(lostCause('signaling connection failed', null)).toBe('network');
    expect(lostCause('closed', 1006)).toBe('network');
    expect(lostCause(INVITE_UNSUPPORTED_REASON, null)).toBe('server');
  });

  it('no server at all: both parts lost by the network — the join block is held', async () => {
    hub.connectFail = true;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv().lostBy).toEqual({ pair: 'network', room: 'network' });
    expect(serverUnreachable(p.inv())).toBe(true);
  });

  it('both creates refused (the create limit, a taken token twice): lost, but the join stays live', async () => {
    hub.refuseCreate = { kind: 'lobby', code: 4011, reason: 'too many creates' };
    hub.tokenTaken = 2;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(codesBlockState(p.inv())).toBe('lost');
    expect(p.inv().lostBy).toEqual({ pair: 'server', room: 'server' });
    expect(serverUnreachable(p.inv())).toBe(false);
    // "Try again" makes them again, and the cause goes with the lost part
    hub.refuseCreate = null;
    p.co.retryServer();
    await settle();
    expect(p.inv().lostBy).toEqual({ pair: null, room: null });
  });

  it('a server from before invites refuses the invite: a refusal too', async () => {
    hub.inviteUnsupported = true;
    const p = page();
    p.co.startInvite();
    await settle();
    expect(p.inv().pair.state).toBe('lost');
    expect(p.inv().lostBy.pair).toBe('server');
  });
});

describe('a guest that goes silent after it came through the codes', () => {
  it('cancelAttempt (Cancel on the Connecting screen): counted, back to the same codes', async () => {
    const p = await started();
    const before = { link: p.inv().pair.link, code: p.inv().room.code };
    await joinByWord(p); // the guest never opens its channel
    expect(p.conn().status).toBe('pairing');
    expect(p.inv().engaged).toBe(true);
    p.co.cancelAttempt();
    await settle();
    expect(p.conn().status).toBe('idle');
    expect(p.inv()).toMatchObject({
      pair: { state: 'ready', link: before.link },
      room: { state: 'ready', code: before.code },
      attempts: { count: 1, max: 10 },
      engaged: false,
    });
  });

  it('with somebody in the room the cancel leads to the lobby', async () => {
    const p = await started();
    await joinByToken(p);
    await joinRoom(p);
    p.co.cancelAttempt();
    await settle();
    expect(p.conn()).toMatchObject({ status: 'awaitingPeer', method: 'room' });
  });
});

describe('"Forget pinned devices" with the codes up', () => {
  it('closes both waits first (destroy before close), makes no codes until the wipe is done', async () => {
    const p = await started();
    let done!: () => void;
    const wipe = new Promise<void>((r) => (done = r));
    const spy = vi.spyOn(p.internals.main, 'resetIdentity').mockImplementation(() => wipe);
    const reset = p.co.resetIdentity();
    destroyedThenClosed(p.pairId);
    destroyedThenClosed(p.roomId);
    expect(codesBlockState(p.inv())).toBe('none');
    expect(p.inv().identityReset).toBe(true);
    expect(codesDue(p.inv(), p.conn().status)).toBe(false);
    p.co.startInvite(); // "New codes" in the window: nothing
    expect(codesBlockState(p.inv())).toBe('none');
    done();
    await reset;
    expect(spy).toHaveBeenCalledOnce();
    expect(p.inv().identityReset).toBe(false);
    expect(codesDue(p.inv(), p.conn().status)).toBe(true);
  });
});
