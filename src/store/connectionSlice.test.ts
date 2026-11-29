import { describe, it, expect } from 'vitest';
import reducer, { connectionActions } from './connectionSlice';
import type { PeerInfo } from '../types/protocol';

/**
 * Mesh-lobby roster projection + the lobby FSM affordances (room method). The roster is a plain
 * serializable list maintained from welcome (set) / peer-joined (add) / peer-left (remove); the
 * "busy" notice is a transient rejection; `returnToLobby` brings a bounced pick back to the lobby
 * WITHOUT leaving the room; and `joining → awaitingPeer` lets a room joiner land in the lobby.
 */

const peer = (id: string, joinedAt = 1000): PeerInfo => ({ id, joinedAt });

describe('connection slice — lobby roster', () => {
  it('rosterSet replaces the roster (the existing-room peers from welcome)', () => {
    const s = reducer(undefined, connectionActions.rosterSet([peer('alpha-fox'), peer('zeta-owl')]));
    expect(s.roster.map((p) => p.id)).toEqual(['alpha-fox', 'zeta-owl']);
    // a later set wins (e.g. a fresh welcome)
    const s2 = reducer(s, connectionActions.rosterSet([peer('calm-lynx')]));
    expect(s2.roster.map((p) => p.id)).toEqual(['calm-lynx']);
  });

  it('rosterAdd appends a newcomer and is idempotent on id', () => {
    let s = reducer(undefined, connectionActions.rosterSet([peer('alpha-fox')]));
    s = reducer(s, connectionActions.rosterAdd(peer('zeta-owl', 2000)));
    expect(s.roster.map((p) => p.id)).toEqual(['alpha-fox', 'zeta-owl']);
    expect(s.roster[1]).toMatchObject({ id: 'zeta-owl', joinedAt: 2000 });
    // a duplicate peer-joined for the same id does not double it
    s = reducer(s, connectionActions.rosterAdd(peer('zeta-owl')));
    expect(s.roster.filter((p) => p.id === 'zeta-owl')).toHaveLength(1);
  });

  it('rosterRemove drops the leaver and clears a stale "busy" notice naming it', () => {
    let s = reducer(undefined, connectionActions.rosterSet([peer('alpha-fox'), peer('zeta-owl')]));
    s = reducer(s, connectionActions.lobbyNotice({ kind: 'busy', peerId: 'zeta-owl' }));
    expect(s.notice).toEqual({ kind: 'busy', peerId: 'zeta-owl' });
    s = reducer(s, connectionActions.rosterRemove({ peerId: 'zeta-owl' }));
    expect(s.roster.map((p) => p.id)).toEqual(['alpha-fox']);
    expect(s.notice).toBeNull(); // the busy peer left → notice cleared
  });

  it('rosterRemove of a DIFFERENT peer keeps an unrelated busy notice', () => {
    let s = reducer(undefined, connectionActions.rosterSet([peer('a'), peer('b')]));
    s = reducer(s, connectionActions.lobbyNotice({ kind: 'busy', peerId: 'b' }));
    s = reducer(s, connectionActions.rosterRemove({ peerId: 'a' }));
    expect(s.notice).toEqual({ kind: 'busy', peerId: 'b' });
  });

  it('lobbyNotice sets and clears the transient busy notice', () => {
    let s = reducer(undefined, connectionActions.lobbyNotice({ kind: 'busy', peerId: 'x' }));
    expect(s.notice).toEqual({ kind: 'busy', peerId: 'x' });
    s = reducer(s, connectionActions.lobbyNotice(null));
    expect(s.notice).toBeNull();
  });

  it('lets a room joiner land in the lobby: joining → awaitingPeer (roomReady) is allowed', () => {
    let s = reducer(undefined, connectionActions.joinStarted({ method: 'room', room: '1234' }));
    expect(s.status).toBe('joining');
    s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
    expect(s.status).toBe('awaitingPeer'); // the new transition (mesh lobby)
    expect(s.room).toBe('1234');
  });

  it('returnToLobby (busy bounce): pairing → awaitingPeer, clears per-pair fields, keeps room + roster', () => {
    let s = reducer(undefined, connectionActions.joinStarted({ method: 'room', room: '1234' }));
    s = reducer(s, connectionActions.rosterSet([peer('alpha-fox'), peer('zeta-owl')]));
    s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
    // Pick a peer → pairing (the busy bounce arrives HERE: a busy peer never completes the SAS, so
    // the picker never reaches awaitingSas — it is still in `pairing` when `busy` comes back).
    s = reducer(s, connectionActions.pairingStarted({ peerId: 'zeta-owl' }));
    s = reducer(s, connectionActions.sasRoleResolved({ role: 'picker' }));
    expect(s.status).toBe('pairing');
    // bounce back to the lobby
    s = reducer(s, connectionActions.returnToLobby());
    expect(s.status).toBe('awaitingPeer');
    expect(s.peerId).toBeNull();
    expect(s.sas).toBeNull();
    expect(s.sasRole).toBeNull();
    expect(s.room).toBe('1234'); // room + roster survive so the human can pick another peer
    expect(s.roster.map((p) => p.id)).toEqual(['alpha-fox', 'zeta-owl']);
  });

  it('returnToLobby from awaitingSas: back to the lobby, the SAS words and role cleared', () => {
    // A lobby pick cancelled while the three words are on screen, or a `busy` from the engaged peer
    // then: the core has already gone back to the lobby, and the store must follow — not stay on a
    // SAS screen whose words belong to a pairing that no longer exists.
    let s = reducer(undefined, connectionActions.createStarted({ method: 'room' }));
    s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
    s = reducer(s, connectionActions.pairingStarted({ peerId: 'zeta-owl' }));
    s = reducer(s, connectionActions.sasRoleResolved({ role: 'reader' }));
    s = reducer(s, connectionActions.sasReady({ sas: 'alpha bravo charlie' }));
    expect(s.status).toBe('awaitingSas');
    s = reducer(s, connectionActions.returnToLobby());
    expect(s).toMatchObject({ status: 'awaitingPeer', sas: null, sasRole: null, peerId: null, room: '1234' });
    // …and it opens nothing else: awaitingSas still cannot reach `connected` without `confirming`.
    s = reducer(s, connectionActions.pairingStarted({ peerId: 'alpha-fox' }));
    s = reducer(s, connectionActions.sasReady({ sas: 'delta echo foxtrot' }));
    s = reducer(s, connectionActions.connectionEstablished());
    expect(s.status).toBe('awaitingSas');
  });

  it('roomReady from awaitingSas clears the per-pair fields exactly as returnToLobby does', () => {
    // `awaitingSas → awaitingPeer` is legal, so roomReady can arrive with the SAS on screen (a pairing
    // given up, the room or the invite waiting again): the words, the role, the path verdict and the
    // peer of that pairing must not survive into the wait.
    let s = reducer(undefined, connectionActions.createStarted({ method: 'room' }));
    s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
    s = reducer(s, connectionActions.pairingStarted({ peerId: 'zeta-owl' }));
    s = reducer(s, connectionActions.sasRoleResolved({ role: 'reader' }));
    s = reducer(s, connectionActions.sasReady({ sas: 'alpha bravo charlie' }));
    s = reducer(s, connectionActions.pathSettled({ verdict: 'mismatch' }));
    s = reducer(s, connectionActions.peerAskedRelay());
    expect(s.status).toBe('awaitingSas');
    s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
    expect(s).toMatchObject({
      status: 'awaitingPeer',
      sas: null,
      sasRole: null,
      pathCheck: null,
      peerAsksRelay: false,
      peerId: null,
      room: '1234',
    });
  });

  it('reset clears the roster and the notice', () => {
    let s = reducer(undefined, connectionActions.rosterSet([peer('a')]));
    s = reducer(s, connectionActions.lobbyNotice({ kind: 'busy', peerId: 'a' }));
    s = reducer(s, connectionActions.reset());
    expect(s.roster).toEqual([]);
    expect(s.notice).toBeNull();
    expect(s.status).toBe('idle');
  });
  /**
   * REGRESSION (F2, 2026-09-13). `pathSettled` used to take `{ confirmed: boolean }` and store
   * `'yes' | 'no'`, so `mismatch` — the ONLY positive evidence of an interposer this system can
   * produce — was stored identically to `unknown`, the everyday outcome on Safari. The production
   * bundle tree-shakes the DEV diagnostics that hold the real verdict, so that collapse left the
   * detection with no representation anywhere the user could see it, under copy blaming the browser.
   * These assertions fail against the old reducer: it could not represent the difference at all.
   */
  describe('path attestation verdict (F2)', () => {
    it('keeps mismatch, unknown and ok distinct', () => {
      const settle = (verdict: 'ok' | 'unknown' | 'mismatch') =>
        reducer(undefined, connectionActions.pathSettled({ verdict })).pathCheck;
      expect(settle('ok')).toBe('ok');
      expect(settle('unknown')).toBe('unknown');
      expect(settle('mismatch')).toBe('mismatch');
      expect(settle('mismatch')).not.toBe(settle('unknown')); // the whole point
    });

    it('starts null and is cleared by returnToLobby — it is a per-pair projection, like sas', () => {
      expect(reducer(undefined, { type: '@@init' }).pathCheck).toBeNull();
      let s = reducer(undefined, connectionActions.createStarted({ method: 'room' }));
      s = reducer(s, connectionActions.roomReady({ room: '1234', credential: null }));
      s = reducer(s, connectionActions.pairingStarted({ peerId: 'zeta-owl' }));
      s = reducer(s, connectionActions.pathSettled({ verdict: 'mismatch' }));
      s = reducer(s, connectionActions.returnToLobby());
      expect(s.pathCheck).toBeNull(); // must not bleed into the next pick
    });

    it('reset clears it too', () => {
      let s = reducer(undefined, connectionActions.pathSettled({ verdict: 'mismatch' }));
      s = reducer(s, connectionActions.reset());
      expect(s.pathCheck).toBeNull();
    });
  });
});
