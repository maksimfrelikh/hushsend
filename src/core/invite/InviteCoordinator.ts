import type { UnknownAction } from '@reduxjs/toolkit';
import type { AppDispatch, RootState } from '../../store';
import { connectionActions } from '../../store/connectionSlice';
import { devActions } from '../../store/devSlice';
import { inviteActions, type CodesState, type LostBy } from '../../store/inviteSlice';
import {
  SessionController,
  SharedIdentity,
  ATTEMPTS_REASON,
  WAIT_EXPIRED_REASON,
  INVITE_UNSUPPORTED_REASON,
  natCheckUrlsForSession,
  type SessionHooks,
} from '../SessionController';
import { defaultKeystore } from '../keystore';
import { checkNat, type NatCheckResult } from '../natCheck';
import { DEFAULT_PRIVACY_MODE, type PrivacyMode } from '../iceServers';
import type { PeerInfo } from '../../types/protocol';

/**
 * How long a generation of codes waits for somebody before both waits are closed and the code block
 * says "expired". Under the server's own TTL for both rooms (630 s), so it is this side that ends the
 * wait, with `destroy`, and not the server under it.
 */
export const INVITE_TTL_MS = 600_000;

/** Why a wait could not be made: the server refused it (an application close, 4000–4999; 1011 and
 *  1013, the server's or its proxy's own answer; or a server from before invites), or it was never
 *  reached (no open, 1006, any other close). */
export function lostCause(reason: string, code: number | null): LostBy {
  if (code !== null && code >= 4000 && code < 5000) return 'server';
  if (code === 1011 || code === 1013) return 'server';
  return reason === INVITE_UNSUPPORTED_REASON ? 'server' : 'network';
}

/** Production ALWAYS uses INVITE_TTL_MS; DEV-only `?inviteTtlMs=N` (or `window.__HUSHSEND_INVITE_TTL_MS__`)
 *  shrinks it, like the sibling knobs in SessionController. Tree-shaken in production. */
export function inviteTtlMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_INVITE_TTL_MS__?: unknown };
      if (typeof w.__HUSHSEND_INVITE_TTL_MS__ === 'number' && w.__HUSHSEND_INVITE_TTL_MS__ > 0) {
        return w.__HUSHSEND_INVITE_TTL_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('inviteTtlMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window (non-browser) — fall through to the default */
    }
  }
  return INVITE_TTL_MS;
}

/**
 * What a controller's dispatches reach. `direct`: the store as they are — the controller IS the session
 * on screen. `waiting`: a wait beside it — what it projects is redirected into the invite slice and the
 * rest dropped, so its reset, its failure and its dispose never touch `connection`. `muted`: being let
 * go — nothing but the log.
 */
type LensMode = 'direct' | 'waiting' | 'muted';

interface Child {
  ctrl: SessionController;
  lens: { mode: LensMode };
  /** its signaling id, kept while it waits (the DEV diagnostics show it once it is the session) */
  selfId?: string;
}

/**
 * The two waits of the home screen and the session they lead to (README § Invite — one link and one
 * set of words for one receiver). Holds several SessionControllers instead of doubling the fields of
 * one:
 *   - `pair` — the invite (createInviteSession): one link and five words for one receiver;
 *   - `room` — the 4-digit room (createRoomSession);
 *   - `main` — every entry: a code typed, a link opened or pasted, the words, a QR, Reconnect;
 * and `active`, the one `connection` follows. While only waiting, `active` is `main` and
 * `connection.status` stays `idle`.
 *
 * Each child dispatches through a lens (LensMode). An attempt through the invite promotes it in the
 * controller's own stack (hooks.onEngage): the coordinator replays the legal FSM chain into
 * `connection` (`createStarted` → `roomReady`, as `words` or `link` by the name used) and turns its lens
 * direct; the controller's own `pairingStarted` follows. The room is paused meanwhile — its roster is
 * cached, a `pair-request` is answered `busy` — and lives until the invite succeeds:
 *   - success (hooks.onEstablished, in the same call that closes the invite's own socket): the room is
 *     destroyed and closed, so no signaling socket is left open at `connected`;
 *   - a failed attempt (hooks.onAttemptFailed): with somebody in the room the invite is closed and the
 *     lobby takes over; with nobody, the invite waits again with the same codes;
 *   - a terminal failure (hooks.onFailed while direct): the room is closed.
 * Somebody entering the room while the invite only waits promotes the room the same way (the lobby as
 * today) and closes the invite. Every quiet close sends `destroy` before the socket closes.
 *
 * The UI talks to this object exactly as it talked to a SessionController: the session calls go to
 * `active`, the privacy mode and the page-hide close go to every controller.
 */
export class InviteCoordinator {
  private readonly identity = new SharedIdentity(defaultKeystore());
  private readonly main: SessionController;
  private active: SessionController;
  private pair: Child | null = null;
  private room: Child | null = null;
  /** An invite attempt is under way: the room answers `busy` and only caches its roster. */
  private roomPaused = false;
  private roomRoster: PeerInfo[] = [];
  private roomCode: string | null = null;
  private privacyMode: PrivacyMode = DEFAULT_PRIVACY_MODE;
  /** One per startInvite / newCodes; the network check runs once per generation. */
  private generation = 0;
  private natGeneration = 0;
  private nat: NatCheckResult | null = null;
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;
  /** When this generation's codes end (absolute ms): a wait made again inside it ends then too. */
  private ttlDeadline = 0;
  private ttlFired = false;
  /** A create refused with 4012 `token taken` is tried once more, with a new token and new secrets. */
  private retriedTokenTaken = false;
  private booted = false;
  /** "Forget pinned devices" is under way: no new codes until the keystore is wiped. */
  private resettingIdentity = false;

  constructor(
    private readonly dispatch: AppDispatch,
    private readonly getState: () => RootState,
  ) {
    this.main = new SessionController(dispatch, { pageEffects: false, identity: this.identity });
    this.active = this.main;
  }

  /** The page's one-time work (identity, STUN cross-check, storage sweeps) — once, however many
   *  controllers the page holds. */
  boot(): void {
    if (this.booted) return;
    this.booted = true;
    this.main.runPageEffects();
  }

  // ===========================================================================
  // The two waits
  // ===========================================================================

  /** Open both waits — a new generation of codes. A no-op while they are open or a session runs.
   *  New codes are a new start: whether the last session connected stops mattering
   *  (`invite.wasConnected`, which keeps the desktop home from making codes by itself). */
  startInvite(): void {
    if (this.pair || this.room || this.active !== this.main || this.resettingIdentity) return;
    if (this.getState().connection.status !== 'idle') return;
    this.dispatch(inviteActions.wasConnected(false));
    this.generation += 1;
    this.ttlFired = false;
    this.retriedTokenTaken = false;
    this.nat = null;
    this.roomPaused = false;
    this.roomRoster = [];
    this.roomCode = null;
    this.dispatch(inviteActions.reset());
    this.pair = this.spawn('pair');
    this.room = this.spawn('room');
    this.ttlDeadline = Date.now() + inviteTtlMs();
    this.armTtl();
    this.startNatCheck();
    void this.pair.ctrl.createInviteSession();
    void this.room.ctrl.createRoomSession();
  }

  /** Close both waits. A session in progress is left alone. With nothing left open — codes that
   *  expired or never reached the server too — the block is emptied, so the screen is the home. */
  cancelInvite(): void {
    if (this.pair?.lens.mode === 'waiting') this.closePair('none');
    if (this.room?.lens.mode === 'waiting') this.closeRoom('none');
    if (!this.pair && !this.room) {
      this.clearTtl();
      this.dispatch(inviteActions.reset());
    }
  }

  /** New codes: close both waits and open a new generation. */
  newCodes(): void {
    if (this.active !== this.main) return;
    this.cancelInvite();
    this.startInvite();
  }

  /** The server could not be reached for a wait (`lost`): open it again. Nothing open → a new
   *  generation. */
  retryServer(): void {
    if (this.active !== this.main) return;
    if (!this.pair && !this.room) {
      this.startInvite();
      return;
    }
    const { pair, room } = this.getState().invite;
    if (!this.pair && pair.state === 'lost') {
      this.retriedTokenTaken = false;
      this.pair = this.spawn('pair');
      void this.pair.ctrl.createInviteSession();
    }
    if (!this.room && room.state === 'lost') {
      this.room = this.spawn('room');
      void this.room.ctrl.createRoomSession();
    }
    // The generation's time is not lengthened by a retry: the wait that never went away was made at
    // its start, and the one made again ends with it.
    this.armTtl();
  }

  /**
   * Cancel the entry or the pairing under way and go back where it started: an attempt through the
   * invite ends as a failed attempt (the invite waits again, or the lobby takes over); a pick in the
   * room lobby goes back to the lobby; anything else ends and the page is idle.
   */
  cancelAttempt(): void {
    if (this.pair && this.active === this.pair.ctrl && this.pair.ctrl.inviteEngaged()) {
      this.pair.ctrl.abandonAttempt();
      return;
    }
    if (this.room && this.active === this.room.ctrl) {
      const status = this.getState().connection.status;
      if (status === 'pairing' || status === 'awaitingSas' || status === 'confirming') {
        this.room.ctrl.abandonPairing();
        return;
      }
    }
    this.dispose();
  }

  private spawn(slot: 'pair' | 'room'): Child {
    const lens = { mode: 'waiting' as LensMode };
    const child = { lens } as Child;
    const hooks: SessionHooks =
      slot === 'pair'
        ? {
            onEngage: (info) => this.onPairEngage(child, info),
            onEstablished: () => this.onEstablished(child),
            onAttemptFailed: () => this.onPairAttemptFailed(child),
            onFailed: (reason, code) => this.onPairFailed(child, reason, code),
            onStartOver: () => this.onPairStartOver(child),
          }
        : {
            // The room pairs only as the session on screen (the lobby). While it waits — paused or
            // not — a pick from its socket starts nothing: one pairing on the page at a time.
            onEngage: () => this.active === child.ctrl,
            onEstablished: () => this.onEstablished(child),
            onFailed: (reason, code) => this.onRoomFailed(child, reason, code),
          };
    child.ctrl = new SessionController(this.lens(child), {
      hooks,
      pageEffects: false,
      natCheck: false,
      identity: this.identity,
    });
    child.ctrl.setPrivacyMode(this.privacyMode);
    return child;
  }

  private lens(child: Child): AppDispatch {
    return ((action: UnknownAction) => {
      const mode = child.lens.mode;
      if (mode === 'direct') {
        this.dispatch(action);
        if (devActions.setPairingAttempts.match(action)) {
          this.dispatch(
            inviteActions.attemptsSet({ count: action.payload.attempts, max: action.payload.max }),
          );
        }
      } else if (mode === 'waiting') {
        this.redirect(child, action);
      } else if (devActions.appendLog.match(action)) {
        this.dispatch(action);
      }
      return action;
    }) as AppDispatch;
  }

  /** What a WAITING controller's dispatch becomes. Everything not named here is dropped. */
  private redirect(child: Child, action: UnknownAction): void {
    if (action.type.startsWith('invite/') || devActions.appendLog.match(action)) {
      this.dispatch(action);
    } else if (devActions.setPairingAttempts.match(action)) {
      this.dispatch(
        inviteActions.attemptsSet({ count: action.payload.attempts, max: action.payload.max }),
      );
    } else if (devActions.setSelfId.match(action)) {
      child.selfId = action.payload;
    } else if (child === this.room) {
      if (connectionActions.createStarted.match(action)) {
        this.dispatch(inviteActions.roomCreating());
      } else if (connectionActions.roomReady.match(action)) {
        this.roomCode = action.payload.room;
        this.dispatch(inviteActions.roomReady({ code: action.payload.room }));
      } else if (connectionActions.rosterSet.match(action)) {
        this.setRoster(action.payload);
      } else if (connectionActions.rosterAdd.match(action)) {
        const peer = action.payload;
        this.setRoster(
          this.roomRoster.some((p) => p.id === peer.id)
            ? this.roomRoster
            : [...this.roomRoster, peer],
        );
      } else if (connectionActions.rosterRemove.match(action)) {
        this.setRoster(this.roomRoster.filter((p) => p.id !== action.payload.peerId));
      }
    }
  }

  private setRoster(roster: PeerInfo[]): void {
    this.roomRoster = roster;
    this.dispatch(inviteActions.rosterSet(roster));
    // Somebody came into the room while the invite only waits: the lobby, as today.
    if (roster.length > 0 && !this.roomPaused && this.room?.lens.mode === 'waiting')
      this.promoteRoom();
  }

  /** The room becomes the session: the invite is closed, `connection` gets the lobby. */
  private promoteRoom(): void {
    const room = this.room;
    if (!room || this.active !== this.main) return;
    this.closePair('none');
    this.clearTtl();
    this.roomPaused = false;
    room.lens.mode = 'direct';
    this.active = room.ctrl;
    this.dispatch(inviteActions.ownSession(true));
    this.dispatch(connectionActions.createStarted({ method: 'room' }));
    this.dispatch(connectionActions.roomReady({ room: this.roomCode ?? '', credential: null }));
    this.dispatch(connectionActions.rosterSet(this.roomRoster));
    if (this.nat) this.dispatch(connectionActions.natChecked(this.nat));
    if (room.selfId) this.dispatch(devActions.setSelfId(room.selfId));
    this.dispatch(inviteActions.roomEnded('none'));
  }

  /** An attempt through the invite begins (in the invite controller's stack): it becomes the session. */
  private onPairEngage(
    child: Child,
    info: { via: string | null; room?: string; credential?: string[] | null },
  ): boolean {
    if (child !== this.pair || this.active !== this.main) return false;
    if (this.getState().connection.status !== 'idle') return false;
    child.lens.mode = 'direct';
    this.active = child.ctrl;
    this.roomPaused = true;
    this.dispatch(inviteActions.engaged(true));
    this.dispatch(inviteActions.ownSession(true));
    this.dispatch(
      connectionActions.createStarted({ method: info.via === 'word' ? 'words' : 'link' }),
    );
    this.dispatch(
      connectionActions.roomReady({ room: info.room ?? '', credential: info.credential ?? null }),
    );
    const { attempts } = this.getState().invite;
    this.dispatch(devActions.setPairingAttempts({ attempts: attempts.count, max: attempts.max }));
    if (this.nat) this.dispatch(connectionActions.natChecked(this.nat));
    if (child.selfId) this.dispatch(devActions.setSelfId(child.selfId));
    return true;
  }

  /** The attempt failed and the invite waits again: unpause the room; somebody in it → the lobby. */
  private onPairAttemptFailed(child: Child): void {
    if (child !== this.pair) return;
    child.lens.mode = 'waiting';
    this.active = this.main;
    this.roomPaused = false;
    this.dispatch(inviteActions.engaged(false));
    this.dispatch(inviteActions.ownSession(false));
    this.dispatch(connectionActions.reset());
    if (this.ttlFired) {
      this.closePair('expired');
      return;
    }
    if (this.room?.lens.mode === 'waiting' && this.roomRoster.length > 0) this.promoteRoom();
  }

  private onPairFailed(child: Child, reason: string, code: number | null): void {
    if (child !== this.pair) return;
    if (child.lens.mode === 'direct') {
      // The invite's session failed for good (a direct failure, the cap, a lost socket — or its retry):
      // nothing is left to wait for in the room.
      this.closeRoom('none');
      this.clearTtl();
      this.roomPaused = false;
      this.dispatch(inviteActions.pairEnded(reason === ATTEMPTS_REASON ? 'expired' : 'none'));
      return;
    }
    if (child.lens.mode !== 'waiting') return;
    if (code === 4012 && !this.retriedTokenTaken) {
      // Our token already names a room — a plain close of an earlier invite the server has not seen
      // yet, or bad luck. Once more, with everything new.
      this.retriedTokenTaken = true;
      this.letGo(child);
      this.pair = this.spawn('pair');
      void this.pair.ctrl.createInviteSession();
      return;
    }
    const expired = reason === WAIT_EXPIRED_REASON || reason === ATTEMPTS_REASON || code === 4010;
    this.closePair(expired ? 'expired' : 'lost');
    if (!expired)
      this.dispatch(inviteActions.lostBy({ part: 'pair', by: lostCause(reason, code) }));
  }

  private onRoomFailed(child: Child, reason: string, code: number | null): void {
    if (child !== this.room || child.lens.mode !== 'waiting') return; // a lobby on screen fails as ever
    const expired = reason === WAIT_EXPIRED_REASON || code === 4010;
    this.closeRoom(expired ? 'expired' : 'lost');
    if (!expired)
      this.dispatch(inviteActions.lostBy({ part: 'room', by: lostCause(reason, code) }));
  }

  /** A pairing authenticated: whatever else this page holds open goes, in the same call. */
  private onEstablished(child: Child): void {
    if (child === this.pair) {
      this.closeRoom('none');
      this.clearTtl();
      this.dispatch(inviteActions.pairEnded('none'));
    } else if (child === this.room) {
      this.closePair('none');
    }
  }

  /** "Start over" after an invite's failure: a new invite, both waits, in Reliable. */
  private onPairStartOver(child: Child): void {
    if (child !== this.pair) return;
    this.letGo(child);
    this.pair = null;
    this.active = this.main;
    this.closeRoom('none');
    this.setPrivacyMode('reliable');
    this.startInvite();
  }

  private closePair(state: Exclude<CodesState, 'creating' | 'ready'>): void {
    const pair = this.pair;
    if (!pair) return;
    this.pair = null;
    if (this.active === pair.ctrl) this.active = this.main;
    this.letGo(pair);
    this.dispatch(inviteActions.pairEnded(state));
    if (!this.room) this.clearTtl();
  }

  private closeRoom(state: Exclude<CodesState, 'creating' | 'ready'>): void {
    const room = this.room;
    this.roomPaused = false;
    this.roomRoster = [];
    this.roomCode = null;
    if (!room) return;
    this.room = null;
    if (this.active === room.ctrl) this.active = this.main;
    this.letGo(room);
    this.dispatch(inviteActions.roomEnded(state));
    if (!this.pair) this.clearTtl();
  }

  /** Quietly: muted, `destroy` before the socket closes, everything let go. */
  private letGo(child: Child): void {
    child.lens.mode = 'muted';
    child.ctrl.closeQuietly();
  }

  private armTtl(): void {
    this.clearTtl();
    this.ttlTimer = setTimeout(() => this.onTtl(), Math.max(0, this.ttlDeadline - Date.now()));
  }

  private clearTtl(): void {
    if (this.ttlTimer != null) clearTimeout(this.ttlTimer);
    this.ttlTimer = null;
  }

  /** The codes' time is up: what still waits is closed. An attempt under way runs on; should it fail,
   *  the invite does not wait again (onPairAttemptFailed). */
  private onTtl(): void {
    this.ttlTimer = null;
    this.ttlFired = true;
    if (this.pair?.lens.mode === 'waiting') this.closePair('expired');
    if (this.room?.lens.mode === 'waiting') this.closeRoom('expired');
  }

  /**
   * The network check, once per generation of codes and in Max privacy only — not once per wait (the
   * two waits share the page's network). The result lives in the invite slice, where no reset of a
   * waiting controller reaches it, and follows a wait into `connection` when it becomes the session.
   */
  private startNatCheck(): void {
    if (this.privacyMode !== 'max' || this.natGeneration === this.generation) return;
    if (!this.pair && !this.room) return;
    const urls = natCheckUrlsForSession();
    if (urls.length < 2) return;
    this.natGeneration = this.generation;
    const generation = this.generation;
    void checkNat(urls).then((result) => {
      if (generation !== this.generation) return;
      this.nat = result;
      this.dispatch(
        devActions.appendLog(`nat: ${result.verdict}${result.ipv6 ? ' (ipv6)' : ''} (codes)`),
      );
      this.dispatch(inviteActions.natChecked(result));
      if (
        this.active !== this.main &&
        (this.active === this.pair?.ctrl || this.active === this.room?.ctrl)
      ) {
        this.dispatch(connectionActions.natChecked(result));
      }
    });
  }

  /** Close both waits without a word to `connection` (an entry is about to use it). With nothing
   *  left open the block is emptied — expired or lost codes must not outlive the entry. */
  private closeWaits(): void {
    if (this.pair?.lens.mode === 'waiting') this.closePair('none');
    if (this.room?.lens.mode === 'waiting') this.closeRoom('none');
    if (!this.pair && !this.room) this.dispatch(inviteActions.reset());
  }

  /** The session on screen came from a wait: end it (its dispose resets `connection`) and close what
   *  is left of that generation. */
  private releaseActive(): void {
    const active = this.active;
    if (active === this.main) return;
    active.dispose();
    for (const child of [this.pair, this.room]) {
      if (child?.ctrl === active) {
        child.lens.mode = 'muted';
        if (child === this.pair) this.pair = null;
        else this.room = null;
      }
    }
    this.active = this.main;
    this.closeWaits();
    this.clearTtl();
    this.dispatch(inviteActions.reset());
  }

  /** Every entry (a code, a link, the words, a QR, Reconnect): the waits are closed first —
   *  `destroy` before each socket closes — then the entry runs on `main`. A new session starts, so
   *  what the last one reached no longer counts (`invite.wasConnected`): the server sees this entry
   *  anyway, and only a session of its own that connects sets the flag again. */
  private enter(): SessionController {
    this.releaseActive();
    this.closeWaits();
    this.dispatch(inviteActions.wasConnected(false));
    return this.main;
  }

  // ===========================================================================
  // The SessionController API, for the screens
  // ===========================================================================

  setPrivacyMode(mode: PrivacyMode): void {
    const was = this.privacyMode;
    this.privacyMode = mode;
    this.main.setPrivacyMode(mode);
    this.pair?.ctrl.setPrivacyMode(mode);
    this.room?.ctrl.setPrivacyMode(mode);
    // The mode is read when a connection starts, so the waits stay as they are; only the check that
    // Max privacy needs is started, if this generation has not had it.
    if (mode === 'max' && was !== 'max' && this.active === this.main) this.startNatCheck();
  }

  closeOnPageHide(): void {
    this.main.closeOnPageHide();
    this.pair?.ctrl.closeOnPageHide();
    this.room?.ctrl.closeOnPageHide();
  }

  dispose(): void {
    if (this.active !== this.main) this.releaseActive();
    else this.main.dispose();
  }

  joinWordsSession(words: string[]): Promise<void> {
    return this.enter().joinWordsSession(words);
  }
  joinLinkSession(rendezvous: string, secret: Uint8Array, method: 'link' | 'qr'): Promise<void> {
    return this.enter().joinLinkSession(rendezvous, secret, method);
  }
  joinRoomSession(code: string): Promise<void> {
    return this.enter().joinRoomSession(code);
  }
  reconnectTo(pairingIdHex: string): Promise<void> {
    return this.enter().reconnectTo(pairingIdHex);
  }
  /** "New words" on a failure screen: the session ends and a new invite opens — new link, new
   *  words, a new room. There is no other way to make codes. */
  regenerate(): void {
    this.dispose();
    this.startInvite();
  }

  retryWithRelay(): Promise<void> {
    return this.active.retryWithRelay();
  }
  startOverWithRelay(): Promise<void> {
    return this.active.startOverWithRelay();
  }
  pickPeer(peerId: string): void {
    this.active.pickPeer(peerId);
  }
  confirmSas(ok: boolean): void {
    this.active.confirmSas(ok);
  }
  sendFiles(files: File[]): void {
    this.active.sendFiles(files);
  }
  acceptIncoming(): Promise<void> {
    return this.active.acceptIncoming();
  }
  rejectIncoming(reason?: string): void {
    this.active.rejectIncoming(reason);
  }
  cancelTransfer(): void {
    this.active.cancelTransfer();
  }
  saveReceived(): void {
    this.active.saveReceived();
  }
  resetTransfer(): void {
    this.active.resetTransfer();
  }
  /**
   * "Forget pinned devices": the keystore is wiped asynchronously, and a guest that came through the
   * codes in that window could pin its key after the wipe. So the waits close first — quietly,
   * `destroy` before each socket closes — no codes are made while the wipe runs
   * (`invite.identityReset`), and they come back afterwards by the usual rule.
   */
  async resetIdentity(): Promise<void> {
    this.resettingIdentity = true;
    this.dispatch(inviteActions.identityReset(true));
    if (this.active === this.main) {
      this.closeWaits();
      this.clearTtl();
    }
    try {
      await this.main.resetIdentity();
    } finally {
      this.resettingIdentity = false;
      this.dispatch(inviteActions.identityReset(false));
    }
  }
}

export function createInviteCoordinator(
  dispatch: AppDispatch,
  getState: () => RootState,
): InviteCoordinator {
  return new InviteCoordinator(dispatch, getState);
}
