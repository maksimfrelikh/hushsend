import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { NatCheckResult } from '../core/natCheck';
import { connectionActions, type ConnectionStatus } from './connectionSlice';
import type { PeerInfo } from '../types/protocol';

/**
 * The two waits the home screen holds open at once (core/invite/InviteCoordinator.ts): the INVITE — one
 * link and one set of five words for one receiver, a single 1:1 room under two names — and the
 * 4-digit ROOM. A projection of what is waiting, kept apart from `connection` on purpose: while only
 * waiting, `connection.status` stays `idle`, and nothing a waiting controller does (its reset, its
 * dispose) may touch the session the user is looking at. README § Invite — one link and one set of
 * words for one receiver.
 *
 * Secrets: the link (its fragment carries the link secret) and the four secret words are here, for the
 * Invite screen (ui/screens/InviteScreen.tsx) — the creator's own screen, never the server. Nothing
 * wider.
 */
export type CodesState = 'none' | 'creating' | 'ready' | 'expired' | 'lost';

export interface InviteState {
  /** the invite: `link` = `<origin>/#<token>.<secret>`, `words` = [public word, 4 secret words] */
  pair: { state: CodesState; link: string | null; words: string[] | null };
  /** the 4-digit room; `roster` = who sits in it (cached while an invite attempt keeps it paused) */
  room: { state: CodesState; code: string | null; roster: PeerInfo[] };
  /** failed attempts against the invite, through either of its names, and the cap */
  attempts: { count: number; max: number };
  /** the network check, once per generation of codes (Max privacy only); `null` until it answers */
  nat: NatCheckResult | null;
  /** an attempt through the invite is under way: it drives `connection`, the room is paused */
  engaged: boolean;
  /** the session on screen came from this page's own codes (the invite or the room) — set when a
   *  wait becomes the session, kept through its failure, gone with it. A failure screen offers new
   *  codes only to that side, never to somebody who joined another person's codes. */
  ownSession: boolean;
  /** The last session on this page reached `connected` (README § Invite → the desktop home). Set by
   *  `connectionEstablished`, whoever's it was; cleared when new codes are made or a new session
   *  starts (the coordinator), and by a reload. `reset` keeps it: it must outlive the failure screen
   *  and "Back home", so a desktop home that comes back after a session does not make codes by itself
   *  — the server would learn from them when the session ended. */
  wasConnected: boolean;
}

const initialState: InviteState = {
  pair: { state: 'none', link: null, words: null },
  room: { state: 'none', code: null, roster: [] },
  attempts: { count: 0, max: 0 },
  nat: null,
  engaged: false,
  ownSession: false,
  wasConnected: false,
};

const slice = createSlice({
  name: 'invite',
  initialState,
  reducers: {
    pairCreating(state) {
      state.pair = { state: 'creating', link: null, words: null };
    },
    pairReady(state, action: PayloadAction<{ link: string; words: string[] }>) {
      state.pair = { state: 'ready', link: action.payload.link, words: action.payload.words };
    },
    /** The invite is gone: `expired` (its time or its attempts ran out), `lost` (the server could not
     *  be reached, or refused it), `none` (closed). Its codes go with it. */
    pairEnded(state, action: PayloadAction<Exclude<CodesState, 'creating' | 'ready'>>) {
      state.pair = { state: action.payload, link: null, words: null };
      state.engaged = false;
    },
    roomCreating(state) {
      state.room = { state: 'creating', code: null, roster: [] };
    },
    roomReady(state, action: PayloadAction<{ code: string }>) {
      state.room.state = 'ready';
      state.room.code = action.payload.code;
    },
    roomEnded(state, action: PayloadAction<Exclude<CodesState, 'creating' | 'ready'>>) {
      state.room = { state: action.payload, code: null, roster: [] };
    },
    rosterSet(state, action: PayloadAction<PeerInfo[]>) {
      state.room.roster = action.payload;
    },
    attemptsSet(state, action: PayloadAction<{ count: number; max: number }>) {
      state.attempts = action.payload;
    },
    natChecked(state, action: PayloadAction<NatCheckResult | null>) {
      state.nat = action.payload;
    },
    engaged(state, action: PayloadAction<boolean>) {
      state.engaged = action.payload;
    },
    ownSession(state, action: PayloadAction<boolean>) {
      state.ownSession = action.payload;
    },
    wasConnected(state, action: PayloadAction<boolean>) {
      state.wasConnected = action.payload;
    },
    reset: (state) => ({ ...initialState, wasConnected: state.wasConnected }),
  },
  extraReducers: (builder) => {
    builder.addCase(connectionActions.connectionEstablished, (state) => {
      state.wasConnected = true;
    });
  },
});

/**
 * The code block as ONE state, for a screen that shows the two waits as one block: being made while
 * either is; `ready` while either has codes to show; otherwise what ended it — `expired` wins over
 * `lost`, and `none` only when neither was ever made or both were closed.
 */
export function codesBlockState(invite: InviteState): CodesState {
  const parts = [invite.pair.state, invite.room.state];
  if (parts.includes('creating')) return 'creating';
  if (parts.includes('ready')) return 'ready';
  if (parts.includes('expired')) return 'expired';
  if (parts.includes('lost')) return 'lost';
  return 'none';
}

/**
 * The desktop home makes its codes by itself (README § Invite → the desktop home) when the page is
 * idle with no code block at all — after load, a failure, a cancel or Back — but not after a session
 * that reached `connected`: then the home offers "New codes" and waits for the tap.
 */
export function codesDue(invite: InviteState, status: ConnectionStatus): boolean {
  return status === 'idle' && codesBlockState(invite) === 'none' && !invite.wasConnected;
}

export const inviteActions = slice.actions;
export default slice.reducer;
