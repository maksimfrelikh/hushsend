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

import { InviteCoordinator, INVITE_TTL_MS } from './InviteCoordinator';
import { SessionController } from '../SessionController';
import { hub, resetTransport, type MockPeerConnection } from '../testing/fakeTransport';
import { Keystore, MemoryKeystoreBackend } from '../keystore';
import { parseLink } from '../link/link';
import type { AppDispatch } from '../../store';
import connection from '../../store/connectionSlice';
import transfer from '../../store/transferSlice';
import history from '../../store/historySlice';
import dev from '../../store/devSlice';
import invite from '../../store/inviteSlice';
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
