import { z } from 'zod';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { AppDispatch } from '../store';
import { connectionActions } from '../store/connectionSlice';
import { devActions } from '../store/devSlice';
import { inviteActions } from '../store/inviteSlice';
import { transferActions } from '../store/transferSlice';
import { SignalingClient } from './signaling/SignalingClient';
import { PeerConnection } from './webrtc/PeerConnection';
import { webrtcAvailable, WEBRTC_UNAVAILABLE_REASON } from './webrtc/available';
import { generateWords, splitWords, WORDLIST } from './words/words';
import { init as cpaceInit, finish as cpaceFinish, type CPaceState } from './crypto/cpace';
import {
  makeConfirmation,
  verifyConfirmation,
  CPACE_CONFIRM_DOMAIN,
  LINK_CONFIRM_DOMAIN,
  type ConfirmationRole,
  type ConfirmationDomain,
} from './crypto/keyConfirmation';
import { generateLinkSecret, generateRendezvousToken, buildLinkUrl } from './link/link';
import { sasRoleFrom } from './sasRole';
import { pathVerdict } from './pathAttest';
import { probeStunViews } from './stunCheck';
import { checkNat } from './natCheck';
import { pairingRoleFor } from './pairingRole';
import { relayRetryToken } from './relayRetry';
import { peerLeftAbortsPairing } from './livenessGate';
import {
  buildIceServers,
  configuredStunUrls,
  natCheckUrls,
  parseStunUrls,
  DEFAULT_PRIVACY_MODE,
  NO_TURN,
  type PrivacyMode,
  type TurnCredentials,
} from './iceServers';
import type { InviteVia, PeerInfo } from '../types/protocol';
import {
  generateNonce,
  sasCommit,
  verifySasCommit,
  computeSasWords,
  sasReaderIsFpMin,
  NONCE_BYTES,
} from './crypto/sas';
import {
  getOrCreateIdentity,
  generateStoredIdentity,
  restoreIdentity,
  type IdentityKey,
} from './crypto/identity';
import {
  signEnrollment,
  verifyEnrollment,
  enrollFrameSchema,
  PAIRING_ID_BYTES,
  type EnrollFrame,
} from './crypto/enrollment';
import {
  generateChallenge,
  reconnectBucket,
  reconnectRendezvous,
  msUntilNextBucket,
  reconnectRoleFor,
  oppositeRole,
  reconnectHelloMac,
  verifyReconnectHello,
  signReconnect,
  verifyReconnect,
  presentedKeyMatchesPin,
  reconnectFrameSchema,
  type ReconnectFrame,
} from './crypto/reconnect';
import { equalBytes } from '@noble/curves/utils.js';
import { defaultKeystore, type Keystore } from './keystore';
import {
  sendFiles as startSend,
  openReceive,
  parseControl,
  planReceive,
  triggerDownload,
  type Handoff,
  type ReceivePath,
  type TransferWire,
  type ControlMessage,
  type SendEvent,
  type ReceiveEvent,
  type ActiveSend,
  type ActiveReceive,
} from './transfer/fileTransfer';
import { sweepIncoming } from './transfer/opfs';
import { sweepDownloadWorker } from './transfer/streamDownload';

const DEFAULT_SIGNALING_URL = 'ws://localhost:8080';

/**
 * Resolve the signaling URL. A DEV-only `?signalingUrl=` query override lets an e2e tab target
 * an isolated signaling server (e.g. one with a short word-room TTL) without touching the
 * build-time default. The signaling server is untrusted by design (all confidentiality/auth is
 * client-side), so this widens no trust boundary; it is gated to DEV solely to keep it out of
 * production builds.
 */
function resolveSignalingUrl(): string {
  if (import.meta.env.DEV) {
    try {
      const override = new URLSearchParams(window.location.search).get('signalingUrl');
      if (override) return override;
    } catch {
      /* no window — fall through */
    }
  }
  return import.meta.env.VITE_SIGNALING_URL || DEFAULT_SIGNALING_URL;
}

/** Session-id length for CPace (bytes). Public; the initiator picks it fresh per session. */
const CPACE_SID_BYTES = 16;

/**
 * Online-guessing cap for the words method: A invalidates its rendezvous after this many FAILED
 * pairing attempts, bounding an attacker to ≤N guesses of the 4 secret words (vs 2^41). Default
 * 10 (the threat-model ceiling). Overridable in dev/tests via `?maxAttempts=N` or
 * `window.__HUSHSEND_MAX_ATTEMPTS__` so the cap can be exercised without 10 real handshakes.
 */
const DEFAULT_MAX_PAIRING_ATTEMPTS = 10;
function maxPairingAttempts(): number {
  // DEV-ONLY, like every sibling knob. Without this gate the override shipped in the production
  // bundle, so `?maxAttempts=999999` in a link the victim opens silently lifted the ≤10-guess bound
  // on the ~41-bit spoken secret — the one control standing between it and unlimited online
  // guessing once an untrusted server declines to expire the room. (2026-09-12 audit.)
  if (!import.meta.env.DEV) return DEFAULT_MAX_PAIRING_ATTEMPTS;
  try {
    const w = window as unknown as { __HUSHSEND_MAX_ATTEMPTS__?: unknown };
    if (typeof w.__HUSHSEND_MAX_ATTEMPTS__ === 'number' && w.__HUSHSEND_MAX_ATTEMPTS__ > 0) {
      return w.__HUSHSEND_MAX_ATTEMPTS__;
    }
    const q = new URLSearchParams(window.location.search).get('maxAttempts');
    const n = q ? Number(q) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* no window (non-browser) — use the default */
  }
  return DEFAULT_MAX_PAIRING_ATTEMPTS;
}

// The relay is UNTRUSTED, so the "words"-method payloads are validated before use, exactly
// like the SDP/ICE signal payloads. Even-length lowercase/uppercase hex.
const HEX = /^(?:[0-9a-fA-F]{2})*$/;

/**
 * Path attestation (`core/pathAttest.ts`): the addresses the peer says it can be reached at, sent
 * over the AUTHENTICATED DataChannel so the untrusted server can neither read nor forge it. Bounded
 * hard — this is peer-supplied data even after authentication.
 */
const PATH_ATTEST_MAX_ADDRS = 16;
const PATH_ATTEST_MAX_LEN = 64; // longest plausible IPv6 textual form, with room to spare
const pathAttestSchema = z.object({
  kind: z.literal('path-attest'),
  addrs: z.array(z.string().max(PATH_ATTEST_MAX_LEN)).max(PATH_ATTEST_MAX_ADDRS),
});
/** How long the peer has to attest before we treat the silence as an on-path attacker dropping the
 *  frame. Generous: both sides send immediately on `established`, so this is slack, not a race. */
const PATH_ATTEST_TIMEOUT_MS = 15_000;
/** CPace message over signaling: `{ kind:'cpace', sid?, msg }`. `sid` is present only on the
 *  initiator's FIRST message (it chooses the public session id); the responder echoes none. */
const cpaceFrameSchema = z.object({
  kind: z.literal('cpace'),
  sid: z.string().regex(HEX).optional(),
  msg: z.string().regex(HEX),
});
/** Key-confirmation tag over the DataChannel: `{ kind:'confirm', tag }`. The `role` is NOT
 *  trusted from the wire — the verifier derives the expected peer role itself (reflection
 *  defense lives in keyConfirmation); it's carried only for human-readable debugging. */
const confirmMsgSchema = z.object({
  kind: z.literal('confirm'),
  role: z.enum(['initiator', 'responder']).optional(),
  tag: z.string().regex(HEX),
});
/**
 * SAS commit/reveal over signaling (room method). The relay is UNTRUSTED, so these are validated
 * before use exactly like cpace/SDP — and not merely as "some hex string": the EXACT decoded
 * length is pinned, so a short / truncated / oversized commit or nonce (a MITM trying to grind a
 * smaller space, or to slip a malformed value through) is REJECTED here, before it reaches the
 * crypto. `sas-commit` (B→A) carries SHA-256(domain||nonceB) = 32 bytes; `sas-nonce` carries a
 * revealed NONCE_BYTES (16-byte) nonce. Encoded hex ⇒ exactly 2× those byte counts of [0-9a-f].
 */
const SAS_COMMIT_HEX_LEN = 32 * 2; // SHA-256 digest, hex-encoded
const SAS_NONCE_HEX_LEN = NONCE_BYTES * 2; // 16-byte nonce, hex-encoded
export const sasSignalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sas-commit'), c: z.string().regex(HEX).length(SAS_COMMIT_HEX_LEN) }),
  z.object({ kind: z.literal('sas-nonce'), nonce: z.string().regex(HEX).length(SAS_NONCE_HEX_LEN) }),
]);
type SasSignal = z.infer<typeof sasSignalSchema>;
/** Mutual SAS confirmation over the DataChannel (room method). NOT a crypto boundary — the SAS
 *  already authenticated the channel — but it gates `connected`: both humans must confirm match. */
const sasConfirmSchema = z.object({ kind: z.literal('sas-confirm'), ok: z.boolean() });

/**
 * Mesh-lobby pairing control frames over the (untrusted) SIGNALING relay — room method only. These
 * coordinate WHICH two peers raise a 1:1 channel; they carry NO secret and authenticate nothing (the
 * SAS does). Unlike the SDP/cpace/sas frames, these may arrive from a peer we are NOT yet paired with
 * (that is the whole point of picking), so they are handled BEFORE the 1:1 `from !== peerId` gate.
 *   - `pair-request`: "I picked you" — readies/triggers the counterpart (the responder's request
 *     prompts the initiator to offer; the initiator's request readies the responder before its offer).
 *   - `busy`: "I'm already pairing with someone else" — a clear rejection so the picker never hangs.
 */
const lobbySignalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pair-request') }),
  z.object({ kind: z.literal('busy') }),
]);
type LobbySignal = z.infer<typeof lobbySignalSchema>;

/**
 * "Retry with relay" (README § Max-privacy strict model): the one frame a side sends its peer over the
 * OLD signaling socket when its user taps the button. It carries nothing and authenticates nothing —
 * the relay is untrusted, so all it may do on arrival is let the failure screen say "your peer is
 * waiting". The retry itself starts only from this side's own tap (retryWithRelay).
 */
const relayRetrySignalSchema = z.object({ kind: z.literal('relay-retry') });

/**
 * How long the side that tapped "Retry with relay" first waits ALONE at the retry rendezvous. The
 * server closes a token room 3 minutes after its FIRST arrival and never re-arms that, so a peer that
 * arrives at the very end of this wait has a minute of signaling left — for the offer, the answer, the
 * candidates and (room) the two SAS nonces. That is all the socket is needed for: once the channel is
 * open the rest of the authentication rides it, and a closed socket is ignored (onSignalingClose).
 */
const DEFAULT_RELAY_RETRY_WAIT_MS = 120_000;

/** Resolve the retry wait. Production ALWAYS uses the default; DEV-only `?relayRetryWaitMs=N` (or
 *  `window.__HUSHSEND_RELAY_RETRY_WAIT_MS__`) shrinks it so the no-show e2e runs in seconds. */
function relayRetryWaitMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_RELAY_RETRY_WAIT_MS__?: unknown };
      if (typeof w.__HUSHSEND_RELAY_RETRY_WAIT_MS__ === 'number' && w.__HUSHSEND_RELAY_RETRY_WAIT_MS__ > 0) {
        return w.__HUSHSEND_RELAY_RETRY_WAIT_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('relayRetryWaitMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window (non-browser) — fall through to the default */
    }
  }
  return DEFAULT_RELAY_RETRY_WAIT_MS;
}

/**
 * How long the SAS window may stay open before we give up. Two phases share this budget, both
 * ending on the SAME failSas → `failed` + close path as every other SAS failure:
 *   - the pre-SAS PAIRING window (peer-joined → SAS shown): a peer that joins but never completes
 *     the commit-reveal (e.g. commits, then withholds its nonce reveal) must not leave us hanging
 *     in `pairing` forever. The server's 4-digit idle-TTL only bounds the rendezvous, not a peer
 *     that joined then stalls the in-channel commit-reveal — so this client-side deadline is the
 *     real backstop. Read through preSasTimeoutMs().
 *   - the human COMPARISON window (awaitingSas → confirming): a stalled comparison (peer walked
 *     away, one side never confirms) must not hang either. Generous (humans read 3 words aloud).
 *     Read through sasConfirmTimeoutMs().
 *
 * Both phases reuse the SAME single timer (armSasTimeout clears any prior handle), and both read
 * their duration through a DEV-only override so e2e can drive each timeout branch in ~hundreds of
 * ms instead of a real 120 s wait — but through SEPARATE knobs (preSasTimeoutMs vs
 * sasConfirmTimeoutMs) so shrinking one never pre-empts the other's state under test (the
 * comparison-timeout test relies on the pre-SAS window keeping its default while it shrinks the
 * comparison one). Production always uses the fixed default for both (the overrides are
 * dead-code-eliminated from prod builds).
 */
const DEFAULT_SAS_CONFIRM_TIMEOUT_MS = 120_000;

/**
 * Resolve the SAS comparison timeout. A DEV-only `?sasTimeoutMs=N` query override (or a
 * `window.__HUSHSEND_SAS_TIMEOUT_MS__` global) lets an e2e tab drive the comparison-timeout branch
 * with a tiny value instead of a real 120 s wait. Mirrors resolveSignalingUrl's DEV gate: the SAS
 * already authenticated the channel (this window is only a coordination gate, not a crypto
 * boundary), but keeping the override DEV-only means production always uses the 120 s default and
 * the override is dead-code-eliminated from prod builds.
 */
function sasConfirmTimeoutMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_SAS_TIMEOUT_MS__?: unknown };
      if (typeof w.__HUSHSEND_SAS_TIMEOUT_MS__ === 'number' && w.__HUSHSEND_SAS_TIMEOUT_MS__ > 0) {
        return w.__HUSHSEND_SAS_TIMEOUT_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('sasTimeoutMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window (non-browser) — fall through to the default */
    }
  }
  return DEFAULT_SAS_CONFIRM_TIMEOUT_MS;
}

/**
 * Resolve the pre-SAS PAIRING deadline (peer-joined → SAS shown). Production ALWAYS uses the fixed
 * DEFAULT_SAS_CONFIRM_TIMEOUT_MS — a peer that joins then withholds its commit-reveal must not hang
 * us in `pairing` forever, and that backstop is non-overridable in prod. A DEV-only
 * `?preSasTimeoutMs=N` query override (or a `window.__HUSHSEND_PRE_SAS_TIMEOUT_MS__` global) lets an
 * e2e tab drive the FIRING direction of this deadline — a stalled peer (one that withholds its
 * sas-nonce, see stallSasNonceEnabled) → the OTHER side fails here at the deadline rather than hangs
 * — with a tiny value instead of a real 120 s wait. Kept DELIBERATELY SEPARATE from
 * sasConfirmTimeoutMs() (the comparison window): the comparison-timeout test shrinks only THAT knob,
 * so the pre-SAS backstop must not be shrunk by the same one (it could pre-empt awaitingSas before
 * the comparison window even arms). DEV-gated like the other knobs → dead-code-eliminated in prod.
 */
function preSasTimeoutMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_PRE_SAS_TIMEOUT_MS__?: unknown };
      if (typeof w.__HUSHSEND_PRE_SAS_TIMEOUT_MS__ === 'number' && w.__HUSHSEND_PRE_SAS_TIMEOUT_MS__ > 0) {
        return w.__HUSHSEND_PRE_SAS_TIMEOUT_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('preSasTimeoutMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window (non-browser) — fall through to the default */
    }
  }
  return DEFAULT_SAS_CONFIRM_TIMEOUT_MS;
}

/**
 * Reconnect re-auth liveness deadline (prod-fixed, matches the pre-SAS default). Bounds the
 * hello → proof → ok exchange once a peer is engaged at the rendezvous: a peer that reached the
 * token room but never completes the handshake (a stranger the server routed in and that cannot
 * produce a hello, a stalled device, a withheld proof) must end in `failed`, never hang in `pairing`
 * ("agreeing on keys"). See reconnectTimeoutMs() / armReconnectTimeout().
 */
const DEFAULT_RECONNECT_TIMEOUT_MS = 120_000;

/**
 * Resolve the reconnect re-auth liveness deadline. Production ALWAYS uses the fixed 120 s default
 * (same as the pre-SAS deadline — reconnect is automatic, so the exact value is not critical, only
 * that a stalled re-auth eventually FAILS CLOSED rather than hangs). This is a LIVENESS bound, not a
 * security one: it changes nothing in the two-check verify or the crypto. A DEV-only
 * `?reconnectTimeoutMs=N` query override (or a `window.__HUSHSEND_RECONNECT_TIMEOUT_MS__` global) lets
 * an e2e tab drive the FIRING direction in seconds instead of a real 120 s wait. Kept DELIBERATELY
 * SEPARATE from the SAS knobs (preSasTimeoutMs / sasConfirmTimeoutMs) so shrinking it can't pre-empt
 * the SAS pre-timer / comparison state in a test that exercises one path without the other. DEV-gated
 * like the other knobs → dead-code-eliminated in prod.
 */
function reconnectTimeoutMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_RECONNECT_TIMEOUT_MS__?: unknown };
      if (typeof w.__HUSHSEND_RECONNECT_TIMEOUT_MS__ === 'number' && w.__HUSHSEND_RECONNECT_TIMEOUT_MS__ > 0) {
        return w.__HUSHSEND_RECONNECT_TIMEOUT_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('reconnectTimeoutMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window (non-browser) — fall through to the default */
    }
  }
  return DEFAULT_RECONNECT_TIMEOUT_MS;
}

/**
 * How long a side waits ALONE at the derived rendezvous for the other device to tap Reconnect too,
 * before giving up with a clear message. Long enough to walk to the other device; bounded so a tap
 * on one device never leaves a socket parked on the server for hours. Re-derived token rooms are
 * taken every RECONNECT_REFRESH_MS meanwhile (and at every bucket boundary) so the server's own 3-min
 * token TTL never expires under a peer that arrives late in the window.
 */
const DEFAULT_RECONNECT_WAIT_MS = 10 * 60_000;
const RECONNECT_REFRESH_MS = 2 * 60_000;
/** Unexpected server-side closes while waiting alone are answered with a re-join; this many in one
 *  wait is a server that keeps bouncing us (rate-limit, "room full" from a squatter), not bad luck. */
const RECONNECT_MAX_REJOINS = 8;
/** A rendezvous socket that could not even OPEN while waiting alone — the network went away under the
 *  wait (a phone walking from Wi-Fi to cellular, roaming between access points; the previous socket
 *  died with a 1006 a moment earlier — README § E7, 2026-10-02) — is retried after this pause, within
 *  RECONNECT_MAX_REJOINS and the overall wait, instead of ending the wait at once. */
const RECONNECT_RETRY_MS = 3_000;
/** Stable reason markers the FailedScreen keys its copy off. */
const RECONNECT_NO_SHOW_REASON = 'the other device did not show up — open hushsend there and tap Reconnect on this device';
const RECONNECT_STRANGER_REASON =
  'reconnect refused — the other side does not know this pairing (possible man-in-the-middle)';

/**
 * Resolve the reconnect wait cap. Production ALWAYS uses DEFAULT_RECONNECT_WAIT_MS; in DEV/TEST the
 * `?reconnectWaitMs=N` query override (or `window.__HUSHSEND_RECONNECT_WAIT_MS__`) shrinks it so the
 * "other device never showed up" e2e runs in seconds. `import.meta.env.DEV`-gated → tree-shaken.
 */
function reconnectWaitMs(): number {
  if (import.meta.env.DEV) {
    try {
      const w = window as unknown as { __HUSHSEND_RECONNECT_WAIT_MS__?: unknown };
      if (typeof w.__HUSHSEND_RECONNECT_WAIT_MS__ === 'number' && w.__HUSHSEND_RECONNECT_WAIT_MS__ > 0) {
        return w.__HUSHSEND_RECONNECT_WAIT_MS__;
      }
      const q = new URLSearchParams(window.location.search).get('reconnectWaitMs');
      const n = q ? Number(q) : NaN;
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* no window — fall through to the default */
    }
  }
  return DEFAULT_RECONNECT_WAIT_MS;
}

/**
 * DEV/TEST knob (reconnect liveness-deadline test): make THIS side reach the reconnect handshake but
 * NEVER send its `reconnect-proof` — i.e. simulate a peer that does not complete the re-auth. (The
 * real-world trigger is a MISMATCHED entry, where the peer joined via the plain-SAS lobby and never
 * runs the reconnect protocol at all; withholding the proof reproduces the same "no reconnect response"
 * stall deterministically.) Drives the FIRING direction of the reconnect deadline e2e: the peer (the
 * reconnect initiator) never receives this side's proof, stays in `pairing`, and must fail at the
 * (shrunk) reconnect deadline rather than hang. Mirrors stallSasNonceEnabled (`?stallReconnect=1` /
 * `window.__HUSHSEND_STALL_RECONNECT__`): gated behind `import.meta.env.DEV` so it is dead-code-
 * eliminated from production builds.
 */
function stallReconnectProofEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_STALL_RECONNECT__?: unknown };
    if (w.__HUSHSEND_STALL_RECONNECT__ === true) return true;
    return new URLSearchParams(window.location.search).get('stallReconnect') === '1';
  } catch {
    return false; // no window (non-browser) — never stall
  }
}

/**
 * DEV/TEST knob (pre-SAS deadline test): force THIS side to reach the SAS commit-reveal but NEVER
 * reveal its own sas-nonce — i.e. simulate a peer that joins, commits, computes + shows the SAS
 * (reaches awaitingSas), then withholds its nonce reveal. Drives the FIRING direction of the pre-SAS
 * pairing deadline e2e: the OTHER side never gets this side's nonce, stays in `pairing`, and must
 * fail at the (shrunk) pre-SAS deadline rather than hang. Mirrors the other DEV-only knobs
 * (`?stallSasNonce=1` / `window.__HUSHSEND_STALL_SAS_NONCE__`): gated behind `import.meta.env.DEV` so
 * it is dead-code-eliminated from production builds.
 */
function stallSasNonceEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_STALL_SAS_NONCE__?: unknown };
    if (w.__HUSHSEND_STALL_SAS_NONCE__ === true) return true;
    return new URLSearchParams(window.location.search).get('stallSasNonce') === '1';
  } catch {
    return false; // no window (non-browser) — never stall
  }
}

/**
 * DEV/TEST knob (step 4b-ii): force the reconnect path to PRESENT a freshly-generated identity key
 * under the real, stored pairingId — i.e. simulate "the peer under this pairingId is now using a
 * different key". Drives the key-changed hard-stop e2e without a second real device. Mirrors the
 * other DEV-only knobs (`?forgeReconnectKey=1` / `window.__HUSHSEND_FORGE_RECONNECT_KEY__`): gated
 * behind `import.meta.env.DEV` so it is dead-code-eliminated from production builds.
 */
function forgeReconnectKeyEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_FORGE_RECONNECT_KEY__?: unknown };
    if (w.__HUSHSEND_FORGE_RECONNECT_KEY__ === true) return true;
    return new URLSearchParams(window.location.search).get('forgeReconnectKey') === '1';
  } catch {
    return false; // no window (non-browser) — never forge
  }
}

/**
 * DEV/TEST knob (step 6d): force the WebRTC PeerConnection to treat ICE as FAILED (and suppress its own
 * candidates so no real path forms), so the Max-privacy-direct-failure path (→ terminal `failed` + a
 * switch-to-Reliable hint) can be driven in e2e without a real network failure. Mirrors
 * `forgeReconnectKeyEnabled` (`?forceIceFail=1` / `window.__HUSHSEND_FORCE_ICE_FAIL__`): gated behind
 * `import.meta.env.DEV` so it is dead-code-eliminated from production builds.
 */
/**
 * DEV-only: pretend the selected ICE path terminates on a relay, so the Max-privacy channel-open
 * gate refuses it. Reproducing that for real needs a peer that relays AND a direct path that fails —
 * a cross-network setup no loopback test can build — yet the branch it drives is the one that keeps
 * a Max-privacy promise. Tree-shaken in production, like every knob here.
 */
function forceRelayPathEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_FORCE_RELAY_PATH__?: unknown };
    if (w.__HUSHSEND_FORCE_RELAY_PATH__ === true) return true;
    return new URLSearchParams(window.location.search).get('forceRelayPath') === '1';
  } catch {
    return false; // no window (non-browser) — never force
  }
}

/**
 * DEV-only: force the path-attestation verdict to `mismatch`, so the user-facing mismatch state can
 * be driven in e2e. Reproducing it for real needs an actual interposer (or a Safari on a LAN, which
 * a headless Linux box is not), and the branch matters precisely because it is the one positive
 * detection the system produces — F2 was that it rendered identically to the benign `unknown`.
 * Stubs the VERDICT ONLY: the attestation still runs, the projection, the badge, the hint and the
 * (absent) teardown are all production code. Tree-shaken in production, like every knob here.
 */
function forcePathMismatchEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_FORCE_PATH_MISMATCH__?: unknown };
    if (w.__HUSHSEND_FORCE_PATH_MISMATCH__ === true) return true;
    return new URLSearchParams(window.location.search).get('forcePathMismatch') === '1';
  } catch {
    return false; // no window (non-browser) — never force
  }
}

/**
 * DEV-only: hold the open DataChannel back from this controller for N ms (`?gateDelayMs=N` /
 * `window.__HUSHSEND_GATE_DELAY_MS__`), widening the window in which the channel already delivers
 * messages but `onChannelOpen` has not run.
 *
 * That window is NOT an artifact: `PeerConnection.setupChannel` wires `onmessage` synchronously while
 * `onopen` runs the Max-privacy relay gate, which awaits `getStats()`. A peer's `reconnect-hello`
 * landing inside it used to be dropped permanently — the sender never resends — leaving both sides in
 * `pairing` until the 120 s deadline with nothing logged. In the wild that is a rare,
 * engine-dependent flake (measured ~1 night in 5 on the CI engine matrix); this knob makes it
 * deterministic, which is the only way to have a regression test for it. Tree-shaken in production,
 * like every knob here.
 */
function gateDelayMs(): number {
  if (!import.meta.env.DEV) return 0;
  try {
    const w = window as unknown as { __HUSHSEND_GATE_DELAY_MS__?: unknown };
    if (typeof w.__HUSHSEND_GATE_DELAY_MS__ === 'number' && w.__HUSHSEND_GATE_DELAY_MS__ > 0) {
      return w.__HUSHSEND_GATE_DELAY_MS__;
    }
    const q = new URLSearchParams(window.location.search).get('gateDelayMs');
    const n = q ? Number(q) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0; // no window (non-browser) — never delay
  }
}

/**
 * The two STUN destinations of the network check. Production reads the build-time pair
 * (`natCheckUrls`). DEV-only: `?natCheck=<url>,<url>` names them in the page URL, so the e2e can run
 * the real check against two local servers that answer one socket with two different ports — a
 * symmetric NAT cannot be had on demand (tests/e2e/nat-check.spec.ts).
 */
export function natCheckUrlsForSession(): string[] {
  if (import.meta.env.DEV) {
    try {
      const q = new URLSearchParams(window.location.search).get('natCheck');
      if (q) return parseStunUrls(q);
    } catch {
      /* no window (non-browser) — the build-time pair */
    }
  }
  return natCheckUrls();
}

function forceIceFailEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const w = window as unknown as { __HUSHSEND_FORCE_ICE_FAIL__?: unknown };
    if (w.__HUSHSEND_FORCE_ICE_FAIL__ === true) return true;
    return new URLSearchParams(window.location.search).get('forceIceFail') === '1';
  } catch {
    return false; // no window (non-browser) — never force
  }
}

/**
 * Per-session reconnect state for the TOFU re-auth path (step 4b-ii, codeless since 2026-09-25).
 * Its presence (`this.reconnect != null`) marks a session that is reconnecting. It stands ALONE —
 * there is no SAS state primed underneath it any more: a device that lacks the pin cannot even
 * derive the rendezvous, so there is nothing to fall back to and no human step to hold back. Lives
 * ONLY in the core.
 */
interface ReconnectState {
  /** The pairingId we reconnect under — the pin the human tapped. Key-INDEPENDENT (so a swapped key
   *  is detectable) and the SECRET both the rendezvous token and the hello MAC are keyed by. */
  pairingId: Uint8Array;
  /** initiator | responder — derived at channel-open from the DTLS fingerprints
   *  (`reconnectRoleFor`), NOT from create/join (there is no creator) and NOT from the readable ids
   *  (the server assigns those). Fixes the challenge order in the transcript and who proves first:
   *  the initiator is the verifier-first side. null until the fingerprints are known. */
  role: ConfirmationRole | null;
  /** our fresh anti-replay challenge (16 CSPRNG bytes). */
  myChallenge: Uint8Array;
  /** the peer's challenge, learned from its VERIFIED `reconnect-hello`. */
  peerChallenge: Uint8Array | null;
  /** DTLS fingerprints captured at channel-open (local SDP + RECEIVED SDP) — the channel binding. */
  fps: { local: string; remote: string } | null;
  /** one-shot: our own `reconnect-hello` sent. */
  helloSent: boolean;
  /** one-shot: our own `reconnect-proof` sent. */
  proofSent: boolean;
  /** the peer's proof passed both checks. */
  peerProofOk: boolean;
  /** one-shot guard for the connected | failed decision (mirrors SasState.settled). */
  settled: boolean;
  /** the "waiting for the other device" screen has been projected (awaitingPeer) — once per session,
   *  even though the rendezvous socket is re-taken several times underneath it. */
  waitingShown: boolean;
  /** close-driven re-joins so far (bounded by RECONNECT_MAX_REJOINS). */
  rejoins: number;
  /** liveness deadline for the re-auth (hello → proof → ok) once a peer is engaged; armed at pairing
   *  start, cleared on settle / fail. Live handle — core-only, never in the store. */
  timer: ReturnType<typeof setTimeout> | null;
  /** re-take the rendezvous (next bucket, or a fresh room before the server TTL) while waiting alone. */
  refreshTimer: ReturnType<typeof setTimeout> | null;
  /** the overall wait cap — the other device never showed up. */
  waitTimer: ReturnType<typeof setTimeout> | null;
  /** when the overall wait ends (absolute ms) — a wait RESUMED after a peer vanished pre-transport
   *  re-arms against this same deadline, so the cap is the cap however many ghosts are met. */
  waitUntil: number;
}

/**
 * Per-session SAS state for the room method. Its presence (`this.sas != null`) is also the flag
 * that marks the SAS-authenticated room path (the only room path there is — the step-1 transport-only
 * room was removed in the 2026-09-12 audit pass)
 * (both project `method: 'room'`) and from the words path (which uses `sessionKey`). Lives ONLY
 * in the core.
 */
interface SasState {
  /** initiator or responder — fixes the nonce order + commit-reveal order in the transcript. Set
   *  PER-PAIRING from the two readable ids in beginPairing (smaller id = initiator), NOT from
   *  create/join; provisional until then (see newSasState). Mirrors `this.role` for this pair. */
  role: ConfirmationRole;
  /** our own nonce (revealed at the right moment per the commit-reveal ordering). */
  myNonce: Uint8Array;
  /** A-side: B's commitment, verified when B reveals (anti-grinding). */
  peerCommit: Uint8Array | null;
  /** the nonce the peer revealed. */
  peerNonce: Uint8Array | null;
  /** have we already sent our own nonce reveal? (one reveal per side) */
  revealedMine: boolean;
  /** DTLS fingerprints captured at channel-open (parsed from local + RECEIVED SDP). */
  fps: { local: string; remote: string } | null;
  /** the computed SAS triple, once both nonces AND the fingerprints are known. */
  words: string[] | null;
  /** one-shot: the SAS triple has been SURFACED to the human (→ awaitingSas). On the reconnect
   *  path the words may be computed but held back (not surfaced) until the attempt resolves to the
   *  SAS fallback; on the plain SAS path it surfaces as soon as the words are ready. */
  surfaced: boolean;
  /** did our human click "matches"? */
  localApproved: boolean;
  /** the peer's mutual-confirmation result (null = not yet received). */
  peerApproved: boolean | null;
  /** one-shot guard for the connected | failed decision. */
  settled: boolean;
  /** timeout armed when the SAS is shown (awaitingSas); cleared on settle/fail. Live handle —
   *  core-only, never in the store. `number` under the DOM lib (browser setTimeout). */
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Canonical CPace password (PRS) from the 4 SECRET words. Both sides MUST derive it
 * byte-identically: lowercase each word, join with '\n', UTF-8 encode. A generated the
 * words from the list; B reproduces them by selecting from the same list — so the only
 * agreed-upon, order-sensitive serialization is fixed here. The PUBLIC rendezvous word is
 * excluded (it's routing, not secret).
 */
function prsFromSecretWords(secret: string[]): Uint8Array {
  return utf8ToBytes(secret.map((w) => w.toLowerCase()).join('\n'));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Failure reason for a Max-privacy direct-connection failure (the STRICT model: Max-privacy never
 * relays, so a direct ICE failure is terminal). A STABLE, user-readable marker so the FailedScreen can
 * classify it from the error text — like the MITM / room-not-found cases — and render the
 * switch-to-Reliable hint. Keep the "directly" / "Max privacy" tokens in sync with FailedScreen's
 * detection.
 */
const DIRECT_FAIL_REASON = "couldn't connect directly (Max privacy)";

/**
 * Failure reason when RELIABLE found no path although it held a relay: ICE failed before the channel
 * ever opened. A relayed pair needs BOTH sides to allow it — a Max-privacy peer drops our relay
 * candidates and refuses a relayed path — so this is what the Reliable side of a mixed pair ends on,
 * where it used to read "channel closed during pairing". A STABLE marker for FailedScreen (`even
 * through the relay`), worded without "Max privacy" so the direct-failure match cannot take it.
 */
const NO_RELAY_PATH_REASON = 'no path worked, even through the relay';

/**
 * Failure reason when this side tapped "Retry with relay" and nobody came to the retry rendezvous in
 * time: the peer did not tap, left, or runs a client from before the in-place retry. A STABLE marker
 * for FailedScreen (`did not join the retry`), which offers the fallback — start over.
 */
const RELAY_RETRY_NO_SHOW_REASON = 'the peer did not join the retry';

/**
 * Failure reason for a room that expired while THIS side sat in it with nobody engaged — our own
 * words, our own link, or a room lobby (creator or joiner). The server's TTL close (4010 `expired`)
 * reaches the waiting side exactly as it reaches a joiner of a dead code, and used to show the
 * joiner's "Room not found or code expired — check the digits" to someone who typed no digits
 * (docs/history/ux-fixes.md, copy nits). A STABLE marker for FailedScreen, which checks `nobody joined`
 * BEFORE its generic not-found/expired match.
 */
export const WAIT_EXPIRED_REASON = 'nobody joined before the code expired';

/**
 * A 1:1 room (the words or a link) that its owner ended while this side was pairing in it — the
 * server's `room-closed` with the reason `destroyed`. Not an expiry and not the network: FailedScreen
 * shows the plain "Couldn't connect" for it, as for a close with 4010 `destroyed` or 4013.
 */
export const ROOM_ENDED_BY_OWNER_REASON = 'the room was ended by its owner';

/**
 * The failure reason when an invite ran out of attempts (README § Invite — one link and one set of
 * words for one receiver): the same marker the words creator ends on at its cap, so the failure screen
 * says the same thing.
 */
export const ATTEMPTS_REASON = 'attempts';

/**
 * The signaling server answered an invite create with something that is not a word of the list — a
 * server from before invites treats the unknown `codeType` as the 4-digit room and answers with its
 * code. Failing closed at once: the client never sits in a room whose shape it did not ask for.
 */
export const INVITE_UNSUPPORTED_REASON = 'the signaling server does not support invites';

/**
 * Failure-reason prefix when an AUTHENTICATED channel dies (a tab closed, a network dropped — on
 * either side — ICE failed for good). The full reason is `connection lost: <which signal>`, e.g.
 * `connection lost: ICE failed`. FailedScreen keys its "connection lost" variant off the prefix and
 * shows only the signal — its title already says "lost" — so keep the two in sync.
 */
const CONNECTION_LOST_PREFIX = 'connection lost';
/** What an in-flight transfer's row says when the channel dies under it. */
const TRANSFER_LOST_REASON = 'connection lost';

/**
 * How long an authenticated connection may sit in ICE `disconnected` before we call it lost ourselves.
 * The engines normally get there first — on 2026-09-27 Chrome went `failed` 10 s after `disconnected`
 * under a real airplane-mode cut (Android emulator), and 10 s after it when the peer's renderer was
 * crashed (e2e: `disconnected` at 6.4 s, `failed` at 16.3 s) — so this is a backstop for an engine that
 * lingers, not the clock a user normally sees. Kept well ABOVE those numbers on purpose: ending a
 * connection the engine would still have recovered costs a transfer, ending a dead one a few seconds
 * late costs a few seconds.
 */
const INTERRUPT_GRACE_MS = 30_000;

/** Fresh SAS state for the room method, with our own nonce drawn from the CSPRNG. The role is
 *  PROVISIONAL ('initiator' placeholder) — beginPairing overwrites it with the per-pairing,
 *  id-derived role once both ids are known, well before any SAS signal is processed. */
function newSasState(): SasState {
  return {
    role: 'initiator',
    myNonce: generateNonce(),
    peerCommit: null,
    peerNonce: null,
    revealedMine: false,
    fps: null,
    words: null,
    surfaced: false,
    localApproved: false,
    peerApproved: null,
    settled: false,
    timer: null,
  };
}

/** Fresh reconnect state under the tapped pin, with our own anti-replay challenge from the CSPRNG. */
function newReconnectState(pairingId: Uint8Array): ReconnectState {
  return {
    pairingId,
    role: null,
    myChallenge: generateChallenge(),
    peerChallenge: null,
    fps: null,
    helloSent: false,
    proofSent: false,
    peerProofOk: false,
    settled: false,
    waitingShown: false,
    rejoins: 0,
    timer: null,
    refreshTimer: null,
    waitTimer: null,
    waitUntil: 0,
  };
}

/**
 * The invite (README § Invite — one link and one set of words for one receiver): ONE 1:1 room under two
 * names, the client's own token and a word the server allocates, reachable by the link and by the
 * five words. Both secrets are made at create and held here in reserve; at the start of each attempt
 * the name the newcomer used (`via`) picks exactly one of them into the working fields — `prs` as for a
 * words creator, `linkSecret` as for a link creator — and the existing words or link path runs it. The
 * other one never enters an attempt. Lives ONLY in the core.
 */
interface InviteReserve {
  /** the link secret S and its encoded form (the link's fragment) */
  linkSecret: Uint8Array;
  linkSecretEncoded: string;
  /** the four secret words and the CPace password made of them */
  secretWords: string[];
  prs: Uint8Array;
  /** the token the client took — the room's link name */
  token: string;
  /** the word the server allocated — the room's spoken name; null until `welcome` */
  word: string | null;
  /** an attempt is under way: the working fields hold the secret `via` picked */
  engaged: boolean;
}

/**
 * Synchronous hooks for the coordinator that holds several controllers (core/invite/InviteCoordinator.ts).
 * Called in the controller's own stack, so whatever the coordinator does in them happens before the
 * controller's next step. A controller made without them behaves as it always has.
 */
export interface SessionHooks {
  /**
   * A pairing is about to begin. The invite asks with the name the newcomer used and the room +
   * credential its session would show (for the coordinator to project); the room lobby asks on an
   * inbound `pair-request` (`via` null). `false` refuses: the invite lets the newcomer go, the lobby
   * answers `busy`.
   */
  onEngage?(info: { via: InviteVia | null; room?: string; credential?: string[] | null }): boolean;
  /** The pairing authenticated — called just before this side closes its own signaling socket. */
  onEstablished?(): void;
  /** An invite attempt failed and the invite is waiting again with the same codes (not terminal). */
  onAttemptFailed?(): void;
  /** The session failed (`fail()`), with the close code if the server closed the socket. */
  onFailed?(reason: string, closeCode: number | null): void;
  /** "Start over" on a pairing that came from an invite: the coordinator makes a new invite. */
  onStartOver?(): void;
}

/** One identity for every controller of a page, so two of them never generate it in parallel. */
export class SharedIdentity {
  private promise: Promise<IdentityKey> | null = null;
  constructor(private readonly keystore: Keystore) {}
  get(): Promise<IdentityKey> {
    if (!this.promise) this.promise = getOrCreateIdentity(this.keystore);
    return this.promise;
  }
  clear(): void {
    this.promise = null;
  }
}

export interface SessionOptions {
  hooks?: SessionHooks;
  /** Run the page's one-time work (identity, STUN cross-check, the storage sweeps) in the constructor.
   *  Default true; the coordinator turns it off and runs it once (runPageEffects). */
  pageEffects?: boolean;
  /** Start the network check with a session's socket in Max privacy. Default true; off for the
   *  coordinator's waiting controllers, whose check it runs once per generation of codes. */
  natCheck?: boolean;
  identity?: SharedIdentity;
}

/**
 * The imperative core. Lives OUTSIDE React and the Redux store.
 *
 * It owns every non-serializable, live object — WebSocket, RTCPeerConnection,
 * RTCDataChannel, CryptoKey — and is the ONLY place they exist. React never
 * touches them. The controller talks to the UI exclusively by dispatching
 * serializable projections into the store; the UI talks to the controller by
 * calling these methods. One-way flow:
 *
 *   UI --(method call)--> SessionController --(work + dispatch)--> store --(useSelector)--> UI
 */
export class SessionController {
  private signaling: SignalingClient | null = null;
  private peer: PeerConnection | null = null;
  /**
   * WebRTC signals (offer / answer / ICE) that arrived for the ACTIVE pairing (`from === peerId`)
   * while `this.peer` was still null — i.e. AFTER beginPairing fixed `peerId` but BEFORE startPeer
   * finished building the PeerConnection. That window opens whenever startPeer is gated on an async
   * step that runs concurrently with the peer's offer: most sharply, a Reliable-mode ANSWERER still
   * awaiting its coturn creds (`ensureTurnReady` pending) when a Max-privacy offerer's offer arrives.
   * Without buffering, that early offer hit `this.peer?.handleSignal` as a NO-OP and was silently
   * DROPPED — deadlocking a mixed-privacy room pair, and latently link/qr (which, unlike words, has no
   * CPace gate serializing the offer behind a round-trip). startPeer replays this queue in arrival
   * order right after building the PC (flushPendingPeerSignals); ICE that races ahead of the offer is
   * re-buffered by the PC's own pendingIce, so replay order is safe. CLEARED on every teardown / reset
   * / retry (clearPendingPeerSignals) so a stale signal from a finished attempt can never replay into
   * the next attempt's PC. Lives ONLY in the core (plain payloads, never entered into the store).
   */
  private readonly pendingPeerSignals: unknown[] = [];

  // --- identity + TOFU enrollment (step 4b-i) — long-term Ed25519 key + pinned peer keys. ---
  /** Persistent keystore (own identity + pinned peer keys). Survives sessions and reloads. */
  private readonly keystore: Keystore = defaultKeystore();
  /** Memoizes the load/generate of our long-term identity so concurrent callers never generate
   *  twice. Spans sessions (the identity outlives any one connection); cleared only by resetIdentity. */
  private identityPromise: Promise<IdentityKey> | null = null;
  /** Per-pair id (16 CSPRNG bytes): the initiator generates it; the responder learns it from the
   *  enroll-init frame. Key-INDEPENDENT so 4b-ii can catch a key swap under the same pairingId. */
  private pairingId: Uint8Array | null = null;
  /** Initiator one-shot: enroll-init sent. */
  private enrollInitiated = false;
  /** One-shot: we've pinned the peer's key for this connection (both roles pin exactly once). */
  private enrollPinned = false;
  /** An enroll frame that arrived BEFORE we reached `established`. The two peers settle at slightly
   *  different instants (whoever's confirm/tag lands last settles later), so the earlier side's
   *  enroll-init can legitimately arrive a beat early. We must not ACT on it before authentication
   *  (see onEnrollFrame) but we must not drop it either, or that pair would silently never pin and
   *  could never reconnect. Held here and replayed by startEnrollment at settle. */
  private pendingEnrollFrame: EnrollFrame | null = null;
  /** Reconnect frames that arrived BEFORE our own channel-open handler set `rc.fps`.
   *
   *  That window is real and not small: `PeerConnection.setupChannel` wires `onmessage` SYNCHRONOUSLY,
   *  while `onopen` runs the Max-privacy relay gate, which AWAITS `getStats()` before handing the
   *  channel to this controller. So the peer's `reconnect-hello` can be delivered while we are still
   *  inside that await. The frame used to be dropped there and the sender never resends, so both
   *  sides sat in `pairing` until the 120 s deadline, with nothing logged anywhere — see
   *  docs/history/security-audits.md ("Reconnect stalled"). Held here and replayed by `onReconnectChannelOpen`, exactly as
   *  {@link pendingEnrollFrame} and `pendingPathAttest` do for the same class of race. */
  private pendingReconnectFrames: ReconnectFrame[] = [];

  private selfId: string | null = null;
  private peerId: string | null = null;
  /** Who the server says is in the room with us (welcome / peer-joined / peer-left). A lobby
   *  `pair-request` from anyone else is not a pick by a member — the server announces every arrival
   *  before relaying its frames — and starts nothing. */
  private readonly members = new Set<string>();
  private isCreator = false;
  /** Which rendezvous+auth method this session is running. Drives the welcome/peer-joined
   *  branch and which key-confirmation onChannelOpen runs. */
  private method: 'room' | 'words' | 'link' | 'qr' | 'reconnect' | 'invite' | null = null;

  // --- the invite (README § Invite — one link and one set of words for one receiver). Its own method
  //     only while it waits: an attempt runs as `words` or `link`, with `invite` still set. ---
  /** The two secrets in reserve. Non-null iff this session is an invite. */
  private invite: InviteReserve | null = null;
  /** This session began as an invite — kept through "Retry with relay", so that "Start over" makes a
   *  new invite, not a plain link or words. */
  private inviteOrigin = false;
  /** The close code of the socket the server just closed, for onFailed. */
  private lastCloseCode: number | null = null;
  private readonly hooks: SessionHooks;
  private readonly natCheckEnabled: boolean;
  private readonly sharedIdentity: SharedIdentity | null;

  // --- link / qr method (step 5b) — high-entropy URL-fragment secret, NO PAKE, NO SAS.
  //     Rendezvous is a server-allocated 128-bit TOKEN (codeType=token), NOT the 4-digit room —
  //     the link already carries it, so an unguessable rendezvous costs no UX. The secret S
  //     authenticates the channel via the same key-confirmation as words, under the LINK domain.
  //     Lives ONLY in the core; the encoded form is surfaced to the creator's own screen. ---
  /** The 16-byte one-time secret S (key-confirmation IKM). Non-null iff this is a link/qr session. */
  private linkSecret: Uint8Array | null = null;
  /** base64url(S) for building the shareable link (creator side only). Never sent to the server. */
  private linkSecretEncoded: string | null = null;
  /** One-shot guard for the link/qr connected | failed decision (mirrors confirmSettled's role for
   *  the failure-teardown re-entrancy from onChannelClose / onPeerLeft). */
  private linkSettled = false;

  // --- room method (step 4a) — 4-digit rendezvous + mandatory SAS. Lives ONLY in the core. ---
  /** Non-null iff this is the SAS-authenticated room path. Every room path is now SAS-authenticated. */
  private sas: SasState | null = null;

  // --- reconnect (step 4b-ii) — TOFU re-auth under pinned keys, NO human step, NO code. Lives ONLY
  // in the core. Stands alone: a derived token rendezvous, no SAS underneath. ---
  /** Non-null iff this session is reconnecting (set by reconnectTo). */
  private reconnect: ReconnectState | null = null;
  /** A forged identity (DEV/TEST knob only) presented in place of our real key to drive the
   *  key-changed hard-stop — see forgeReconnectKeyEnabled. Lazily generated, once per session. */
  private forgedIdentityPromise: Promise<IdentityKey> | null = null;

  // --- per-pairing transport/crypto role. Lives ONLY in the core. ---
  /** initiator or responder, fixed PER-PAIRING from the two readable ids (smaller id = initiator,
   *  via `pairingRoleFor`) — NOT from create/join, so a joiner↔joiner lobby pair still gets exactly
   *  one of each (the old create/join rule left both `responder` → no offer, SAS commit-reveal
   *  deadlock). Assigned once at pairing start (beginPairing). Drives the WebRTC offer/answer
   *  direction, CPace init/respond (words), and the key-confirmation transcript (words/link/qr). The
   *  room method mirrors it into `this.sas.role` (SAS nonce order + commit-reveal); the reconnect
   *  protocol role is SEPARATE and comes from the DTLS fingerprints (see ReconnectState.role). For a
   *  1:1 pair the OUTCOME is identical to the old rule — only which side offers/reveals first is now
   *  id-ordered. */
  private role: ConfirmationRole | null = null;
  /** A-side only: the 4 secret words generated at create, held until `welcome` brings the
   *  rendezvous word so we can show the full 5-word credential. */
  private pendingSecretWords: string[] | null = null;
  /** CPace password = the 4 secret words (canonical bytes). Never serialized, never sent. */
  private prs: Uint8Array | null = null;
  /** Our half-open CPace state between sending our point and receiving the peer's. */
  private cpaceState: CPaceState | null = null;
  /** The CPace ISK (shared session key). The one secret we MAC the DTLS fingerprints under. */
  private sessionKey: Uint8Array | null = null;
  /** The two DTLS fingerprints captured at channel-open, for the confirmation MAC transcript. */
  private confirmFps: { local: string; remote: string } | null = null;
  /** The peer's confirmation tag, if it arrived before we computed ours (order-independent). */
  private peerConfirmTag: Uint8Array | null = null;
  /** Guards the one-shot confirming → connected | failed decision. */
  private confirmSettled = false;
  /** Liveness deadline for the 1:1 key-confirmation path (words / link / qr). room+SAS has
   *  `armSasTimeout` and reconnect has `armReconnectTimeout`; this path had NOTHING, so a peer that
   *  opened the DataChannel and then simply went silent left us in `confirming` until the SERVER's
   *  room TTL closed the socket. That delegated our liveness to the untrusted server — a server that
   *  declines to expire the room hangs the client indefinitely. Fail-closed, liveness only: no
   *  crypto, no transcript, no guessing budget is touched. (2026-09-12 audit; armed from pairing start
   *  since 2026-10-11, so a stall BEFORE the channel opens is covered too.) */
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** Path-attestation state for this pairing: does the path carry the bytes to each other and not
   *  through an interposer. ADVISORY — `verified` is recorded but gates nothing; the byte gate was
   *  written and then removed (see sendFiles, and the mismatch note in verifyPath for why). Null off an
   *  established pairing. */
  private pathAttest: {
    peerAddrs: string[] | null;
    verified: boolean;
    settled: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  /** An attestation that arrived before we settled — held and replayed, same reasoning as
   *  `pendingEnrollFrame` (the two peers do not settle at the same instant). */
  private pendingPathAttest: string[] | null = null;
  /** A-side: our PUBLIC rendezvous word (room id), kept across retries so the same words are
   *  re-shown while the attempt counter climbs. */
  private rendezvous: string | null = null;
  /** Sitting in a room with the credential or lobby on screen and nobody engaged yet (set with each
   *  `roomReady` projection, cleared when a pairing begins) — so a TTL expiry now is OUR code running
   *  out, not a code someone typed wrong (WAIT_EXPIRED_REASON). Not set for the codeless reconnect,
   *  which re-takes its room instead of failing. */
  private waitingInRoom = false;
  /** A-side: failed pairing attempts against `rendezvous` (online-guessing bound). */
  private attemptCount = 0;
  /** Per-attempt guard so a single failed attempt (mismatch OR abort OR disconnect OR bad frame)
   *  is counted at most once, no matter which signal observes it first. */
  private attemptResolved = false;
  /** true once we've reached `connected`; after that a signaling drop is harmless (P2P is live). */
  private established = false;
  /** true once the session FAILED (fail() — the store's terminal `failed`). From then on it takes
   *  nothing from the server but the peer's `relay-retry` notice (onSignalAfterFailure): no frame, join
   *  or close may start, resume or tear down anything in a session only its user can restart. */
  private ended = false;
  /** Bumped by dispose(). An entry point reads it before it awaits and compares after: what comes
   *  back from an await may find the session it belonged to gone, and must then touch nothing — a
   *  rejected connect() that failed "the session" used to set `ended` on an idle controller, and the
   *  next invite then sat on `creating` for good. */
  private epoch = 0;
  /** Why the signaling socket of THIS session is gone, once the server closed it under a pairing
   *  that no longer needed it (onSignalingClose). The pairing goes on over its channel; a path that
   *  would go BACK to waiting in the room reads this and ends the session instead. */
  private signalingGone: string | null = null;
  /** Counts pairings: bumped by beginPairing. startPeer awaits the TURN credentials — a real round
   *  trip in Reliable — and builds its PeerConnection only if the pairing it was started for is still
   *  the one in progress. */
  private attempt = 0;
  /** true once the DataChannel has OPENED (transport up). From this point the DataChannel + ICE are
   *  the SOLE liveness authority for the 1:1 methods — a signaling `peer-left` no longer aborts the
   *  pairing (see onPeerLeft / livenessGate). Reset on a words retry / lobby reset / dispose. */
  private channelOpen = false;
  /** Armed while an authenticated connection sits in ICE `disconnected` (see INTERRUPT_GRACE_MS). */
  private interruptTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly signalingUrl: string;

  // --- privacy toggle + TURN relay (step 6d, client side) — picks the iceServers the PeerConnection
  //     is built with. Lives ONLY in the core. ---
  /** `max` (direct only, default) vs `reliable` (STUN + TURN relay). Pushed in from the persisted UI
   *  pref (prefs.tsx) via setPrivacyMode; READ at pairing start (so a mid-session toggle affects the
   *  NEXT connection, not the live one). */
  private privacyMode: PrivacyMode = DEFAULT_PRIVACY_MODE;
  /** `online` listener while a reconnect waits alone (re-takes the rendezvous on a network change);
   *  core-only live handle, removed with the wait timers. */
  private reconnectOnline: (() => void) | null = null;
  /** This session's fetched coturn credentials (Reliable mode only). Null until
   *  fetched; reset per session in openSignaling (creds are tied to the live signaling socket).
   *  NO_TURN (empty urls) ⇒ relay unavailable → we stay direct-only. */
  private turnCreds: TurnCredentials | null = null;
  /** Memoizes the one-shot TURN fetch per session so concurrent startPeer calls never double-request. */
  private turnFetch: Promise<void> | null = null;
  /**
   * "Retry with relay" for THIS pairing (README § Max-privacy strict model). Non-null from the moment
   * a pairing failed for want of a path and can continue through the relay (armRelayRetry): `token` is
   * where the two sides meet again. `active` once this side's user tapped — the session is then the
   * retry itself, and there is no second one. Cleared by dispose.
   */
  private relayRetry: { token: string; active: boolean; waitTimer: ReturnType<typeof setTimeout> | null } | null = null;
  /** The peer's `relay-retry` frame arrived (untrusted — a projection for the failure screen only). */
  private peerAsksRelay = false;
  /** The network check (startNatCheck) ran for this session; cleared by dispose. */
  private natCheckStarted = false;
  /** Bumped by dispose, so a check that answers after its session ended is dropped. */
  private natCheckRun = 0;

  // --- file transfer (step 2) — one transfer at a time over the live DataChannel ---
  /** Active outbound transfer, awaiting accept or streaming bytes. */
  private sender: ActiveSend | null = null;
  /** Active inbound transfer, sinking chunks to disk/RAM. */
  private receiver: ActiveReceive | null = null;
  /** An inbound offer surfaced to the UI, awaiting the human's accept/reject. */
  private pendingOffer: {
    name: string;
    size: number;
    isZip: boolean;
    plan: { path: ReceivePath; maxBytes: number };
  } | null = null;
  /** An offer whose receive path is still being planned (the storage estimate is async). */
  private planningOffer = false;
  /** A received file a HIDDEN page held back instead of downloading — see handOff. */
  private pendingSave: Handoff | null = null;

  constructor(
    private readonly dispatch: AppDispatch,
    options: SessionOptions = {},
  ) {
    this.signalingUrl = resolveSignalingUrl();
    this.hooks = options.hooks ?? {};
    this.natCheckEnabled = options.natCheck ?? true;
    this.sharedIdentity = options.identity ?? null;
    if (options.pageEffects ?? true) this.runPageEffects();
  }

  /**
   * The page's one-time work — not a session's. A page that holds several controllers runs it once
   * (InviteCoordinator.boot), not once per controller.
   */
  runPageEffects(): void {
    // Load (or generate) our long-term identity eagerly so the harness can show it at idle and
    // it's ready by the time a connection reaches `connected`. Non-fatal if the keystore is
    // unavailable (e.g. no IndexedDB) — enrollment just won't run.
    void this.publishIdentity();
    // Once per session, independent of any pairing: ask the configured STUN servers what our public
    // address is and compare them (see crossCheckStun). Fire-and-forget; never gates anything.
    void this.crossCheckStun();
    // Remove files an earlier visit left in the site's private storage (a tab that closed while it
    // held one — see transfer/opfs.ts). Locked files of other open tabs are left alone.
    void sweepIncoming();
    void sweepDownloadWorker();
  }

  /**
   * Set the privacy mode (step 6d). Pushed in from the persisted UI pref (prefs.tsx) — `max` (direct
   * only, default) or `reliable` (allow a TURN relay fallback). It is READ at pairing start (iceServers
   * are assembled then), so toggling mid-session affects the NEXT connection, not the live one.
   * Max-privacy is STRICT: a connection built in it NEVER relays — a direct failure is terminal
   * (`failed`), never silently relayed; the pairing continues in Reliable only when both users tap
   * "Retry with relay" (retryWithRelay). Cheap setter — no transport work happens here.
   */
  setPrivacyMode(mode: PrivacyMode): void {
    this.privacyMode = mode;
  }

  // ===========================================================================
  // STEP 1 — TRANSPORT: signaling wiring and the WebRTC bring-up shared by every
  // method.
  // ===========================================================================

  // ---- signaling wiring ----

  private openSignaling(): void {
    // A fresh signaling socket → any prior TURN creds are stale (they were minted for the old socket).
    // Drop them so Reliable mode re-fetches against THIS session's socket at pairing start.
    this.turnCreds = null;
    this.turnFetch = null;
    this.signalingGone = null;
    this.lastCloseCode = null;
    this.startNatCheck();
    // Each handler answers only while its socket is still THIS session's: the controller outlives its
    // sessions, and a frame from a socket it has let go must not land in the next one.
    const client: SignalingClient = new SignalingClient(this.signalingUrl, {
      onWelcome: (selfId, room, peers) => this.signaling === client && this.onWelcome(selfId, room, peers),
      onPeerJoined: (peer, via) => this.signaling === client && this.onPeerJoined(peer, via),
      onPeerLeft: (peerId) => this.signaling === client && this.onPeerLeft(peerId),
      onSignal: (from, data) => this.signaling === client && this.onSignal(from, data),
      onRoomClosed: (reason) => this.signaling === client && this.onRoomClosed(reason),
      onClose: (code, reason) => this.signaling === client && this.onSignalingClose(code, reason),
    });
    this.signaling = client;
  }

  /**
   * Max privacy only, once per session: ask whether a direct connection can work from this network
   * (core/natCheck.ts). Started with the session's first signaling socket — the user's own action
   * that starts a pairing, never the page load — so it runs beside the rendezvous and has usually
   * answered before the invite is on screen. Fire-and-forget and advisory: the result is projected
   * for the waiting screens and the direct-failure screen, and gates nothing. Reliable does not ask —
   * its relay covers the case the check is about.
   */
  private startNatCheck(): void {
    if (!this.natCheckEnabled || this.natCheckStarted || this.privacyMode !== 'max') return;
    const urls = natCheckUrlsForSession();
    if (urls.length < 2) return;
    this.natCheckStarted = true;
    const run = this.natCheckRun;
    void checkNat(urls).then((result) => {
      if (run !== this.natCheckRun) return;
      this.dispatch(devActions.appendLog(`nat: ${result.verdict}${result.ipv6 ? ' (ipv6)' : ''}`));
      this.dispatch(connectionActions.natChecked(result));
    });
  }

  private onWelcome(selfId: string, room: string, peers: PeerInfo[]): void {
    // ONE welcome per session. The server is untrusted and this handler is the only entry point that
    // used to re-enter beginPairing with no guard (onPeerJoined/onPairRequest/pickPeer all check
    // `this.peer || this.role` first) — and beginPairing's own contract says de-dup is the caller's
    // job. A second, injected `welcome` therefore used to rewrite selfId and FLIP `this.role`
    // mid-handshake while leaving sessionKey/linkSecret/confirmFps/peerConfirmTag in place. Since the
    // only anti-reflection defence in key-confirmation is the role label (the expected peer role is
    // derived as the opposite of ours), flipping it after we emit our tag turns that defence into an
    // oracle: the server echoes our own tag back and it verifies. That MITMs words without knowing the
    // 4 secret words, and link/qr without knowing S. (2026-09-12 audit.)
    if (this.selfId || this.ended) return;
    this.selfId = selfId;
    this.dispatch(devActions.setSelfId(selfId));
    // Seed the roster from the existing-room peers (mesh lobby — room method). Harmless for
    // words/link/qr (they auto-pair below and never render the roster).
    this.members.clear();
    for (const p of peers) this.members.add(p.id);
    this.dispatch(connectionActions.rosterSet(peers));
    if (this.relayRetry?.active) {
      // The retry rendezvous: nothing to show and nobody to pick. The peer that tapped first is
      // already here → pair; otherwise wait for its tap (→ awaitingPeer, the RelayWaitScreen).
      if (peers.length > 0) this.beginPairing(peers[0].id);
      else this.dispatch(connectionActions.roomReady({ room: '', credential: null }));
      return;
    }
    if (this.method === 'invite') {
      this.onInviteWelcome(room);
      return;
    }
    if (this.isCreator) {
      // A: rendezvous allocated. For words it IS the rendezvous word; show the full 5-word
      // credential (rendezvous + 4 secret) so A can read it aloud. For room, credential=null.
      // Then we sit in the room: the LOBBY (room) shows the roster; words/link/qr just wait.
      this.rendezvous = room;
      this.waitingInRoom = true;
      this.dispatch(connectionActions.roomReady({ room, credential: this.fullCredential() }));
    } else if (this.isLobby()) {
      // room method (mesh lobby): DON'T auto-pair. Land in the lobby (joining → awaitingPeer) so the
      // joiner sees the roster + picks whom to pair with, exactly like the creator. Pairing starts
      // ONLY on a human pick (pickPeer) or an inbound pair-request — see onPairRequest.
      this.rendezvous = room;
      this.waitingInRoom = true;
      this.dispatch(connectionActions.roomReady({ room, credential: null }));
    } else if (this.reconnect) {
      // reconnect: nothing to show (the token is derived, never displayed) and nothing to pick. The
      // other device is already here → pair; otherwise wait for it (→ awaitingPeer, the
      // ReconnectWaitScreen — projected once, the socket underneath is re-taken silently).
      if (peers.length > 0) this.beginPairing(peers[0].id);
      else if (!this.reconnect.waitingShown) {
        this.reconnect.waitingShown = true;
        this.dispatch(connectionActions.roomReady({ room: '', credential: null }));
      }
    } else if (peers.length > 0) {
      // words / link / qr: 1:1 auto-pair with the first peer. Both ids are known now, so
      // beginPairing fixes the per-pairing role.
      this.beginPairing(peers[0].id);
    } else if (this.method === 'link' || this.method === 'qr') {
      // A link/qr RECEIVER alone in the token room: token rooms are join-or-create (since
      // 2026-09-25), so a dead link no longer bounces with 4009 — we just opened an empty room. The
      // sender always opens the room BEFORE the link exists, so "nobody here" means the link expired
      // or was already used. Report it as the room-not-found failure it used to be, at once, rather
      // than spin until the server's TTL.
      this.signaling?.close();
      this.fail(new Error('room not found — the link has expired or was already used'));
    }
    // else (joined an existing-but-empty word room): stay put; we'll begin pairing on peer-joined.
  }

  private onPeerJoined(peer: PeerInfo, via?: InviteVia): void {
    // Always reflect the newcomer in the roster (every method seeds it; only the lobby renders it).
    this.members.add(peer.id);
    this.dispatch(connectionActions.rosterAdd(peer));
    if (this.ended) return;
    if (this.isLobby()) return; // lobby: pairing starts on a human pick, not on a join — just roster
    if (this.peer || this.role) return; // 1:1 auto-pair: already engaged with a peer
    if (this.method === 'invite') {
      this.onInviteArrival(peer.id, via);
      return;
    }
    // A newcomer arrived while we were in the room. Both ids are known now → beginPairing.
    this.beginPairing(peer.id);
  }

  /**
   * True for the mesh-LOBBY rendezvous (room method, plain SAS): an authenticated 4-digit room where
   * several peers see each other and the human PICKS whom to raise a 1:1 channel with. Distinguished
   * by `this.sas` set:
   *   - plain SAS room (createRoomSession/joinRoomSession): sas set → lobby.
   *   - reconnect (reconnectTo): sas null, reconnect set → NOT a lobby (1:1 auto-pair at a derived
   *     token room, no human pick, no SAS underneath).
   *   - words / link / qr: sas null → NOT a lobby (1:1 auto-pair with a single peer).
   */
  private isLobby(): boolean {
    // A retried room pairing meets 1:1 at the retry rendezvous: SAS still, but nobody to pick.
    return this.sas != null && !this.relayRetry?.active;
  }

  /**
   * LOBBY pick → start a 1:1 pairing with `peerId` (room method only). Announces the pick to the peer
   * (`pair-request`) so it engages too, then sets up our own side via beginPairing — where the
   * per-pairing role (smaller id = initiator) decides who offers: the initiator offers immediately,
   * the responder stands ready (and sends its SAS commit). Glare (both pick each other) resolves
   * naturally — only the smaller id offers; the larger's pick just readies it. De-duped: a pick while
   * already engaged is ignored.
   */
  pickPeer(peerId: string): void {
    if (!this.isLobby()) return; // SAS-room lobby only
    if (this.peerId) return; // already engaged (UI is off the lobby; ignore a stray/duplicate pick)
    const role = pairingRoleFor(this.selfId, peerId);
    if (!role) {
      this.fail(new Error('cannot resolve pairing role — missing peer id'));
      return;
    }
    this.dispatch(connectionActions.lobbyNotice(null)); // a fresh pick clears any prior "busy" notice
    // Announce first (before beginPairing's async offer) so the peer readies itself: a responder's
    // pair-request prompts the initiator to offer; an initiator's pair-request readies the responder.
    this.sendLobby(peerId, { kind: 'pair-request' });
    this.beginPairing(peerId);
  }

  /** Relay a lobby control frame (pair-request / busy) to a specific peer over the signaling relay. */
  private sendLobby(to: string, frame: LobbySignal): void {
    this.signaling?.send(to, frame);
  }

  /** Route an inbound lobby control frame (validated). Lobby (room) only — a no-op otherwise. */
  private onLobbySignal(from: string, frame: LobbySignal): void {
    if (!this.isLobby()) return;
    if (frame.kind === 'pair-request') this.onPairRequest(from);
    else this.onBusy(from);
  }

  /**
   * A peer announced it picked us. If we are free → engage (beginPairing fixes the role by id: if we
   * are the initiator we offer, if the responder we ready + commit). If we are already pairing/
   * connected with a DIFFERENT peer → bounce it with `busy` (a clear rejection, no hang). If it is the
   * peer we are ALREADY engaged with (glare / duplicate) → ignore.
   */
  private onPairRequest(from: string): void {
    if (this.peerId === from) return; // already engaged with this peer (glare/duplicate) — ignore
    if (!this.members.has(from)) {
      this.dispatch(devActions.appendLog(`lobby: pair-request from ${from}, who is not in the room — ignored`));
      return;
    }
    // Busy with someone else → clear reject. That includes a lobby the coordinator holds paused while
    // this page's invite runs an attempt: nothing here is engaged, so without asking it this side
    // would start a second pairing of its own.
    if (this.peerId || this.peer || this.hooks.onEngage?.({ via: null }) === false) {
      this.sendLobby(from, { kind: 'busy' });
      return;
    }
    const role = pairingRoleFor(this.selfId, from);
    if (!role) {
      this.fail(new Error('cannot resolve pairing role — missing peer id'));
      return;
    }
    // Engage. We do NOT echo a pair-request — the sender already engaged on its side; the role-by-id
    // decides who offers (initiator) and who waits (responder).
    this.beginPairing(from);
  }

  /**
   * A peer we picked is already pairing with someone else. Tear down our half-started attempt and
   * return to the LOBBY with a clear "X is busy" notice — no hang, and we can pick another peer.
   * (Only the busy case returns to the lobby; the general post-session return-to-lobby is deferred.)
   */
  private onBusy(from: string): void {
    if (this.peerId !== from || this.established) return; // not the peer we picked, or already done
    this.resetPairingToLobby();
    this.dispatch(connectionActions.lobbyNotice({ kind: 'busy', peerId: from }));
  }

  /** Tear down a half-started lobby pairing and re-prime a fresh SAS state, returning to the lobby
   *  (awaitingPeer) with the room + roster intact so the human can pick another peer. */
  private resetPairingToLobby(): void {
    // A half-finished transfer belongs to the ATTEMPT, not the session: an offer left in place
    // would be re-rendered under the next (honest) pairing's verified badge, and a stale
    // pendingOffer silently blocks sendFiles forever. Clear both with the crypto state.
    this.pendingOffer = null;
    this.dispatch(transferActions.reset());
    if (this.sas?.timer != null) clearTimeout(this.sas.timer);
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals(); // drop a stale pre-PC offer/ICE so it can't replay into the next pick's PC
    this.peerId = null;
    this.peerAsksRelay = false; // it was that peer's; the store drops it with returnToLobby
    this.role = null;
    this.channelOpen = false;
    this.confirmFps = null;
    this.peerConfirmTag = null;
    this.confirmSettled = false;
    this.clearConfirmTimeout();
    this.forgetAttemptFrames();
    this.sas = newSasState(); // fresh nonce for the next pick (still a SAS-room lobby session)
    this.waitingInRoom = true;
    this.dispatch(connectionActions.returnToLobby());
  }

  /**
   * Begin the 1:1 pairing with `peerId`. The transport/crypto role is PER-PAIRING, fixed from the two
   * readable ids (`pairingRoleFor`: lexicographically smaller id = initiator), NOT from create/join —
   * so a joiner↔joiner lobby pair still gets exactly one initiator + one responder (the old rule left
   * both `responder` → no WebRTC offer, SAS commit-reveal deadlock). Both peers compute it identically
   * (ids are unique in a room) → opposite roles. For a 1:1 creator↔joiner pair the OUTCOME is
   * unchanged — same connection, same authentication; only WHICH side offers / reveals first is now
   * id-ordered. Entry points (all with both ids known): the words/link/qr 1:1 auto-pair (onWelcome /
   * onPeerJoined), and — for the room mesh LOBBY — a human pick (pickPeer) or an inbound pair-request
   * (onPairRequest). De-dup against re-entry is the caller's job (the lobby handlers + onPeerJoined
   * guard on `this.peer`/`this.peerId`/`this.role` before calling here).
   */
  private beginPairing(peerId: string): void {
    this.peerId = peerId;
    this.attempt += 1;
    this.waitingInRoom = false;
    this.clearRelayRetryWait(); // a retried pairing: the peer came, the deadlines below take over
    const role = pairingRoleFor(this.selfId, peerId);
    if (!role) {
      // Fail closed: an unresolved role (a missing/equal id — impossible in a real room, ids are
      // unique) must NEVER silently default a side, or both could land on the same role and deadlock.
      // An invite's room goes with it, both names at once.
      if (this.invite) {
        this.signaling?.destroyRoom();
        this.signaling?.close();
      }
      this.fail(new Error('cannot resolve pairing role — missing peer id'));
      return;
    }
    this.role = role;
    const initiator = role === 'initiator';
    this.dispatch(connectionActions.pairingStarted({ peerId }));

    // Reliable mode: kick off the coturn-cred fetch now (the WS is up — `welcome` has arrived) so it
    // runs in PARALLEL with CPace/SAS; startPeer awaits the SAME memoized fetch before building the PC,
    // guaranteeing TURN is in iceServers from the start. Max-privacy: a no-op (never requests creds).
    void this.ensureTurnReady();

    if (this.method === 'words') {
      this.attemptResolved = false; // a fresh guess attempt begins (either role)
      // The whole automatic handshake — CPace, the WebRTC bring-up, key-confirmation — runs under ONE
      // client deadline from here, so a peer that stalls before the DataChannel opens cannot leave us
      // waiting for the untrusted server's room TTL (armConfirmTimeout).
      this.armConfirmTimeout();
      if (this.sessionKey) {
        // A retried pairing already holds the CPace key of its failed attempt. CPace is NOT run again
        // — every run is one guess at the words — so both sides go straight to WebRTC, and the
        // key-confirmation binds that key to the new fingerprints.
        this.launchPeer(peerId, initiator);
        return;
      }
      if (initiator) {
        // Run CPace FIRST; bring up WebRTC only once we hold the ISK (onCpaceMessage), so the
        // DataChannel can't open before key-confirmation has a key to MAC the DTLS fingerprints under.
        this.beginCpaceAsInitiator();
      } else {
        // Responder: reply to CPace over signaling and stand ready as the WebRTC answerer. The
        // initiator's offer arrives only AFTER it finishes CPace, so the PeerConnection is up in time.
        this.launchPeer(peerId, /* initiator */ false);
      }
      return;
    }

    if (this.method === 'link' || this.method === 'qr') {
      // link/qr: no PAKE — bring up WebRTC straight away (the secret S is already in hand); the
      // key-confirmation over S runs once the DataChannel opens. Initiator offers, responder answers.
      // One client deadline from pairing start covers the bring-up AND the confirmation, as for words.
      this.armConfirmTimeout();
      this.launchPeer(peerId, initiator);
      return;
    }

    // room method. On the SAS path, both ids are known now → mirror the role into the SAS state (the
    // nonce-order + commit-reveal crypto role). The SAS RESPONDER commits FIRST (anti-grinding) — send our
    // commit now if that's us, before the initiator reveals. Arm the pre-SAS pairing deadline (the
    // 4-digit room TTL only bounds the rendezvous; without this a peer that joins then stalls the
    // commit-reveal would hang us in `pairing` forever). A no-op when `this.sas` is null (words/link/qr).
    if (this.sas) {
      this.sas.role = role; // per-pairing nonce ordering + commit-reveal (was create/join)
      // The reader/picker UI role is NOT resolved here any more — it now comes from the SAS material
      // (see resolveSasRole), which does not exist until the channel is open and both nonces are out.
      if (!initiator) {
        // We are the SAS responder → COMMIT to our nonce now, before the initiator reveals theirs, so
        // we are locked to it and cannot grind it against the initiator's. The reveal waits for the
        // initiator's nonce (onSasSignal). Runs in parallel with the WebRTC bring-up below.
        this.sendSas({ kind: 'sas-commit', c: bytesToHex(sasCommit(this.sas.myNonce)) });
      }
      this.armSasTimeout('SAS pairing timed out', preSasTimeoutMs());
    }
    // reconnect (4b-ii): the rendezvous has done its job — stop re-taking it — and the re-auth
    // (hello → proof → ok) gets its liveness deadline. Fail-closed: a peer that reaches the token room
    // but never completes the handshake (a stranger the server routed in, a stalled device) ends in
    // `failed`, not a hang; nothing in the verify/crypto changes. A no-op off the reconnect path.
    if (this.reconnect) {
      this.clearReconnectWait();
      this.armReconnectTimeout('reconnect timed out — peer did not complete re-authentication', reconnectTimeoutMs());
    }
    // Initiator offers, responder answers (for words the responder's PeerConnection was started above).
    this.launchPeer(peerId, initiator);
  }

  /**
   * Every PeerConnection bring-up goes through here. startPeer is async, and the call sites used to
   * `void` it, so a throw inside it became an unhandled rejection with nothing on screen — measured
   * 2026-10-11 with a joiner whose browser has WebRTC switched off: `new RTCPeerConnection` threw a
   * ReferenceError and BOTH sides sat on "Agreeing on keys…" until the server expired the room
   * (docs/test-runs/2026-10-11.md). A failed bring-up now fails the pairing, visibly, through the
   * method's own teardown.
   */
  private launchPeer(peerId: string, initiator: boolean): void {
    const attempt = this.attempt;
    this.startPeer(peerId, initiator).catch((err: unknown) => {
      if (this.pairingIsStill(attempt, peerId)) this.onPeerStartFailure(err);
    });
  }

  /** Is the pairing a step was started for still the one in progress? Not after its peer left and the
   *  side went back to waiting, not after a `busy`, not after the session failed or was disposed, and
   *  not once another pairing has begun — with the same peer or another. */
  private pairingIsStill(attempt: number, peerId: string): boolean {
    return attempt === this.attempt && this.peerId === peerId && !this.ended;
  }

  private onPeerStartFailure(err: unknown): void {
    const reason = webrtcAvailable() ? `could not start the connection (${errText(err)})` : WEBRTC_UNAVAILABLE_REASON;
    this.dispatch(devActions.appendLog(`startPeer failed: ${errText(err)}`));
    this.failPairing(reason);
  }

  /**
   * The PeerConnection refused the peer's description, or the certificate DTLS accepted is not the
   * one it named (core/webrtc/fingerprint.ts). The description came through the untrusted server, so
   * the pairing fails closed, through the method's own teardown, with the reason FailedScreen shows
   * as "compromised". Before authentication by construction: the channel is never handed over after
   * this. Once `established` nothing reports it any more — a description is taken once.
   */
  private onPeerTampered(reason: string): void {
    if (this.established) return;
    this.dispatch(devActions.appendLog(`webrtc: ${reason}`));
    // Through the invite's LINK this ends the invite (README § Invite): only the link's holder and
    // the server know its 128-bit token. By the WORD — a public word anyone can try — it is one more
    // counted attempt, or one stranger could destroy somebody else's invite with a single guess.
    if (this.invite?.engaged && this.method === 'link') {
      this.failInviteForGood(reason);
      return;
    }
    this.failPairing(reason);
  }

  /** Fail the pairing in progress through the teardown of its method. */
  private failPairing(reason: string): void {
    if (this.method === 'words') this.onWordsPairingFailure(reason);
    else if (this.method === 'link' || this.method === 'qr') this.failLink(reason);
    else if (this.reconnect) this.failReconnect(reason);
    else if (this.sas) this.failSas(reason);
    else this.fail(new Error(reason));
  }

  private onPeerLeft(peerId: string): void {
    // Always drop the leaver from the roster (and clear a stale "busy" notice naming it). A peer we
    // are NOT paired with leaving the lobby must update the roster but otherwise not disturb us.
    this.members.delete(peerId);
    this.dispatch(connectionActions.rosterRemove({ peerId }));
    if (this.ended || peerId !== this.peerId) return;
    if (import.meta.env.DEV) console.debug('[session] peer left', peerId);
    // words: a peer that drops while the rendezvous is still the liveness authority (BEFORE the
    // DataChannel transport is up) aborts this pairing attempt (counts on A; a clean leave-and-fail
    // on B). Once the channel is open the DataChannel/ICE are the sole liveness signal — a
    // `peer-left` then is the benign post-connect socket close (ours or the peer's; the two sides
    // can connect-then-close a hair apart), and a REAL abort after channel-open is still counted by
    // onChannelClose. So we gate on peerLeftAbortsPairing, NOT a bare `!established` — this keeps the
    // anti-bruteforce window intact (every actual guess is counted by the confirmation-mismatch /
    // channel-close paths regardless) while not failing a peer that has, in fact, connected.
    if (this.method === 'words' && peerLeftAbortsPairing(this.established, this.channelOpen)) {
      // In a retried pairing there is no guess left to count (it reuses the CPace key), so a peer
      // that gives up on the path first reads as that — see peerLeftWhileDirectAttempt.
      if (this.relayRetry?.active && this.peerLeftWhileDirectAttempt()) this.failDirectAfterPeerLeft();
      else this.onWordsPairingFailure('peer left during pairing');
    }
    // link/qr: same gate — a peer dropping before the transport is up aborts this single-use attempt
    // (no bytes); a post-channel-open `peer-left` is the benign post-connect close and is ignored.
    if ((this.method === 'link' || this.method === 'qr') && peerLeftAbortsPairing(this.established, this.channelOpen)) {
      // An invite's guest that leaves before any transport has ended its attempt, whatever ICE was
      // doing: the invite waits again (counted) rather than ending on a relay retry offered to nobody.
      if (this.invite?.engaged) this.onInviteAttemptFailure('peer left during pairing', /* peerGone */ true);
      else if (this.peerLeftWhileDirectAttempt()) this.failDirectAfterPeerLeft();
      else this.failLink('peer left during pairing');
    }
    // reconnect: a peer dropping mid-re-auth is a hard stop (no bytes). Gated by
    // peerLeftAbortsPairing for the SAME reason as words/link/SAS: a settled reconnect closes its own
    // socket, so the peer observes a `peer-left` the instant WE settle — and the two sides settle
    // independently, so a bare `!established` here would let that benign close tear down a pair whose
    // channel is already up. After channel-open the DataChannel/ICE are the liveness authority, and
    // a REAL abort there is caught by onChannelClose.
    if (this.reconnect && peerLeftAbortsPairing(this.established, this.channelOpen)) {
      if (this.peerLeftWhileDirectAttempt()) this.failDirectAfterPeerLeft();
      else this.resumeReconnectWait('the peer left');
    }
    // room + SAS: SAME gate as words and link/qr. A peer dropping before the DataChannel transport
    // is up aborts the pairing (e.g. the other side rejected the SAS and tore down before the channel
    // opened). Once the channel is open the DataChannel/ICE are the sole liveness authority — a
    // `peer-left` then is the benign post-connect socket close (room/SAS now ALSO closes its own
    // socket per-pair on `connected`, see closeSignalingAfterConnect), and the two sides can
    // connect-then-close a hair apart (cross-channel race: a signaling `peer-left` racing the
    // DataChannel sas-confirm). A REAL abort after channel-open tears the channel down and is caught
    // by onChannelClose instead. SAS has no online-guessing budget (unlike words/CPace), so gating on
    // peerLeftAbortsPairing — not a bare `!established` — weakens nothing; it only stops the race from
    // tearing down a pair where both humans already confirmed the SAS.
    if (this.sas && peerLeftAbortsPairing(this.established, this.channelOpen)) {
      if (this.peerLeftWhileDirectAttempt()) this.failDirectAfterPeerLeft();
      else this.failSas('peer left during SAS pairing');
    }
  }

  /**
   * A pre-transport `peer-left` while OUR PeerConnection is still trying, in Max privacy, is almost
   * always the peer giving up on a direct path that could not be built: in a Max ↔ Reliable pair across
   * two NATs both sides' ICE times out ~15 s after `connecting`, and whichever fails first closes its
   * socket — when that is the peer, its `peer-left` reaches us a moment before our own `failed`, and the
   * session used to end as "peer left during pairing" instead of the one actionable line, "Switch to
   * Reliable" (README § C3, 2026-10-02: the hint showed or not depending on who lost the race). The
   * outcome is the same either way — fail closed, no bytes; only the copy was wrong. So with a
   * PeerConnection in flight and no transport yet, in Max privacy, the peer-left ends through
   * failDirect, i.e. the DIRECT_FAIL_REASON the FailedScreen renders its hint off.
   *
   * Words is excluded on purpose: its peer-left branch is a counted guess attempt with its own retry
   * copy (onWordsPairingFailure), and that budget must not change shape. The one edge this misreads is a
   * peer that leaves in the few milliseconds between ICE connecting and the relay gate passing (the
   * channel not yet `open`): measured 0–1 ms on every engine (§ Max-privacy strict model), and the
   * alternative — the bare "peer left" — is no truer about a peer that has vanished.
   */
  private peerLeftWhileDirectAttempt(): boolean {
    // "In flight" means ICE actually ran: a remote description arrived (the fingerprint parses). A
    // PeerConnection that only ever sent an offer into the void — a reconnect pairing against a ghost
    // socket, say — was never a direct attempt that failed.
    // The same holds for a retried pairing in Reliable: both ICE agents give up at about the same
    // moment, whichever does first closes the retry socket (failDirect), and the other side would
    // read "peer left" where the truth is "no path" — but only where a relay was in hand: without one
    // the retry ran direct-only, and "not even through the relay" would name something that was not there.
    const retriedWithRelay = this.relayRetry?.active === true && (this.turnCreds?.urls.length ?? 0) > 0;
    return (
      (this.privacyMode === 'max' || retriedWithRelay) &&
      this.peer !== null &&
      this.peer.remoteFingerprint() !== null &&
      !this.channelOpen &&
      !this.established
    );
  }

  private failDirectAfterPeerLeft(): void {
    const max = this.privacyMode === 'max';
    this.dispatch(
      devActions.appendLog(
        max
          ? 'peer left before any transport while our direct attempt was still running (Max privacy) — failing with the Reliable hint'
          : 'peer left the retry before any transport while our attempt was still running — failing as "no path"',
      ),
    );
    this.failDirect(max ? DIRECT_FAIL_REASON : NO_RELAY_PATH_REASON);
  }

  /**
   * Bring up the PeerConnection for this pairing. Reliable mode fetches coturn creds FIRST (so the
   * TURN relay is in `iceServers` from the very start of ICE gathering — never added mid-negotiation);
   * Max-privacy resolves instantly and requests no relay credentials. The privacy mode is read here, at
   * pairing start, which is why a mid-session toggle only affects the NEXT connection. async + voided
   * at the call sites; each call site is the last statement of its branch, so the one-microtask defer
   * (and the Reliable round-trip) reorders nothing.
   */
  private async startPeer(peerId: string, initiator: boolean): Promise<void> {
    const attempt = this.attempt;
    await this.ensureTurnReady();
    // The pairing can be over by the time the credentials are back. Building the connection anyway
    // left a stale `this.peer` behind: a words creator back at its words then ignored every later
    // joiner (onPeerJoined), a lobby member answered `busy` to everyone (onPairRequest), a failed
    // session held an open connection, and a disposed controller carried one into its next session.
    if (!this.pairingIsStill(attempt, peerId)) return;
    const iceServers = this.iceServers();
    this.publishIceConfig();
    // As with the socket (openSignaling): a connection this session has let go reports nothing to it.
    const pc: PeerConnection = new PeerConnection(
      {
        onSignal: (data) => this.peer === pc && this.signaling?.send(peerId, data),
        onOpen: () => this.peer === pc && void this.onChannelOpen(),
        onClose: (why) => this.peer === pc && this.onChannelClose(why),
        onMessage: (data) => this.peer === pc && this.onPeerMessage(data),
        onIceFailed: () => this.peer === pc && this.onIceFailed(),
        onInterrupted: (interrupted) => this.peer === pc && this.onPeerInterrupted(interrupted),
        onTampered: (reason) => this.peer === pc && this.onPeerTampered(reason),
      },
      {
        iceServers,
        // STRICT model: in Max-privacy drop the peer's relay candidates so we are never relayed; an ICE
        // failure then fails terminally (onIceFailed) with a hint to switch to Reliable.
        filterRelay: this.privacyMode === 'max',
        forceIceFail: forceIceFailEnabled(),
        forceRelayedPath: forceRelayPathEnabled(),
        gateDelayMs: gateDelayMs(),
      },
    );
    this.peer = pc;
    pc.start(initiator);
    // Replay any WebRTC signals that arrived before this PC existed (e.g. the peer's offer reached a
    // Reliable answerer while it was still fetching TURN creds). The queue is normally empty (signals
    // hit handleSignal directly once the PC is up); it is non-empty only in the pre-PC race window.
    this.flushPendingPeerSignals();
  }

  /** The iceServers for THIS pairing, from the privacy mode + configured STUN + (Reliable) fetched
   *  TURN creds. Max-privacy ⇒ STUN-only (or none); Reliable ⇒ STUN + TURN when a relay is configured. */
  private iceServers(): RTCIceServer[] {
    return buildIceServers({ mode: this.privacyMode, stunUrls: configuredStunUrls(), turn: this.turnCreds });
  }

  /**
   * Reliable mode only: fetch this session's short-lived coturn credentials BEFORE the PeerConnection
   * is created (so TURN is present from the first ICE candidate, not bolted on later). Memoized per
   * session (one request even if several startPeer calls race), and never throws — a failed/absent
   * relay resolves to NO_TURN (empty urls), which iceServers() treats as direct-only. Max-privacy is a
   * no-op: it NEVER requests creds, so nothing is ever allocated on the relay.
   */
  private ensureTurnReady(): Promise<void> {
    // Max-privacy never requests creds (strict — stay direct-only, never relay).
    if (this.privacyMode !== 'reliable') return Promise.resolve();
    if (this.turnCreds) return Promise.resolve(); // already have this session's creds
    if (!this.turnFetch) {
      const client = this.signaling;
      this.turnFetch = (async () => {
        const creds = (await client?.requestTurnCredentials()) ?? NO_TURN;
        // Credentials belong to the socket that minted them and to a session that is still running:
        // a reply that outlives either sets nothing and says nothing (it used to put "no relay" on a
        // failure screen it had nothing to do with).
        if (this.signaling !== client || this.ended) return;
        this.turnCreds = creds;
        this.dispatch(
          devActions.appendLog(
            creds.urls.length > 0
              ? `turn: relay available (${creds.urls.length} url${creds.urls.length > 1 ? 's' : ''})`
              : 'turn: relay unavailable — staying direct-only',
          ),
        );
        // The line above is the DEV diagnostics strip, which is tree-shaken out of production — so on
        // the live site the one fact a Reliable user needs (the fallback they picked this mode FOR is
        // not there) was invisible, and a failure that followed read as ordinary bad luck. Project it
        // into real connection state so FailedScreen can name the cause. Empty `urls` is the only
        // signal we have: an undeployed relay, a secret that drifted from coturn's, and a fetch that
        // timed out at 5 s all arrive here identically as NO_TURN.
        if (creds.urls.length === 0) this.dispatch(connectionActions.relayUnavailable());
      })();
    }
    return this.turnFetch;
  }

  /** Publish (DEV diagnostics) the ICE config the PeerConnection was just built with: the privacy
   *  mode, whether a relay was added, and the TURN creds it carried — the e2e reads this to confirm
   *  Reliable assembled a correct TURN entry and Max-privacy added none. Mirrors iceServers()'s logic. */
  private publishIceConfig(): void {
    // A relay is in the config only in Reliable mode, and only when the server actually returned relay
    // urls. Max-privacy is STRICT — it never relays, so it never carries a TURN entry.
    const relay = this.privacyMode === 'reliable' && !!this.turnCreds && this.turnCreds.urls.length > 0;
    this.dispatch(
      devActions.setIceConfig({
        mode: this.privacyMode,
        relay,
        urls: relay ? this.turnCreds!.urls : [],
        username: relay ? this.turnCreds!.username : '',
        credential: relay ? this.turnCreds!.credential : '',
      }),
    );
  }

  // ===========================================================================
  // STEP 6d — Max-privacy STRICT model. Max-privacy NEVER relays: the PeerConnection drops the peer's
  // relay candidates (filterRelay, always on in Max-privacy) and never requests local TURN, so no
  // relay path can ever form. A direct connection that cannot come up is therefore TERMINAL — we fail
  // (→ existing `failed` state, no new FSM state), never silently relayed. The way on is the failure
  // screen's "Retry with relay": the pairing continues on a NEW connection in Reliable once BOTH users
  // tap it (retryWithRelay) — nothing else moves a Max-privacy side. The relay path exists ONLY in
  // Reliable mode (STUN + TURN, where the filter is off). See core/relax.ts for the candidate filter.
  // ===========================================================================

  /**
   * PeerConnection reported ICE could NOT connect — only reachable in Max-privacy (the filter is on,
   * see PeerConnection.onIceFailure), so we never requested TURN and dropped the peer's relay
   * candidates: no relay path could ever have formed. STRICT model — this is terminal: fail with a
   * switch-to-Reliable hint (the FailedScreen renders the hint off this reason). Once established it is
   * no longer "couldn't connect directly" but a live channel dying, handled like every other loss.
   */
  private onIceFailed(): void {
    if (this.established) {
      this.onConnectionLost('ICE failed');
      return;
    }
    this.dispatch(devActions.appendLog('ice: direct connection failed (Max privacy) — failing'));
    this.failDirect(DIRECT_FAIL_REASON);
  }

  /**
   * An authenticated channel died — the one outcome for every signal that reports it (DataChannel
   * close, connection closed, ICE failed, the interrupt backstop). Until 2026-09-27 none of them had a
   * branch after `established`, so both screens went on saying "Secure channel open" / "Sending 46 %"
   * to a peer that was gone (README § F2, F3, the Android save-dialog death).
   *
   * Fails whatever was in flight so its row says what became of the file, drops the PeerConnection,
   * and lands on the FailedScreen's "connection lost" variant: `connected → failed`, no new state.
   * The transfer projection is deliberately LEFT in the store — the failure screen shows the last
   * file's outcome, which after a loss is the one thing the user still needs to know. One-shot: the
   * first signal wins, `peer` is null after it.
   */
  private onConnectionLost(why: string): void {
    if (!this.established || !this.peer) return;
    this.dispatch(devActions.appendLog(`p2p: connection lost after connect — ${why}`));
    this.clearInterruptTimer();
    this.sender?.fail(TRANSFER_LOST_REASON);
    this.receiver?.fail(TRANSFER_LOST_REASON);
    this.sender = null;
    this.receiver = null;
    if (this.pendingOffer) {
      // Still waiting for Accept, or with the save picker open over it: nothing was written and
      // nothing will arrive. acceptIncoming finds the offer gone and discards what the picker returns.
      this.pendingOffer = null;
      this.dispatch(transferActions.failed({ reason: TRANSFER_LOST_REASON }));
    }
    this.clearPathAttest();
    this.peer.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.fail(new Error(`${CONNECTION_LOST_PREFIX}: ${why}`));
  }

  /**
   * The connection went `disconnected` (true) or came back (false). This ends nothing — it may well
   * come back, and SCTP resumes where it stopped — it tells the transfer screen that the progress it
   * shows is not live, and arms the backstop for an engine that never reports `failed`. Before
   * authentication the pairing deadlines already bound a stall, so it is ignored there.
   */
  private onPeerInterrupted(interrupted: boolean): void {
    if (!this.established || !this.peer) return;
    this.clearInterruptTimer();
    this.dispatch(connectionActions.interrupted(interrupted));
    this.dispatch(devActions.appendLog(interrupted ? 'p2p: connection interrupted' : 'p2p: connection back'));
    if (interrupted) {
      this.interruptTimer = setTimeout(() => {
        this.interruptTimer = null;
        this.onConnectionLost(`no response for ${INTERRUPT_GRACE_MS / 1000} s`);
      }, INTERRUPT_GRACE_MS);
    }
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer != null) clearTimeout(this.interruptTimer);
    this.interruptTimer = null;
  }

  /**
   * Terminal Max-privacy direct-connection failure: mark every per-method one-shot settled so their
   * own teardown paths can't also fire, then close the PeerConnection + fail (pairing → failed).
   * Method-agnostic. The reason carries the stable DIRECT_FAIL_REASON marker the FailedScreen keys its
   * switch-to-Reliable hint off.
   *
   * We DELIBERATELY do NOT close the signaling socket here (we leave that to dispose()). In Max-privacy
   * BOTH peers' ICE fails independently (each side's own connectivity check times out — they did not
   * "leave"); closing signaling would emit a spurious `peer-left` that the OTHER side's words/SAS
   * retry logic would misread as a guess attempt and bounce back to the lobby BEFORE its own ICE
   * failure fires. Leaving signaling up lets each side reach `failed` on its own timeout — matching a
   * real NAT failure, where the socket stays connected throughout. Closing only the (local, invisible
   * to the peer) PeerConnection also suppresses our own onClose, so no local words/SAS retry fires.
   */
  private failDirect(reason: string): void {
    const canRetry = this.armRelayRetry(); // reads the fingerprints — before the PeerConnection closes
    this.attemptResolved = true; // words: don't let a later signal count this as a guess attempt
    this.linkSettled = true; // link/qr: close the teardown guard
    if (this.sas) {
      this.sas.settled = true;
      if (this.sas.timer != null) clearTimeout(this.sas.timer);
      this.sas.timer = null;
    }
    if (this.reconnect) {
      this.reconnect.settled = true;
      if (this.reconnect.timer != null) clearTimeout(this.reconnect.timer);
      this.reconnect.timer = null;
    }
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    if (this.relayRetry?.active) {
      // The retry itself found no path, and there is no second one: nothing is left to wait for on
      // this socket (fail() drops the secret). The peer's own ICE is failing at this moment; should
      // our close reach it first, it still reads "no path" — peerLeftWhileDirectAttempt.
      this.signaling?.close();
    }
    this.fail(new Error(reason));
    if (canRetry) this.dispatch(connectionActions.relayRetryOffered());
  }

  /**
   * Can this pairing, failing now for want of a path, continue through the relay? It can when the
   * method still holds what authenticates a second transport — the link secret, the CPace key, a SAS
   * to run again, the pin — and the two sides have somewhere to meet: the rendezvous derived from the
   * failed attempt's two fingerprints (core/relayRetry.ts). A reconnect uses it too, not its own
   * bucket rendezvous: the peer's failed socket still sits in that room, and a side arriving there
   * would pair with it, and ask for a relay, before the peer has tapped. Once per pairing: a retry
   * that fails is terminal. Arms nothing on the wire — the retry starts only from this side's own tap
   * (retryWithRelay).
   */
  private armRelayRetry(): boolean {
    if (this.relayRetry || this.established) return false;
    const holdsAuth =
      this.method === 'words'
        ? this.sessionKey !== null
        : this.method === 'link' || this.method === 'qr'
          ? this.linkSecret !== null
          : this.reconnect !== null || this.sas !== null;
    const token = relayRetryToken(this.peer?.localFingerprint() ?? null, this.peer?.remoteFingerprint() ?? null);
    if (!holdsAuth || !token) return false;
    this.relayRetry = { token, active: false, waitTimer: null };
    return true;
  }

  /** The peer's `relay-retry` frame. Untrusted, so it only feeds the failure screen's "your peer is
   *  waiting" line: it never starts a retry, never requests credentials, and is idempotent. */
  private onPeerAsksRelay(): void {
    if (this.established || this.relayRetry?.active || this.peerAsksRelay) return;
    this.peerAsksRelay = true;
    this.dispatch(devActions.appendLog('relay retry: the peer asks to continue through the relay'));
    this.dispatch(connectionActions.peerAskedRelay());
  }

  private clearRelayRetryWait(): void {
    if (this.relayRetry?.waitTimer != null) clearTimeout(this.relayRetry.waitTimer);
    if (this.relayRetry) this.relayRetry.waitTimer = null;
  }

  /** Alone at the retry rendezvous until the wait ran out, or the server closed the room under us. */
  private failRelayRetryNoShow(): void {
    if (!this.relayRetry?.active || this.peerId || this.established) return;
    this.clearRelayRetryWait();
    this.dispatch(devActions.appendLog('relay retry: nobody came to the retry rendezvous'));
    this.signaling?.close();
    this.fail(new Error(RELAY_RETRY_NO_SHOW_REASON));
  }

  /**
   * A FAILED session still has its socket where the failure left it open (failDirect), and takes two
   * things from it. The peer's `relay-retry` notice, while a retry is offered — a line of copy. And a
   * lobby member's pick, answered with `busy` so that member is not left waiting for a peer that is
   * gone. Everything else is dropped: `busy` and `pair-request` from the failed pairing's own peer used
   * to walk a failed lobby session back into a new pairing, with nobody having tapped anything.
   */
  private onSignalAfterFailure(from: string, data: unknown): void {
    if (from === this.peerId) {
      if (this.relayRetry && relayRetrySignalSchema.safeParse(data).success) this.onPeerAsksRelay();
      return;
    }
    const lobby = lobbySignalSchema.safeParse(data);
    if (this.sas && lobby.success && lobby.data.kind === 'pair-request') this.sendLobby(from, { kind: 'busy' });
  }

  private onSignal(from: string, data: unknown): void {
    if (this.ended) {
      this.onSignalAfterFailure(from, data);
      return;
    }
    // Mesh-lobby pairing control (room method) is handled BEFORE the 1:1 gate, because a pick can
    // come from a peer we are not yet paired with (pair-request), or report that a peer we picked is
    // busy. Validated (the relay is UNTRUSTED) before use.
    const lobby = lobbySignalSchema.safeParse(data);
    if (lobby.success) {
      this.onLobbySignal(from, lobby.data);
      return;
    }
    if (from !== this.peerId) return; // 1:1 — ignore SDP/cpace/sas from anyone we're not pairing with
    if (relayRetrySignalSchema.safeParse(data).success) {
      this.onPeerAsksRelay();
      return;
    }
    // The words method multiplexes CPace onto the signaling channel (kind:'cpace'); everything
    // else is WebRTC SDP/ICE for the PeerConnection. Validate (the relay is UNTRUSTED) and route.
    const cpace = cpaceFrameSchema.safeParse(data);
    if (cpace.success) {
      this.onCpaceMessage(cpace.data);
      return;
    }
    // room method: the SAS commit/reveal is multiplexed onto signaling too (kind:'sas-*').
    const sas = sasSignalSchema.safeParse(data);
    if (sas.success) {
      this.onSasSignal(sas.data);
      return;
    }
    // WebRTC tail (offer / answer / ICE). Past the `from !== this.peerId` gate above, this signal is
    // from our ACTIVE pairing. If the PeerConnection exists, hand it straight over. If not, the PC is
    // still being built — e.g. a Reliable answerer awaiting coturn creds (ensureTurnReady) when the
    // peer's offer arrives — so BUFFER it and replay once startPeer builds the PC, rather than dropping
    // it on a null peer. Shared fix for the mixed-privacy room deadlock AND the latent link/qr race;
    // words is unaffected (its offer is serialized behind the CPace gate, so the PC is already up).
    if (this.peer) {
      void this.peer.handleSignal(data);
    } else {
      this.pendingPeerSignals.push(data);
    }
  }

  /**
   * Replay the WebRTC signals buffered while `this.peer` was null (see onSignal / pendingPeerSignals)
   * into the freshly-built PeerConnection, in arrival order. setRemoteDescription does not depend on
   * iceServers, and our OWN candidates come from this already-built PC (creds included in Reliable), so
   * the "TURN in iceServers from the first candidate" invariant is untouched. Snapshot-then-clear so a
   * replay that synchronously re-enters (e.g. an answer being emitted) can't see a half-drained queue.
   */
  private flushPendingPeerSignals(): void {
    if (!this.peer || this.pendingPeerSignals.length === 0) return;
    const queued = this.pendingPeerSignals.splice(0);
    for (const data of queued) void this.peer.handleSignal(data);
  }

  /** Drop any buffered pre-PC WebRTC signals. Called on every teardown / reset / retry so a stale
   *  offer/ICE from a finished attempt can never be replayed into the NEXT attempt's PeerConnection. */
  private clearPendingPeerSignals(): void {
    this.pendingPeerSignals.length = 0;
  }

  /** Relay a CPace frame to the peer through the (untrusted) signaling server. */
  private sendCpace(frame: { kind: 'cpace'; sid?: string; msg: string }): void {
    if (this.peerId) this.signaling?.send(this.peerId, frame);
  }

  /** A (initiator): pick a fresh public sid, derive our CPace point, send it (with the sid). */
  private beginCpaceAsInitiator(): void {
    if (!this.prs) {
      this.fail(new Error('words session has no password'));
      return;
    }
    if (!this.holdsExactlyOneSecret()) {
      this.onWordsPairingFailure('CPace: this attempt holds more than one secret — refusing');
      return;
    }
    try {
      const sid = crypto.getRandomValues(new Uint8Array(CPACE_SID_BYTES));
      const { state, msg } = cpaceInit(this.prs, sid, { role: 'initiator' });
      this.cpaceState = state;
      this.sendCpace({ kind: 'cpace', sid: bytesToHex(sid), msg: bytesToHex(msg) });
    } catch (err) {
      this.onWordsPairingFailure(errText(err));
    }
  }

  /**
   * Handle a CPace frame. Responder (B) derives its point from A's public sid, computes the
   * ISK and replies; initiator (A) finishes to the ISK on B's reply and THEN starts WebRTC.
   *
   * A malformed / low-order peer point (active tampering) aborts here. A merely WRONG password
   * does NOT throw — both sides derive unrelated ISKs and the mismatch surfaces at
   * key-confirmation, never as file data.
   */
  private onCpaceMessage(frame: { kind: 'cpace'; sid?: string; msg: string }): void {
    if (this.method !== 'words' || !this.prs) return;
    if (this.sessionKey) return; // CPace already finished — ignore stray / replayed frames
    try {
      const peerMsg = hexToBytes(frame.msg);
      if (this.role === 'responder') {
        if (this.cpaceState) return; // already responded once
        if (!this.holdsExactlyOneSecret()) throw new Error('CPace: this attempt holds more than one secret — refusing');
        if (!frame.sid) throw new Error('CPace: responder received no sid from the initiator');
        const sid = hexToBytes(frame.sid);
        const { state, msg } = cpaceInit(this.prs, sid, { role: 'responder' });
        this.cpaceState = state;
        this.sessionKey = cpaceFinish(state, peerMsg);
        this.sendCpace({ kind: 'cpace', msg: bytesToHex(msg) });
      } else {
        if (!this.cpaceState) return; // not initialised yet
        this.sessionKey = cpaceFinish(this.cpaceState, peerMsg);
        // ISK in hand → now bring up WebRTC as the initiator (offer/answer/ICE → DTLS).
        this.launchPeer(this.peerId!, /* initiator */ true);
      }
    } catch (err) {
      // A malformed / low-order peer point (active tampering) or a broken cpace frame aborts the
      // attempt here. A wrong password does NOT throw — it surfaces at key-confirmation instead.
      this.onWordsPairingFailure(errText(err));
    }
  }

  private async onChannelOpen(): Promise<void> {
    // The DataChannel transport is up: from here the DataChannel + ICE are the sole liveness signal,
    // so a signaling `peer-left` no longer aborts the pairing (see onPeerLeft). Set for every method
    // (it only GATES the 1:1 words/link/qr peer-left branches).
    this.channelOpen = true;
    // reconnect: the DTLS fingerprints are known → derive the role from them and start the
    // hello → proof → ok re-auth over the DataChannel. No SAS runs underneath.
    if (this.reconnect) {
      const local = this.peer?.localFingerprint() ?? null;
      const remote = this.peer?.remoteFingerprint() ?? null;
      if (import.meta.env.DEV) console.debug('[session] DTLS fingerprints — local:', local, '| remote:', remote);
      this.dispatch(devActions.setFingerprints({ local, remote }));
      this.onReconnectChannelOpen(local, remote);
      return;
    }
    // room + SAS: the channel coming up means the DTLS fingerprints are now known (local SDP +
    // RECEIVED SDP both set). Feed them into the SAS computation — these are the SAME fingerprints
    // DTLS validates against. Status stays `pairing` until the SAS words are ready (→ awaitingSas);
    // this is NOT yet `connected` (that waits for the mutual human confirmation).
    if (this.sas) {
      const local = this.peer?.localFingerprint() ?? null;
      const remote = this.peer?.remoteFingerprint() ?? null;
      if (import.meta.env.DEV) console.debug('[session] DTLS fingerprints — local:', local, '| remote:', remote);
      this.dispatch(devActions.setFingerprints({ local, remote }));
      // SAS commit-reveal runs in parallel.
      this.onSasFingerprints(local, remote);
      return;
    }

    // DataChannel is open: transport is up. Now key-confirmation (channel binding).
    this.dispatch(connectionActions.confirmStarted());
    const local = this.peer?.localFingerprint() ?? null;
    const remote = this.peer?.remoteFingerprint() ?? null;
    if (import.meta.env.DEV) console.debug('[session] DTLS fingerprints — local:', local, '| remote:', remote);
    this.dispatch(devActions.setFingerprints({ local, remote }));

    if (this.sessionKey) {
      // words method: MAC the negotiated DTLS fingerprints under the CPace ISK and exchange
      // tags. Match ⇒ authenticated `connected`; mismatch (wrong words / MITM) ⇒ failed, no
      // byte. These control messages are NOT file bytes, so the "connected-only" file
      // invariant is intact (sendFiles still gates on `established`, set only on a match).
      this.runKeyConfirmation(local, remote);
      return;
    }

    if (this.linkSecret) {
      // link/qr method: SAME channel-bound key-confirmation as words, but the IKM is the
      // high-entropy URL-fragment secret S (LINK domain), not a CPace ISK. Match ⇒ authenticated
      // `connected`; no S / wrong S / MITM with different certs ⇒ mismatch ⇒ failed, no byte.
      this.runKeyConfirmation(local, remote);
      return;
    }

    // Every reachable method is handled above: room/SAS returns early, words has a sessionKey,
    // link/qr a linkSecret. Falling through used to mean the step-1 transport-only room, which set
    // `established` with NO authentication whatsoever — dead in the UI but a live method on a shipped
    // class, one call site away from a total bypass of the gate (2026-09-12 audit). The step-1 entry
    // points are gone; reaching here now means a wiring bug, so FAIL CLOSED rather than trust a peer
    // nothing authenticated.
    this.fail(new Error('no authentication path for this session — refusing to connect'));
  }

  /**
   * Exactly one of the two 1:1 secrets is in the working fields of this attempt: the words' (the
   * password, or the CPace key made of it) or the link secret. Each path holds only its own; an
   * invite holds both, in reserve, and `via` puts one of them to work (onInviteArrival). Should both
   * ever be there, confirmSecret and confirmDomain would pick between them by precedence, not by the
   * path the attempt is on — so an attempt that holds both, or neither, fails instead.
   */
  private holdsExactlyOneSecret(): boolean {
    const words = this.prs !== null || this.sessionKey !== null;
    const link = this.linkSecret !== null;
    return words !== link;
  }

  /** The shared secret the key-confirmation MACs the DTLS fingerprints under: the CPace ISK for
   *  words, or the URL-fragment secret S for link/qr. Null off both confirmation paths. */
  private confirmSecret(): Uint8Array | null {
    return this.sessionKey ?? this.linkSecret;
  }

  /** Domain separation for the confirmation: link/qr use their own HKDF info + tag label so an
   *  S-derived tag can never be confused with an ISK-derived one; words use the CPace default. */
  private confirmDomain(): ConfirmationDomain {
    return this.linkSecret ? LINK_CONFIRM_DOMAIN : CPACE_CONFIRM_DOMAIN;
  }

  /**
   * Produce our confirmation tag over (secret, localFp, remoteFp, ourRole) under this method's
   * domain, send it to the peer, and verify the peer's tag. The two sides hold the same
   * fingerprint pair (labelled local/remote oppositely) — keyConfirmation canonicalises the order
   * — so a shared secret + an honest channel ⇒ both tags verify ⇒ authenticated `connected`. A
   * wrong/absent secret (wrong words / wrong S) yields divergent confirmation keys, and a MITM
   * with different certs yields divergent fingerprints ⇒ verification fails ⇒ `failed`, torn down.
   * Shared by the words (CPace ISK) and link/qr (URL-fragment S) paths.
   */
  private runKeyConfirmation(local: string | null, remote: string | null): void {
    if (!this.holdsExactlyOneSecret()) {
      this.onConfirmFailure('key-confirmation: this attempt does not hold exactly one secret — refusing');
      return;
    }
    const secret = this.confirmSecret();
    if (!secret || !this.role || !local || !remote) {
      this.onConfirmFailure('key-confirmation: missing session key or DTLS fingerprints');
      return;
    }
    this.confirmFps = { local, remote };
    // The wait for the peer's tag is bounded: the deadline beginPairing armed for this attempt is still
    // running (this call is then a no-op), so a peer that opens the channel and goes silent cannot
    // leave us in `confirming` until the untrusted server's room TTL rescues us.
    this.armConfirmTimeout();
    const tag = makeConfirmation(secret, local, remote, this.role, this.confirmDomain());
    const attempt = this.attempt;
    const peerId = this.peerId;
    void this.peer
      ?.send(JSON.stringify({ kind: 'confirm', role: this.role, tag: bytesToHex(tag) }))
      .catch((err) => {
        // A send that fails late belongs to the attempt that made it, not to the one after it.
        if (peerId && this.pairingIsStill(attempt, peerId)) {
          this.onConfirmFailure(`key-confirmation: failed to send tag (${errText(err)})`);
        }
      });
    this.tryVerifyConfirmation(); // the peer's tag may already be waiting (order-independent)
  }

  /** Verify the peer's tag once BOTH our fingerprints and the peer's tag are known. One-shot. */
  private tryVerifyConfirmation(): void {
    if (this.confirmSettled) return;
    const secret = this.confirmSecret();
    if (!secret || !this.role || !this.confirmFps || !this.peerConfirmTag) return;
    // Reflection defense: verify under the role we EXPECT the peer to hold (the opposite of
    // ours), never a role claimed on the wire — an echoed copy of our own tag fails here.
    const peerRole: ConfirmationRole = this.role === 'initiator' ? 'responder' : 'initiator';
    const ok = verifyConfirmation(
      secret,
      this.confirmFps.local,
      this.confirmFps.remote,
      peerRole,
      this.peerConfirmTag,
      this.confirmDomain(),
    );
    this.confirmSettled = true;
    this.clearConfirmTimeout();
    if (ok) {
      this.attemptResolved = true; // success — no later signal should count as a failure (words)
      this.linkSettled = true; // success — link/qr teardown guards are now closed
      this.established = true;
      this.dispatch(connectionActions.connectionEstablished());
      this.startPathAttestation(); // observe WHO is on the path — ADVISORY, gates nothing (core/pathAttest.ts)
      this.startEnrollment(); // TOFU enrollment over the now-authenticated channel (does NOT gate)
      this.hooks.onEstablished?.(); // the coordinator closes this page's other waits in this same call
      this.closeSignalingAfterConnect(); // 1:1: the signaling socket has no further job — close it
    } else {
      const reason =
        this.method === 'words'
          ? 'key-confirmation mismatch — wrong words or a man-in-the-middle'
          : 'key-confirmation mismatch — wrong or missing secret, or a man-in-the-middle';
      // Through the invite's LINK the secret cannot be mistyped: a mismatch has no honest cause, so
      // it ends the invite as compromised. A mismatch by the words stays a counted guess.
      if (this.invite?.engaged && this.method === 'link') this.failInviteForGood(reason);
      else this.onConfirmFailure(reason);
    }
  }

  /**
   * An attempt through the invite that ends it for good, as compromised — on the LINK path only: a
   * description refused by the one-fingerprint rule, or a key-confirmation mismatch. The attempt is
   * torn down, both names of the invite are destroyed before the socket closes (the coordinator then
   * closes the room, as for every terminal failure of the invite), and the failure reason is the one
   * FailedScreen shows as "This channel may be compromised". One-shot per attempt.
   */
  private failInviteForGood(reason: string): void {
    if (!this.invite?.engaged || this.attemptResolved) return;
    this.attemptResolved = true;
    this.linkSettled = true;
    this.dispatch(devActions.appendLog(`invite: ended for good — ${reason}`));
    this.teardownPeerOnly();
    this.signaling?.destroyRoom();
    this.signaling?.close();
    this.fail(new Error(reason));
  }

  /**
   * On an AUTHENTICATED `connected`, the 1:1 methods (words / link / qr) AND a connected room/SAS PAIR
   * close their own signaling socket. By that point signaling has no further job: ICE/SDP are
   * exchanged, key-confirmation (words/link/qr) or the SAS commit-reveal + sas-confirm (room) rode the
   * DataChannel, and TOFU enrollment rides the DataChannel too — so closing the socket costs the
   * session nothing while denying the UNTRUSTED server any knowledge of how long the P2P session
   * runs (it sees only the short pairing window, then we vanish). The live DataChannel + ICE remain
   * the sole liveness authority (see onPeerLeft / livenessGate), so neither this close nor the peer's
   * own equivalent close disturbs the transfer. Our own SignalingClient.close() sets its `closed`
   * flag, so it never calls back onSignalingClose — only the PEER observes a `peer-left`.
   *
   * PER-PAIR for the room LOBBY (no "seal room" step needed): a room is N independent 1:1 pairs over a
   * shared lobby socket, and re-pairing on the fly is not a thing — once two peers raise their 1:1
   * channel, that socket has no further job for them. Closing it is a plain WS close ONLY — there is
   * NO room-destroy / leave frame (SignalingClient.close() just closes the socket). The server then
   * runs peers.delete(self) + broadcasts a benign `peer-left` to the REMAINING lobby members
   * (signaling-server.js) — the room survives (it is deleted only when empty), and unrelated pairs are
   * untouched: their liveness is their own DataChannel/ICE, and a post-channel-open `peer-left` no
   * longer aborts them (the channelOpen gate in onPeerLeft, Part A — words/link/qr AND now SAS). The
   * other peer in OUR pair likewise observes our `peer-left`, also gated away by channelOpen.
   *
   * RECONNECT IS INCLUDED (since 2026-09-12). It used to be excluded while reconnect-in-lobby was
   * deferred, which left it as the ONE pairing that kept its socket open for the whole session — and
   * that is itself a signal: the untrusted server could read "this pair has met before" off the
   * behaviour alone, plus the session duration this close exists to hide. A reconnect pair is a 1:1
   * pair like any other and its re-auth (init/proof) rides the DataChannel, so once `settleReconnect`
   * runs the socket has no work left. The prerequisite landed with it: the reconnect `onPeerLeft`
   * branch now uses the same `peerLeftAbortsPairing` gate, so the `peer-left` our own close provokes
   * cannot abort the peer's side mid-settle.
   */
  private closeSignalingAfterConnect(): void {
    if (
      this.method !== 'words' &&
      this.method !== 'link' &&
      this.method !== 'qr' &&
      this.method !== 'room' &&
      this.method !== 'reconnect'
    )
      return;
    this.dispatch(devActions.appendLog('signaling: P2P connected — closing signaling socket (server learns no session duration)'));
    this.signaling?.close();
  }

  /** Route a key-confirmation failure to the right per-method teardown: the words retry/attempt
   *  counter, or the single-use link/qr hard stop. */
  private onConfirmFailure(reason: string): void {
    if (this.method === 'words') {
      this.onWordsPairingFailure(reason);
      return;
    }
    this.failLink(reason);
  }

  /** Hard stop on the link/qr path (wrong/absent secret, MITM, channel drop, send failure): tear
   *  down the channel + signaling and fail. No file byte ever crossed (we are not yet `connected`),
   *  and the link is single-use so there is no retry. Guarded one-shot so a mismatch and the
   *  ensuing channel-close don't double-fire. No-op off the link/qr methods. */
  private failLink(reason: string): void {
    if (this.invite?.engaged) {
      this.onInviteAttemptFailure(reason); // an invite waits again, like a words creator
      return;
    }
    if ((this.method !== 'link' && this.method !== 'qr') || this.linkSettled) return;
    this.linkSettled = true;
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.signaling?.close();
    this.fail(new Error(reason));
  }

  /**
   * A failed pairing attempt in the words method — confirmation mismatch, CPace/cpace-frame
   * abort, or the peer dropping mid-handshake. Counted at most ONCE per attempt (guarded), so
   * mismatch and the ensuing peer-left don't double-count.
   *
   * Creator (A): bounds online guessing of the 4 secret words. Each failure increments the
   * counter; BELOW the cap A tears down just this attempt and waits for the next joiner with the
   * SAME words (the attacker is guessing one fixed secret). At the cap A destroys the room
   * server-side (frees the word, evicts the joiner) and fails with reason 'attempts'.
   * Joiner (B): a single shot — leave the room (free A's slot) and fail.
   */
  private onWordsPairingFailure(reason: string): void {
    if (this.invite?.engaged) {
      this.onInviteAttemptFailure(reason); // one counter for the invite, whichever name was used
      return;
    }
    if (this.method !== 'words' || this.attemptResolved) return;
    this.attemptResolved = true;
    const peerId = this.peerId;
    this.teardownPeerOnly(); // close the channel — NO file byte ever crossed (not yet connected)

    if (!this.isCreator || this.relayRetry?.active) {
      // B leaves the room so A's 1:1 slot frees for the next attempt. A retried pairing ends here on
      // either side: its room is the retry rendezvous, not the words, so there is no next joiner.
      this.signaling?.close();
      this.fail(new Error(reason));
      return;
    }

    this.attemptCount += 1;
    this.dispatch(devActions.setPairingAttempts({ attempts: this.attemptCount, max: maxPairingAttempts() }));
    if (this.attemptCount >= maxPairingAttempts()) {
      this.signaling?.destroyRoom(); // invalidate the rendezvous: free the word, evict the joiner
      this.fail(new Error(ATTEMPTS_REASON));
      return;
    }
    // The seat is ours to free: a joiner that failed and keeps its socket open would otherwise hold
    // the 1:1 room until the TTL, and nobody else could make the next attempt.
    if (peerId) this.signaling?.kick(peerId);
    if (this.signalingGone) {
      // The socket went while this attempt no longer needed it. The next joiner would: nobody can
      // arrive in a room this side is no longer in, and no expiry would ever end the wait.
      this.fail(new Error(this.signalingGone));
      return;
    }
    // Below the cap: wait for the next joiner — same rendezvous, same secret words.
    this.waitingInRoom = true;
    this.dispatch(connectionActions.roomReady({ room: this.rendezvous!, credential: this.fullCredential() }));
  }

  /** Close the current pairing's live objects and clear per-attempt crypto state, KEEPING the
   *  words credential + signaling so A (creator) can accept the next joiner on a retry. */
  private teardownPeerOnly(): void {
    // A half-finished transfer belongs to the ATTEMPT, not the session: an offer left in place
    // would be re-rendered under the next (honest) pairing's verified badge, and a stale
    // pendingOffer silently blocks sendFiles forever. Clear both with the crypto state.
    this.pendingOffer = null;
    this.dispatch(transferActions.reset());
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals(); // a fresh joiner's offer must not see a stale one from this attempt
    this.peerId = null;
    this.peerAsksRelay = false; // it was that peer's; the store drops it with the next roomReady
    this.role = null;
    this.channelOpen = false; // next attempt's channel is not open yet
    this.cpaceState = null;
    this.sessionKey = null;
    this.confirmFps = null;
    this.peerConfirmTag = null;
    this.confirmSettled = false;
    this.clearConfirmTimeout();
    this.forgetAttemptFrames();
  }

  /**
   * What a peer put on the channel of a failed, never-authenticated attempt is that peer's, and goes
   * with it: a held `path-attest` would otherwise be replayed into the NEXT pairing and decide its
   * path verdict (the next peer's own frame then ignored), a held `enroll-*` would be replayed into
   * its enrollment. The attestation state goes too.
   */
  private forgetAttemptFrames(): void {
    this.clearPathAttest();
    this.pendingEnrollFrame = null;
  }

  /**
   * The credential to surface to the creator's OWN screen, or null if not yet known. For words it
   * is the full 5-word phrase (rendezvous + 4 secret) to read aloud; for link/qr it is a
   * single-element array holding the shareable link `<origin>/#<token>.<S>` (the secret lives in
   * the fragment and is shown only to the creator — it never reaches the server). Consistent with
   * how the words method surfaces its secret words to the creator for display.
   */
  private fullCredential(): string[] | null {
    if (this.method === 'link' || this.method === 'qr') {
      if (!this.rendezvous || !this.linkSecretEncoded) return null;
      const origin = (typeof window !== 'undefined' && window.location?.origin) || '';
      return [buildLinkUrl(origin, this.rendezvous, this.linkSecretEncoded)];
    }
    return this.rendezvous && this.pendingSecretWords ? [this.rendezvous, ...this.pendingSecretWords] : null;
  }

  /**
   * The server invalidated our word room (TTL expiry, or a destroy).
   *
   * The word-room TTL bounds only the PAIRING WINDOW (it caps the time an attacker has to guess
   * the secret words). Once we're `connected`, pairing is done and the live P2P DataChannel
   * outlives the signaling socket — so a TTL expiry here MUST NOT tear down the connection or an
   * in-flight transfer (the headline 10 GB transfer can easily run longer than the TTL). We just
   * note it (signaling is single-use from here on, which also lines up with future reconnect).
   *
   * BEFORE connected it's a real failure: 'expired' for an expiry, ROOM_ENDED_BY_OWNER_REASON when the
   * owner destroyed the room under us (its invite ended, or reached the cap).
   */
  private onRoomClosed(reason: string): void {
    // A failed session is over whatever the room does next. Above all a words pairing waiting for
    // "Retry with relay": its room expires at the server's TTL from creation (an invite's 10.5 minutes,
    // a plain words room's 3), and the teardown below
    // would take the CPace key the retry is going to authenticate with.
    if (this.ended) return;
    if (this.relayRetry?.active) {
      // The retry rendezvous expired. Alone in it: the peer never came. With a peer engaged the socket
      // close that follows ends the attempt (onSignalingClose).
      this.failRelayRetryNoShow();
      return;
    }
    if (this.method === 'reconnect') {
      // The derived token room expired under us while we waited alone (the server's TTL is armed at
      // first arrival and never re-armed). Take it again — same token within the bucket — rather than
      // fail: the refresh timer normally pre-empts this, so reaching here means a shorter server TTL.
      // Mid-pairing (a peer engaged) or after connected, the socket has no job left; ignore.
      const rc = this.reconnect;
      if (rc && !rc.settled && !this.peerId && !this.established) {
        this.dispatch(devActions.appendLog('reconnect: rendezvous room expired while waiting — taking it again'));
        this.rejoinReconnectRendezvous('expired');
      }
      return;
    }
    if (this.method !== 'words' && !this.invite) return;
    if (this.established) {
      // Pairing already succeeded — the TTL only freed the rendezvous word + closed signaling;
      // the authenticated P2P channel (and any transfer on it) keeps running untouched.
      this.dispatch(devActions.appendLog('signaling: word-room TTL expired — P2P connection persists'));
      return;
    }
    const waiting = this.waitingInRoom;
    this.teardownPeerOnly();
    this.signaling?.close();
    this.fail(
      new Error(
        waiting ? WAIT_EXPIRED_REASON : reason === 'destroyed' ? ROOM_ENDED_BY_OWNER_REASON : 'expired',
      ),
    );
  }

  /** Stash the peer's confirmation tag and try to settle (order-independent with our own). Used by
   *  both confirmation paths (words = CPace ISK, link/qr = URL-fragment S); the SAS path
   *  hold no confirmation secret, so tryVerifyConfirmation no-ops for them. */
  private onConfirmMessage(tagHex: string): void {
    if (this.confirmSettled || !this.confirmSecret()) return;
    try {
      this.peerConfirmTag = hexToBytes(tagHex);
    } catch {
      return; // not valid hex — drop
    }
    this.tryVerifyConfirmation();
  }

  private onChannelClose(why = 'data channel closed'): void {
    if (import.meta.env.DEV) console.debug('[session] transport closed:', why);
    // After authentication the channel IS the session: the other tab closed, its network died, or
    // ICE failed for good. See onConnectionLost.
    if (this.established) {
      this.onConnectionLost(why);
      return;
    }
    // `ICE failed` reaches here only from a PeerConnection built without the relay filter, i.e. in
    // Reliable. With a relay in hand and no channel yet, that is NO_RELAY_PATH_REASON on every method —
    // the teardown below is each method's own, only the reason differs.
    const noRelayPath = why === 'ICE failed' && !this.channelOpen && (this.turnCreds?.urls.length ?? 0) > 0;
    if (noRelayPath) {
      // Terminal like the Max side's direct failure, and for the same reason left with its socket and
      // its secret: the pairing can continue once the peer allows the relay too (armRelayRetry).
      this.failDirect(NO_RELAY_PATH_REASON);
      return;
    }
    // words method: the channel closing BEFORE we're connected means this pairing attempt
    // failed — typically the peer detected the key-confirmation mismatch and tore the channel
    // down before its tag reached us. Without this, a peer could hang in `confirming` forever
    // waiting for a tag that was never delivered. (Guarded, so it never double-counts.)
    if (this.method === 'words' && !this.established) {
      this.onWordsPairingFailure('channel closed during pairing');
    }
    // link/qr: the channel closing before connected means the peer hard-stopped its
    // key-confirmation (e.g. it detected the tag mismatch and tore down) — fail in step, no bytes.
    if ((this.method === 'link' || this.method === 'qr') && !this.established) {
      this.failLink('channel closed during pairing');
    }
    // reconnect: the channel closing before connected means the peer hard-stopped its re-auth (it
    // detected OUR key changed, or refused our hello) — fail in step, no bytes.
    if (this.reconnect && !this.established) {
      this.failReconnect('reconnect aborted — channel closed during re-auth');
    }
    // room + SAS: the channel closing before connected means the peer rejected the SAS (or the
    // transport failed) — abort so we never hang in awaitingSas/confirming. (Guarded, one-shot.)
    if (this.sas && !this.established) {
      this.failSas('channel closed during SAS pairing');
    }
  }

  private onPeerMessage(data: string | ArrayBuffer): void {
    // Binary frame = a file chunk → straight to the active receiver's sink.
    if (typeof data !== 'string') {
      this.receiver?.handleChunk(data);
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // words method: the peer's key-confirmation tag (a control message, NOT file bytes).
    const confirm = confirmMsgSchema.safeParse(msg);
    if (confirm.success) {
      this.onConfirmMessage(confirm.data.tag);
      return;
    }

    // room method: the peer's mutual SAS confirmation (a control message, NOT file bytes).
    const sasConfirm = sasConfirmSchema.safeParse(msg);
    if (sasConfirm.success) {
      this.onSasConfirm(sasConfirm.data.ok);
      return;
    }

    // reconnect (step 4b-ii): the peer's reconnect-hello / proof / ok (a control message, NOT
    // file bytes). Validated to exact lengths before any crypto. Runs over the channel-bound (but
    // not-yet-authenticated) DataChannel; the two checks inside decide connected | hard stop.
    const reconnect = reconnectFrameSchema.safeParse(msg);
    if (reconnect.success) {
      void this.onReconnectFrame(reconnect.data).catch((err) =>
        this.failReconnect(`reconnect: ${errText(err)}`),
      );
      return;
    }

    // Path attestation: the addresses the peer can be reached at (see core/pathAttest.ts).
    const attest = pathAttestSchema.safeParse(msg);
    if (attest.success) {
      this.onPathAttest(attest.data.addrs);
      return;
    }

    // TOFU enrollment (step 4b-i): the peer's identity key + signature (a control message, NOT
    // file bytes). Runs over the already-authenticated channel; validated to exact lengths.
    const enroll = enrollFrameSchema.safeParse(msg);
    if (enroll.success) {
      void this.onEnrollFrame(enroll.data).catch((err) =>
        this.dispatch(devActions.appendLog(`enroll: ${errText(err)}`)),
      );
      return;
    }

    // Transfer control frames carry a `t` discriminator (validated against the schema).
    const control = parseControl(msg);
    if (control) {
      this.onTransferControl(control);
      return;
    }

    // Anything else is unknown and is DROPPED. There used to be a step-1 ping/echo harness here that
    // reflected an unauthenticated peer's own string back over the DataChannel with no length bound —
    // a free liveness/RTT oracle before authentication, and dead weight besides.
  }

  // ---- file transfer (step 2) ----

  /** A thin wire over the live PeerConnection — backpressure + chunk-size limit live there. */
  private wire(): TransferWire {
    const peer = this.peer!;
    return {
      send: (d) => peer.send(d),
      maxMessageSize: peer.maxMessageSize(),
    };
  }

  /**
   * Public entry: send one or more files over the connected DataChannel. >1 file is
   * packed on the fly into a single store-mode zip. No bytes flow until the peer accepts.
   */
  sendFiles(files: File[]): void {
    if (files.length === 0) return;
    if (!this.peer || !this.established) {
      this.dispatch(transferActions.failed({ reason: 'not connected' }));
      return;
    }
    if (this.sender || this.receiver || this.pendingOffer) return; // one transfer at a time
    // NOTE: path attestation does NOT gate here. It was written to, and the gate was removed when a
    // firefox↔webkit pair on one LAN failed it with no attacker present — see startPathAttestation
    // for why that is structural (mDNS host candidates) rather than a bug to fix.
    this.dispatch(transferActions.reset());
    // Volume padding in MAX PRIVACY only (see transfer/padding.ts). That mode already trades
    // reliability for privacy — it refuses to connect rather than relay — so trading a bounded slice
    // of bandwidth for "the byte count names a range, not the file" is the same bargain. Reliable is
    // the mode the user picked for convenience, and it relays, so its volume is visible to the relay
    // regardless; padding there would cost bandwidth for much less. Flipping that is one argument.
    this.sender = startSend(this.wire(), files, (e) => this.onSendEvent(e), {
      pad: this.privacyMode === 'max',
    });
  }

  /** Accept the pending inbound offer. MUST be called from a user gesture (FSA save picker). */
  async acceptIncoming(): Promise<void> {
    const offer = this.pendingOffer;
    if (!offer || this.receiver || !this.established) return;
    let recv: ActiveReceive | null = null;
    try {
      recv = await openReceive(this.wire(), offer, offer.plan, (e) => this.onReceiveEvent(e));
      // The save picker stays up as long as the human keeps it up, and the session can end under it
      // — on Android a picker left open ~20 s took ICE down with it (docs/history/ux-fixes.md). The offer is
      // gone then (onConnectionLost / dispose took it): drop what the picker opened, silently, so
      // nothing lands on the row that already says why — or on the next session's.
      if (this.pendingOffer !== offer) {
        recv.discard();
        return;
      }
      this.receiver = recv;
      this.pendingOffer = null;
      await recv.start(); // sends `accept` — receiver ref is already stored, so chunks route
      this.dispatch(transferActions.accepted());
    } catch (err) {
      // Most commonly the user dismissed the save picker (AbortError) → treat as a decline.
      if (import.meta.env.DEV) console.debug('[session] receive setup aborted:', err);
      recv?.discard(); // a sink the picker opened must not linger (an FSA writable holds a swap file)
      if (this.receiver === recv) this.receiver = null;
      // Ended while we waited: that teardown already put the reason on the row, and nobody is left
      // to tell.
      if (!this.peer) return;
      this.pendingOffer = null;
      // A dismissed save dialog is the human saying no; anything else is the browser failing to store
      // the file, and the sender deserves the real reason rather than "cancelled".
      const dismissed = err instanceof DOMException && err.name === 'AbortError';
      const reason = dismissed ? 'recipient cancelled' : errText(err);
      void this.peer.send(JSON.stringify({ t: 'reject', reason })).catch(() => {});
      this.dispatch(dismissed ? transferActions.cancelled() : transferActions.failed({ reason }));
    }
  }

  /** Reject the pending inbound offer. */
  rejectIncoming(reason = 'declined by recipient'): void {
    if (!this.pendingOffer) return;
    this.pendingOffer = null;
    void this.peer?.send(JSON.stringify({ t: 'reject', reason }));
    this.dispatch(transferActions.rejected({ reason }));
  }

  /** Cancel an in-flight transfer (either direction). */
  cancelTransfer(): void {
    this.sender?.cancel();
    this.receiver?.cancel();
  }

  private onTransferControl(msg: ControlMessage): void {
    switch (msg.t) {
      case 'offer-file':
        this.handleIncomingOffer({ name: msg.name, size: msg.size, isZip: msg.isZip });
        break;
      case 'accept':
      case 'reject':
      case 'received':
      case 'credit':
        this.sender?.handleControl(msg);
        break;
      case 'eof':
        this.receiver?.handleControl(msg);
        break;
      case 'cancel':
        this.sender?.handleControl(msg);
        this.receiver?.handleControl(msg);
        break;
    }
  }

  private handleIncomingOffer(offer: { name: string; size: number; isZip: boolean }): void {
    // Same gate as sendFiles. The invariant is "no file bytes before the connection is
    // AUTHENTICATED" and it was enforced one-sidedly: an unauthenticated peer's offer used to be
    // dispatched into the store, where it survived a failed attempt (pendingOffer is not cleared by
    // teardownPeerOnly/resetPairingToLobby) and was then rendered under the verified badge of the
    // NEXT, honest pairing — attacker-chosen text inside a trusted frame, plus a silent send-DoS.
    if (!this.established) return;
    if (this.sender || this.receiver || this.pendingOffer || this.planningOffer) return; // busy — ignore
    // Plan the receive path BEFORE the offer reaches the screen (disk without a dialog, disk through
    // the save dialog, or RAM — see planReceive): the storage estimate is async, a few ms, and an
    // Accept tapped before it settled would have nothing to accept.
    this.planningOffer = true;
    const peer = this.peer;
    void planReceive(offer.size).then((plan) => {
      this.planningOffer = false;
      if (!this.established || !peer || this.peer !== peer) return; // the session ended meanwhile
      this.dispatch(transferActions.offered({ direction: 'receive', fileName: offer.name, totalBytes: offer.size }));
      if ('refused' in plan) {
        // The limit depends on the receiving browser (its storage quota, whether it has a save dialog),
        // so the audit flagged echoing it back as a device-class oracle. That was only ever reachable
        // BEFORE authentication, and the `established` gate above closes it: a peer that gets here
        // has already passed SAS / CPace / the link secret. For an authenticated peer the exact reason
        // is what lets the SENDER act, so it stays — withholding it would cost the one person who
        // needs it.
        void peer.send(JSON.stringify({ t: 'reject', reason: plan.refused })).catch(() => {});
        this.dispatch(transferActions.rejected({ reason: plan.refused }));
        return; // no bytes ever requested
      }
      this.pendingOffer = { ...offer, plan };
    });
  }

  private onSendEvent(e: SendEvent): void {
    switch (e.t) {
      case 'offered':
        this.dispatch(transferActions.offered({ direction: 'send', fileName: e.fileName, totalBytes: e.totalBytes }));
        break;
      case 'accepted':
        this.dispatch(transferActions.accepted());
        break;
      case 'progress':
        this.dispatch(transferActions.progress({ transferredBytes: e.transferredBytes }));
        break;
      case 'done':
        this.dispatch(transferActions.completed());
        this.sender = null;
        break;
      case 'rejected':
        this.dispatch(transferActions.rejected({ reason: e.reason }));
        this.sender = null;
        break;
      case 'cancelled':
        this.dispatch(transferActions.cancelled());
        this.sender = null;
        break;
      case 'error':
        this.dispatch(transferActions.failed({ reason: e.reason }));
        this.sender = null;
        break;
    }
  }

  private onReceiveEvent(e: ReceiveEvent): void {
    switch (e.t) {
      case 'progress':
        this.dispatch(transferActions.progress({ transferredBytes: e.transferredBytes }));
        break;
      case 'done':
        this.dispatch(transferActions.completed());
        this.receiver = null;
        if (e.handoff) this.handOff(e.handoff);
        break;
      case 'cancelled':
        this.dispatch(transferActions.cancelled());
        this.receiver = null;
        break;
      case 'error':
        this.dispatch(transferActions.failed({ reason: e.reason }));
        this.receiver = null;
        break;
    }
  }

  /**
   * Give a finished file to the user — normally at once, as a download. But iOS drops a download a
   * page starts while it is HIDDEN (the screen locked, another app in front): in the F1 rehearsal the
   * transfer finished and the file simply vanished — no prompt, no file, no error. So a hidden page
   * holds the file and asks for a tap instead (owner's decision, 2026-09-27, option A): "Save file"
   * on the finished row. On the OPFS path the held file waits on disk, not in RAM.
   */
  private handOff(h: Handoff): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.pendingSave?.discard();
      this.pendingSave = h;
      this.dispatch(transferActions.saveNeeded(true));
      return;
    }
    triggerDownload(h.file, h.name, h.holdMs);
    h.release();
  }

  /** "Save file": hand over the file a hidden page held back. Runs in the tap's user gesture. */
  saveReceived(): void {
    const h = this.pendingSave;
    if (!h) return;
    this.pendingSave = null;
    this.dispatch(transferActions.saveNeeded(false));
    triggerDownload(h.file, h.name, h.holdMs);
    h.release();
  }

  /** "New transfer": clear the per-transfer projection, dropping a held-back file nobody saved. */
  resetTransfer(): void {
    this.dropPendingSave();
    this.dispatch(transferActions.reset());
  }

  private dropPendingSave(): void {
    const h = this.pendingSave;
    this.pendingSave = null;
    h?.discard(); // never saved: nothing is reading it, so it goes now
  }

  private onSignalingClose(code: number, reason: string): void {
    // A live P2P DataChannel outlives the signaling socket, so a server-side close
    // AFTER we're connected is harmless. Before that, it's a setup failure
    // (e.g. 4009 "room not found", 4002 "room full"). A session that already failed has nothing
    // left for it to end.
    if (this.established || this.ended) return;
    this.lastCloseCode = code;
    if (this.relayRetry?.active && !this.peerId) {
      this.failRelayRetryNoShow(); // the retry rendezvous went away while we waited alone in it
      return;
    }
    if (this.method === 'reconnect' && this.reconnect && !this.reconnect.settled && !this.peerId) {
      // Waiting alone: a server-side close (TTL 4010 without a room-closed frame, a restart, a
      // bounce) is answered by taking the rendezvous again, bounded by RECONNECT_MAX_REJOINS.
      this.rejoinReconnectRendezvous(`closed (code ${code}${reason ? `: ${reason}` : ''})`);
      return;
    }
    // Once the DataChannel is up, signaling has no job left: the key-confirmation, the SAS verdicts
    // and the reconnect hello / proof / ok all ride the channel. The one exception is a room pairing
    // whose two SAS nonces are not both out yet — they ride signaling. So a close after that point is
    // as harmless as the post-connect one, on every method; the pairing's own deadline still bounds
    // it. (Until 2026-11-23 only reconnect had this rule, and a token room expiring under a retried
    // room pairing cut it in the middle of the comparison.)
    if (this.channelOpen && !(this.sas && !(this.sas.peerNonce && this.sas.revealedMine))) {
      this.dispatch(devActions.appendLog('signaling: closed after the channel opened — the pairing goes on over the channel'));
      this.signalingGone = `signaling closed (code ${code}${reason ? `: ${reason}` : ''})`;
      return;
    }
    // Our wait ran out — but not a room its owner destroyed under a lobby member: that reads as the
    // room being gone ("Room not found or code expired"), not as nobody having come in time.
    if (code === 4010 && this.waitingInRoom && reason !== 'destroyed') {
      this.fail(new Error(WAIT_EXPIRED_REASON));
      return;
    }
    this.fail(
      new Error(
        // The retry rendezvous has no code a person could have mistyped or let expire, so its close
        // must not read as one (FailedScreen keys "expired" off the code).
        this.relayRetry?.active
          ? 'signaling closed during the retry'
          : `signaling closed (code ${code}${reason ? `: ${reason}` : ''})`,
      ),
    );
  }

  /** `fail`, for a step that awaited something: only if the session it belongs to is still the one. */
  private failSession(epoch: number, err: unknown): void {
    if (epoch === this.epoch) this.fail(err);
  }

  /**
   * The ONE way a session becomes `failed`. Whatever path got here, a failed session holds no
   * transport and waits on no deadline: the PeerConnection is closed (a bare `fail` used to leave it —
   * a channel that opened afterwards could still authenticate, and the core then held `established`
   * under a screen that said failed), the pairing timers are disarmed, and `ended` shuts the server's
   * frames out. The signaling socket is the caller's to close or to leave (failDirect leaves it).
   */
  private fail(err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    // No session, nothing to fail: a controller that was disposed has no method, and marking it
    // `ended` would shut the server out of the session started next.
    if (this.method === null) return;
    if (import.meta.env.DEV) console.error('[session] failed:', reason);
    this.ended = true;
    if (this.relayRetry?.active) {
      // The retry was the pairing's last use of what it authenticates with, however it ended.
      this.linkSecret = null;
      this.sessionKey = null;
    }
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.clearConfirmTimeout();
    if (this.sas?.timer != null) clearTimeout(this.sas.timer);
    if (this.sas) this.sas.timer = null;
    if (this.reconnect?.timer != null) clearTimeout(this.reconnect.timer);
    if (this.reconnect) this.reconnect.timer = null;
    this.clearReconnectWait();
    this.clearRelayRetryWait();
    this.dispatch(connectionActions.failed({ reason }));
    this.hooks.onFailed?.(reason, this.lastCloseCode);
  }

  // ===========================================================================
  // STEP 3b — words method (CPace + key-confirmation). The 4 connection methods
  // resolve to this same FSM and the same DataChannel transfer; words differs only
  // in how the two sides rendezvous (a public word) and authenticate (CPace + a
  // MAC over the DTLS fingerprints — no SAS).
  // ===========================================================================

  /**
   * A-side: start a "words" session. Generate the 5-word credential locally (the 4 SECRET
   * words become the CPace password and NEVER reach the server), then ask the server to
   * allocate the PUBLIC rendezvous word. On `welcome` we display all 5 (onWelcome); on
   * `peer-joined` we begin CPace as the initiator (onPeerJoined).
   */
  async createWordsSession(): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.createStarted({ method: 'words' }));
    this.isCreator = true;
    this.method = 'words';
    this.attemptCount = 0;
    this.dispatch(devActions.setPairingAttempts({ attempts: 0, max: maxPairingAttempts() }));
    try {
      // generateWords() returns a full 5-word credential (1 rendezvous + 4 secret). In this
      // method the PUBLIC rendezvous is the server-allocated word, so we keep only the 4
      // SECRET words (the CPace password); the generated rendezvous slot is discarded.
      const secret = splitWords(generateWords()).secret;
      this.prs = prsFromSecretWords(secret);
      this.openSignaling();
      await this.signaling!.connect({ create: true, codeType: 'word' });
      if (epoch !== this.epoch) return;
      // `welcome` carries the allocated rendezvous word; we then show [rendezvous, ...secret].
      // It is stitched in onWelcome once we know the rendezvous, via this pending secret:
      this.pendingSecretWords = secret;
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  /**
   * B-side: join a "words" session from the 5 words selected in the picker. Word 1 is the
   * PUBLIC rendezvous (routes the join); words 2–5 are the CPace password. On `welcome`
   * (A already present) we become the responder and run CPace when A's first frame arrives.
   */
  async joinWordsSession(words: string[]): Promise<void> {
    const epoch = this.epoch;
    const { rendezvous, secret } = splitWords(words);
    this.dispatch(connectionActions.joinStarted({ method: 'words', room: rendezvous }));
    this.isCreator = false;
    this.method = 'words';
    this.prs = prsFromSecretWords(secret);
    try {
      this.openSignaling();
      await this.signaling!.connect({ join: rendezvous, codeType: 'word' });
      // `welcome` (peers non-empty) → we're the responder; CPace + confirmation follow.
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  // ===========================================================================
  // STEP 5b — link / qr method (high-entropy URL-fragment secret, NO PAKE, NO SAS).
  // The secret S (≥16 CSPRNG bytes) is not offline-guessable, so it authenticates the
  // channel on its own — there is no human comparison and no reader/picker. Rendezvous
  // is a server-allocated 128-bit TOKEN (codeType=token), NOT the 4-digit room: the link
  // already carries the rendezvous, so an unguessable one costs nothing in UX and a stranger
  // cannot enumerate/squat it the way the 10k 4-digit space can be scanned. The seat cap is
  // 1:1 (server ONE_TO_ONE_MAX_PEERS), so a forwarded link still reaches a single receiver.
  // The link `<origin>/#<token>.<S>` carries BOTH the public token and the secret in the
  // fragment; the joiner reads the fragment, SCRUBS it, and sends only the token to the
  // server. qr is identical — the link is just
  // rendered/scanned as a QR. Flow: rendezvous → SDP/ICE → DTLS → key-confirmation over S
  // → connected (mapped onto creating/joining → pairing → confirming → connected|failed;
  // no new FSM states). TOFU enrollment runs after `connected` exactly as for words/room.
  // ===========================================================================

  /**
   * A-side: start a link or qr session. Generate the one-time secret S locally (it becomes the
   * key-confirmation IKM and NEVER reaches the server), then ask the server to allocate a 128-bit
   * rendezvous TOKEN. On `welcome` we surface the shareable link (rendezvous + S in the fragment);
   * on `peer-joined` we initiate WebRTC and run key-confirmation over S at channel-open. `method`
   * only tags the projection (link vs qr) — the auth/transport are identical.
   */
  async createLinkSession(method: 'link' | 'qr'): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.createStarted({ method }));
    this.isCreator = true;
    this.method = method;
    const secret = generateLinkSecret();
    this.linkSecret = secret.bytes;
    this.linkSecretEncoded = secret.encoded;
    try {
      this.openSignaling();
      // The token is drawn HERE, not allocated by the server: a token room is join-or-create, so the
      // creator simply takes its own 128-bit token (unguessable, so nobody else can be there) and the
      // receiver joins the same one. On the wire this is exactly what a codeless reconnect looks like
      // (a derived token, join-or-create), so the server cannot tell the two apart — it never learns
      // "these two have met before". `welcome` echoes the token; onWelcome then shows the link.
      await this.signaling!.connect({ join: generateRendezvousToken(), codeType: 'token' });
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  /**
   * B-side: join a link or qr session. The rendezvous token + secret S come from the link fragment
   * (link: read from `location.hash` on page load; qr: decoded from a scanned/pasted link) — the
   * caller has ALREADY scrubbed the fragment from the address bar/history. Only the token goes to
   * the server (`join`, codeType=token); S stays local. On `welcome` (A already present) we become
   * the responder and run key-confirmation over S when the DataChannel opens.
   */
  async joinLinkSession(rendezvous: string, secret: Uint8Array, method: 'link' | 'qr'): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.joinStarted({ method, room: rendezvous }));
    this.isCreator = false;
    this.method = method;
    this.linkSecret = secret;
    try {
      this.openSignaling();
      await this.signaling!.connect({ join: rendezvous, codeType: 'token' }); // token join — S never sent
      // `welcome` (peers non-empty) → we're the responder; key-confirmation over S follows.
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  // ===========================================================================
  // The invite (README § Invite — one link and one set of words for one receiver). ONE strictly 1:1
  // room under two names: a token the client takes (the link's name) and a word the server allocates
  // (the spoken name). Both secrets are made here — the link secret S and the four secret words — and
  // stay in reserve. The server tells the creator which name each newcomer used (`via`, a hint from an
  // untrusted server), and that picks exactly one secret into the working fields: the words path (CPace
  // + key-confirmation) or the link path (key-confirmation over S) then runs unchanged. A lie about
  // `via` can only fail the attempt — the other side holds the other secret, under another domain —
  // and every failure through either name counts against ONE cap, MAX_PAIRING_ATTEMPTS, as the words
  // creator's does. After a failed attempt the creator frees the seat (`kick`) and waits again with
  // the same codes; at the cap it destroys the room.
  // ===========================================================================

  /**
   * Make an invite: both secrets, the token, and the room under both names. On `welcome` the server's
   * word arrives (onInviteWelcome) and the codes are projected — into the invite slice, not the
   * connection: an invite is a wait the coordinator holds beside the 4-digit room, and only an attempt
   * through it reaches `connection` (hooks.onEngage).
   */
  async createInviteSession(): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(inviteActions.pairCreating());
    this.isCreator = true;
    this.method = 'invite';
    this.inviteOrigin = true;
    this.attemptCount = 0;
    this.dispatch(devActions.setPairingAttempts({ attempts: 0, max: maxPairingAttempts() }));
    const link = generateLinkSecret();
    const secretWords = splitWords(generateWords()).secret;
    const token = generateRendezvousToken();
    this.invite = {
      linkSecret: link.bytes,
      linkSecretEncoded: link.encoded,
      secretWords,
      prs: prsFromSecretWords(secretWords),
      token,
      word: null,
      engaged: false,
    };
    try {
      this.openSignaling();
      await this.signaling!.connect({ create: true, codeType: 'invite', room: token });
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  /**
   * The server allocated the invite's word. A server from before invites answers the unknown
   * `codeType` with a 4-digit room instead: anything that is not a word of the list fails closed, the
   * socket closed at once — this side does not sit in a room it did not ask for.
   */
  private onInviteWelcome(room: string): void {
    const invite = this.invite;
    if (!invite) return;
    if (!WORDLIST.includes(room)) {
      this.dispatch(devActions.appendLog(`invite: the server answered with "${room}", not a word — refusing`));
      this.signaling?.destroyRoom();
      this.signaling?.close();
      this.fail(new Error(INVITE_UNSUPPORTED_REASON));
      return;
    }
    invite.word = room;
    this.rendezvous = room;
    this.waitingInRoom = true;
    this.dispatch(inviteActions.pairReady({ link: this.inviteLink(invite), words: [room, ...invite.secretWords] }));
  }

  private inviteLink(invite: InviteReserve): string {
    const origin = (typeof window !== 'undefined' && window.location?.origin) || '';
    return buildLinkUrl(origin, invite.token, invite.linkSecretEncoded);
  }

  /**
   * Someone came into the invite room. The name it used picks the path; no name, or one this client
   * does not know, is refused and COUNTED — the attempt cap is per invite, and a server that withholds
   * `via` must not get attempts for free.
   */
  private onInviteArrival(peerId: string, via: InviteVia | undefined): void {
    const invite = this.invite;
    if (!invite || invite.engaged || invite.word === null) return;
    if (via !== 'word' && via !== 'token') {
      this.dispatch(devActions.appendLog('invite: a newcomer without a known name (via) — refused, counted'));
      this.countInviteFailure(peerId);
      return;
    }
    const credential = via === 'word' ? [invite.word, ...invite.secretWords] : [this.inviteLink(invite)];
    const room = via === 'word' ? invite.word : invite.token;
    if (this.hooks.onEngage?.({ via, room, credential }) === false) {
      this.signaling?.kick(peerId);
      return;
    }
    invite.engaged = true;
    this.attemptResolved = false;
    this.linkSettled = false;
    if (via === 'word') {
      // As a words creator: CPace over the four words. The link secret stays in reserve.
      this.method = 'words';
      this.prs = invite.prs;
      this.pendingSecretWords = invite.secretWords;
      this.linkSecret = null;
      this.linkSecretEncoded = null;
    } else {
      // As a link creator: key-confirmation over S. The words stay in reserve.
      this.method = 'link';
      this.linkSecret = invite.linkSecret;
      this.linkSecretEncoded = invite.linkSecretEncoded;
      this.prs = null;
      this.pendingSecretWords = null;
    }
    this.rendezvous = room;
    this.dispatch(devActions.appendLog(`invite: a newcomer by the ${via} — pairing on that secret alone`));
    this.beginPairing(peerId);
  }

  /**
   * An attempt through the invite failed, by whichever name: tear the attempt down, put the working
   * secret back in reserve, count it, and — below the cap — wait again with the same codes. One-shot
   * per attempt (the words and link teardown paths both land here, and a mismatch is followed by the
   * channel closing).
   */
  private onInviteAttemptFailure(reason: string, peerGone = false): void {
    const invite = this.invite;
    if (!invite?.engaged || this.attemptResolved) return;
    this.attemptResolved = true;
    this.linkSettled = true;
    const peerId = this.peerId;
    this.teardownPeerOnly();
    invite.engaged = false;
    this.method = 'invite';
    this.prs = null;
    this.linkSecret = null;
    this.linkSecretEncoded = null;
    this.pendingSecretWords = null;
    this.rendezvous = invite.word;
    this.dispatch(devActions.appendLog(`invite: attempt failed — ${reason}`));
    if (this.countInviteFailure(peerGone ? null : peerId)) return;
    this.waitingInRoom = true;
    this.hooks.onAttemptFailed?.();
  }

  /** Free the seat and count one failed attempt. True when that ended the invite. */
  private countInviteFailure(peerId: string | null): boolean {
    if (peerId) this.signaling?.kick(peerId);
    this.attemptCount += 1;
    this.dispatch(devActions.setPairingAttempts({ attempts: this.attemptCount, max: maxPairingAttempts() }));
    if (this.attemptCount >= maxPairingAttempts()) {
      // Both names go at once, and with them anyone in the room.
      this.signaling?.destroyRoom();
      this.signaling?.close();
      this.fail(new Error(ATTEMPTS_REASON));
      return true;
    }
    if (this.signalingGone) {
      this.fail(new Error(this.signalingGone));
      return true;
    }
    return false;
  }

  /**
   * The user cancelled the attempt under way through the invite: it ends as a failed attempt — counted,
   * like any other, since the other side may already have had its CPace run — and the invite waits
   * again. A no-op off an invite attempt and once the pairing authenticated.
   */
  abandonAttempt(): void {
    if (!this.invite?.engaged || this.established || this.ended) return;
    this.onInviteAttemptFailure('cancelled on this side');
  }

  /**
   * The user cancelled a pick in the room lobby: back to the lobby, the room and its roster kept — what
   * a `busy` answer does, without the notice. A no-op off a lobby pairing.
   */
  abandonPairing(): void {
    if (!this.isLobby() || !this.peerId || this.established || this.ended) return;
    this.resetPairingToLobby();
  }

  /** Is an attempt through the invite under way (not yet authenticated)? */
  inviteEngaged(): boolean {
    return this.invite?.engaged === true && !this.established;
  }

  /**
   * End this controller's session without a word to the store the caller does not want: the room is
   * destroyed BEFORE the socket closes (a plain close frees an invite's names only when the server has
   * seen it — a new invite under the same token could still be refused), then everything is let go.
   * The coordinator mutes what the dispose projects.
   */
  closeQuietly(): void {
    // The 4-digit room's code goes at once; an invite's names go in dispose; nothing else is destroyed.
    if (this.isCreator && this.method === 'room' && !this.relayRetry) this.signaling?.destroyRoom();
    this.dispose();
  }

  // ===========================================================================
  // STEP 4a — room method (4-digit rendezvous + MANDATORY SAS). The 4-digit code
  // is PUBLIC routing only (the untrusted server sees it); the entire MITM defence
  // is the two humans comparing a SAS out-of-band. A is creator+initiator (reveals
  // its nonce after B commits); B is joiner+responder (commits first). Shares the
  // same FSM and the same DataChannel transfer as every other method.
  // ===========================================================================

  /**
   * A-side: start a SAS-authenticated room. Allocate a 4-digit code, show it, wait. On
   * `peer-joined` we initiate WebRTC; the SAS commit-reveal runs in parallel over signaling.
   */
  async createRoomSession(): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.createStarted({ method: 'room' }));
    this.isCreator = true;
    this.method = 'room';
    this.sas = newSasState(); // role fixed per-pairing by id in beginPairing (not create/join)
    try {
      this.openSignaling();
      await this.signaling!.connect({ create: true }); // 4-digit allocate — unchanged server path
      // `welcome` -> roomReady (shows the code); `peer-joined` -> beginPairing (WebRTC + SAS).
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  /**
   * B-side: join a SAS-authenticated room by its 4-digit code. On `welcome` (A already present)
   * we are the responder: COMMIT to our nonce immediately (onWelcome), bring up the answerer
   * PeerConnection, and reveal our nonce only after A reveals theirs.
   */
  async joinRoomSession(code: string): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.joinStarted({ method: 'room', room: code }));
    this.isCreator = false;
    this.method = 'room';
    this.sas = newSasState(); // role fixed per-pairing by id in beginPairing (not create/join)
    try {
      this.openSignaling();
      await this.signaling!.connect({ join: code });
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  // ===========================================================================
  // STEP 4b-ii — reconnect (TOFU re-auth under pinned keys), CODELESS since 2026-09-25.
  // Two peers that ALREADY enrolled (each pinned the other's Ed25519 key under a shared
  // pairingId — 16 secret bytes only the two keystores hold) reconnect with NO human
  // step and NO code: each taps "Reconnect" on the other's row, both derive the SAME
  // rendezvous token from HMAC(pairingId, time-bucket) (crypto/reconnect.ts), and each
  // asks the untrusted server for that token room, join-or-create — whoever taps first
  // opens it, the other finds it. On the wire that is exactly a link/QR rendezvous, so
  // the server cannot tell a reconnect from a first meeting. Once the DataChannel is up:
  // hello (a MAC under the pairing secret — proves WHO is here before any identity key
  // is shown; the server can route anyone into any room) → proof (the channel-bound
  // signature under the pinned key, two-check verified: key-changed vs MITM) → ok. No
  // SAS is primed underneath: a device without the pin cannot derive the token, so
  // there is nothing to fall back to — it simply never shows up, and the wait says so.
  // ===========================================================================

  /**
   * Reconnect to the device pinned under `pairingIdHex` (the recent-devices row the human tapped).
   * Symmetric: the other device does the same, and the two meet at the derived token. There is no
   * creator — `isCreator` stays false and the role is decided later from the DTLS fingerprints.
   */
  async reconnectTo(pairingIdHex: string): Promise<void> {
    const epoch = this.epoch;
    this.dispatch(connectionActions.joinStarted({ method: 'reconnect', room: '' }));
    this.isCreator = false;
    this.method = 'reconnect';
    this.sas = null; // nothing to fall back to — see the section header
    let pairingId: Uint8Array;
    try {
      const pin = await this.keystore.getPin(pairingIdHex);
      if (!pin) {
        this.failSession(epoch, new Error('reconnect: no stored pin for this device — pair it again'));
        return;
      }
      pairingId = hexToBytes(pairingIdHex);
    } catch (err) {
      this.failSession(epoch, err);
      return;
    }
    if (epoch !== this.epoch) return; // disposed while the keystore answered
    const rc = newReconnectState(pairingId);
    this.reconnect = rc;
    this.dispatch(devActions.setReconnect({ active: true, outcome: null }));
    // The overall cap: if the other device never taps, say so instead of waiting forever.
    rc.waitUntil = Date.now() + reconnectWaitMs();
    rc.waitTimer = setTimeout(() => this.onReconnectWaitExpired(), reconnectWaitMs());
    // A network change while waiting: the browser's `online` event is the earliest sign the new
    // network is up — take the rendezvous again at once rather than at the next retry/refresh tick.
    if (typeof window !== 'undefined' && !this.reconnectOnline) {
      this.reconnectOnline = () => this.rejoinReconnectRendezvous('online');
      window.addEventListener('online', this.reconnectOnline);
    }
    await this.takeReconnectRendezvous();
  }

  /**
   * Derive the token for the CURRENT bucket and take its room (join-or-create). Arms the refresh
   * timer: at the next bucket boundary the token changes and a side still waiting alone must move
   * to the new room (a peer whose clock is behind arrives at its own boundary — both converge within
   * the skew); and well before the server's 3-min token TTL the room is re-taken fresh, so a peer
   * arriving late in the wait still finds a live room with time to pair.
   */
  private async takeReconnectRendezvous(): Promise<void> {
    const rc = this.reconnect;
    if (!rc || rc.settled) return;
    const now = Date.now();
    const token = reconnectRendezvous(rc.pairingId, reconnectBucket(now));
    if (rc.refreshTimer != null) clearTimeout(rc.refreshTimer);
    rc.refreshTimer = setTimeout(
      () => this.rejoinReconnectRendezvous('refresh'),
      Math.min(msUntilNextBucket(now), RECONNECT_REFRESH_MS),
    );
    this.openSignaling();
    try {
      await this.signaling!.connect({ join: token, codeType: 'token' });
    } catch (err) {
      // The socket did not open. While we are still waiting alone this is not terminal: on a phone it
      // is the network changing under the wait (the 1006 that closed the previous socket brought us
      // here, and the new network is not up yet). Try again after a short pause — counted against the
      // same re-join cap, inside the same overall wait — and keep the failure text for when the cap
      // runs out or a peer was already engaged.
      if (this.reconnect !== rc || rc.settled || this.peerId) return;
      if (rc.rejoins < RECONNECT_MAX_REJOINS) {
        this.dispatch(
          devActions.appendLog(`reconnect: the rendezvous socket did not open (${errText(err)}) — retrying in ${RECONNECT_RETRY_MS} ms`),
        );
        if (rc.refreshTimer != null) clearTimeout(rc.refreshTimer);
        rc.refreshTimer = setTimeout(() => this.rejoinReconnectRendezvous(`the socket did not open: ${errText(err)}`), RECONNECT_RETRY_MS);
        return;
      }
      this.failReconnect(`reconnect: ${errText(err)}`);
    }
  }

  /**
   * Leave the current token room and take the rendezvous again — the refresh timer (bucket
   * boundary / pre-TTL), a room that expired under us, or a server-side close while waiting. A
   * no-op once a peer is engaged (`this.peerId`): from then on the rendezvous is finished with.
   * Our own `SignalingClient.close()` never fires onSignalingClose, and `selfId` is reset so the
   * fresh `welcome` is accepted (onWelcome is once-per-socket by design — the re-entrancy guard).
   */
  private rejoinReconnectRendezvous(why: string): void {
    const rc = this.reconnect;
    if (!rc || rc.settled || this.peerId || this.established) return;
    // The scheduled refresh and a "back online" nudge are not the server's doing and do not count.
    if (why !== 'refresh' && why !== 'online' && ++rc.rejoins > RECONNECT_MAX_REJOINS) {
      this.failReconnect(
        why.startsWith('closed')
          ? `reconnect: the server keeps closing the rendezvous (${why})`
          : `reconnect: the rendezvous could not be reached (${why})`,
      );
      return;
    }
    this.dispatch(devActions.appendLog(`reconnect: re-taking the rendezvous (${why})`));
    this.signaling?.close();
    this.signaling = null;
    this.selfId = null;
    this.rendezvous = null;
    this.members.clear();
    this.dispatch(connectionActions.rosterSet([]));
    void this.takeReconnectRendezvous();
  }

  /**
   * The engaged peer vanished BEFORE any transport existed — its signaling `peer-left`, or the re-auth
   * deadline with the channel never opened. On the reconnect method that is not the end: the device we
   * are waiting for may still come, and the "peer" was quite possibly our own GHOST — after a network
   * blip the first socket that opens finds the previous one still in the token room, because the
   * server needs ~25 s to notice a dead socket (test run 2026-10-03, the Pixel 5: Wi-Fi off 12 s →
   * paired against itself → "peer left during re-auth" when the server finally dropped the ghost).
   * So: tear the half-started pairing down, go back to the wait screen (`pairing → awaitingPeer`, the
   * lobby's own transition — no new state) and take the rendezvous again. Bounded twice over: the
   * ORIGINAL wait cap (`waitUntil` — the clock is not reset) and the re-join cap. Nothing in the
   * verify/crypto changes: a peer that DID raise a channel and then stalled still fails (the deadline's
   * other arm), and no byte can flow before the hello/proof/ok anyway.
   */
  private resumeReconnectWait(why: string): void {
    const rc = this.reconnect;
    if (!rc || rc.settled || this.established || this.channelOpen) return;
    if (this.relayRetry?.active) {
      // A retried reconnect met its peer at the retry rendezvous, on that peer's own tap. There is no
      // wait to go back to: a peer that leaves it has ended the pairing.
      this.failReconnect(`reconnect: ${why}`);
      return;
    }
    if (rc.timer != null) clearTimeout(rc.timer);
    rc.timer = null;
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.pendingReconnectFrames = [];
    this.forgetAttemptFrames();
    this.peerId = null;
    this.peerAsksRelay = false;
    this.role = null;
    this.channelOpen = false;
    // Per-pairing re-auth state back to the start; the pairing secret and our challenge stay.
    rc.role = null;
    rc.peerChallenge = null;
    rc.fps = null;
    rc.helloSent = false;
    rc.proofSent = false;
    rc.peerProofOk = false;
    this.dispatch(devActions.appendLog(`reconnect: ${why} before any transport — back to waiting`));
    this.dispatch(connectionActions.returnToLobby()); // pairing → awaitingPeer; clears the per-pair projections
    const left = rc.waitUntil - Date.now();
    if (left <= 0) {
      this.onReconnectWaitExpired();
      return;
    }
    if (rc.waitTimer != null) clearTimeout(rc.waitTimer);
    rc.waitTimer = setTimeout(() => this.onReconnectWaitExpired(), left);
    this.rejoinReconnectRendezvous(`peer gone before any transport: ${why}`);
  }

  /** The wait cap fired with nobody there: a clear failure, not a silent spinner. */
  private onReconnectWaitExpired(): void {
    const rc = this.reconnect;
    if (!rc || rc.settled || this.peerId) return;
    this.dispatch(devActions.appendLog('reconnect: the other device never arrived at the rendezvous'));
    this.failReconnect(RECONNECT_NO_SHOW_REASON);
  }

  /** Disarm the wait/refresh timers (a peer engaged, or the session ended). */
  private clearReconnectWait(): void {
    const rc = this.reconnect;
    if (!rc) return;
    if (rc.refreshTimer != null) clearTimeout(rc.refreshTimer);
    rc.refreshTimer = null;
    if (rc.waitTimer != null) clearTimeout(rc.waitTimer);
    rc.waitTimer = null;
    if (this.reconnectOnline && typeof window !== 'undefined') {
      window.removeEventListener('online', this.reconnectOnline);
      this.reconnectOnline = null;
    }
  }

  /**
   * Compute + project the per-pairing SAS UI role (reader/picker) for THIS 1:1 channel.
   *
   * Derived from the SAS MATERIAL (`sasReaderIsFpMin` over both nonces + both fingerprints), NOT
   * from the readable signaling ids. The ids come from the untrusted server, which hands each peer
   * its own — so the old id-ordering let a malicious server tell BOTH peers they were the smaller
   * one and make both the blind picker, leaving nobody to read (2026-09-12 audit). The material is
   * not the server's to choose, and because the nonces are revealed only after the fingerprints are
   * pinned, a MITM has already fixed its certificate before the bit is decided.
   *
   * Called from `trySasReady` — the first moment both nonces AND both fingerprints exist — on the
   * room+SAS path ONLY (`this.sas` set, incl. the reconnect fallback). UI-only: it does NOT touch
   * `this.sas.role`, which stays initiator/responder for the nonce-ordering crypto. If the
   * fingerprints are missing nothing is dispatched, so the projection stays null and the SAS screen
   * fails closed on the restart view rather than rendering a picker with no reader.
   */
  private resolveSasRole(): void {
    const sas = this.sas;
    if (!sas || !sas.fps || !sas.peerNonce) return; // material incomplete — stay null (fail closed)
    const nonceInitiator = sas.role === 'initiator' ? sas.myNonce : sas.peerNonce;
    const nonceResponder = sas.role === 'initiator' ? sas.peerNonce : sas.myNonce;
    const readerIsFpMin = sasReaderIsFpMin(nonceInitiator, nonceResponder, sas.fps.local, sas.fps.remote);
    const role = sasRoleFrom(sas.fps.local, sas.fps.remote, readerIsFpMin);
    if (role) this.dispatch(connectionActions.sasRoleResolved({ role }));
  }

  /** Relay a SAS commit/nonce frame to the peer through the (untrusted) signaling server. */
  private sendSas(frame: SasSignal): void {
    // DEV/TEST stall knob: a peer that reaches the SAS but NEVER reveals its own sas-nonce, to drive
    // the pre-SAS pairing-deadline FIRING e2e — the other side then never completes the commit-reveal
    // and must fail at the deadline, not hang. Only the nonce REVEAL is withheld (the commit still
    // goes out, so this side still computes + shows its SAS). Dead-code-eliminated in prod (DEV-gated).
    if (frame.kind === 'sas-nonce' && stallSasNonceEnabled()) {
      this.dispatch(devActions.appendLog('sas: stalling — withholding sas-nonce reveal (DEV knob)'));
      return;
    }
    if (this.peerId) this.signaling?.send(this.peerId, frame);
  }

  /**
   * Drive the commit-reveal. Ordering is the whole point (anti-grinding):
   *   B → A: sas-commit  (B locks nonceB)
   *   A → B: sas-nonce   (A reveals nonceA, still blind to nonceB)
   *   B → A: sas-nonce   (B reveals nonceB only now that nonceA is out)
   *   A verifies the reveal against B's commit.
   * The initiator (A) ever receives only a commit (then B's reveal); the responder (B) ever
   * receives only A's reveal. Each side's role disambiguates an otherwise-identical sas-nonce.
   */
  private onSasSignal(frame: SasSignal): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;

    if (frame.kind === 'sas-commit') {
      // Only the initiator (A) consumes a commit, and only once. Store it; the reveal is attempted
      // through maybeRevealSasNonce, which holds it back until our fingerprints are pinned.
      if (sas.role !== 'initiator' || sas.peerCommit) return;
      try {
        sas.peerCommit = hexToBytes(frame.c);
      } catch {
        return; // not valid hex — drop (a malformed relay frame, not a real commit)
      }
      this.maybeRevealSasNonce();
      return;
    }

    // sas-nonce — the peer's reveal.
    if (sas.peerNonce) return; // already have it
    let peerNonce: Uint8Array;
    try {
      peerNonce = hexToBytes(frame.nonce);
    } catch {
      return;
    }
    if (sas.role === 'initiator') {
      // A verifies B's reveal against the earlier commitment — a swapped nonce is rejected here.
      if (!sas.peerCommit || !verifySasCommit(sas.peerCommit, peerNonce)) {
        this.failSas('SAS commitment mismatch — possible tampering');
        return;
      }
      sas.peerNonce = peerNonce;
    } else {
      // B was LOCKED behind its commit; only now that A's nonce is out does B reveal nonceB — and
      // only once B's own fingerprints are pinned (maybeRevealSasNonce).
      sas.peerNonce = peerNonce;
      this.maybeRevealSasNonce();
    }
    this.trySasReady();
  }

  /**
   * Reveal our SAS nonce — but NEVER before the DTLS fingerprints are pinned.
   *
   * This is the second half of the anti-grinding argument, and it was MISSING until the 2026-09-12
   * audit. The commit-reveal locks the two NONCES, but the SAS transcript has four inputs: both
   * nonces AND both fingerprints. The nonces ride signaling, so a malicious relay controls their
   * delivery order; it used to be able to finish both commit-reveal exchanges while its own DTLS
   * certificate on each leg was still unchosen. That left it a free, adaptively-chosen input into a
   * 31-bit target: sample ~2^16 certificates per leg, meet in the middle, and both humans read the
   * SAME three words. Measured at ~4 s against a 120 s deadline, with the certificate pool
   * precomputable offline — i.e. a silent, complete MITM of the room method.
   *
   * Holding the reveal until `sas.fps` is set inverts the order: by the time the attacker learns our
   * nonce, the certificate it presented to US is already fixed inside our transcript, so it cannot
   * be chosen as a function of the nonce. That restores the intended ONE online shot at ~2^-31.
   *
   * Ordering within the commit-reveal is unchanged: A reveals once B's commitment is in, B reveals
   * once A's nonce is out. One reveal per side (`revealedMine`). The pre-SAS deadline still bounds
   * the wait, so a peer that never opens its channel fails closed instead of hanging.
   */
  private maybeRevealSasNonce(): void {
    const sas = this.sas;
    if (!sas || sas.settled || sas.revealedMine) return;
    if (!sas.fps) return; // fingerprints not pinned yet — defer (re-tried from onSasFingerprints)
    if (sas.role === 'initiator' ? !sas.peerCommit : !sas.peerNonce) return; // not our turn yet
    sas.revealedMine = true;
    this.sendSas({ kind: 'sas-nonce', nonce: bytesToHex(sas.myNonce) });
  }

  /** Capture the DTLS fingerprints at channel-open, then try to compute the SAS. */
  private onSasFingerprints(local: string | null, remote: string | null): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;
    if (!local || !remote) {
      this.failSas('SAS: missing DTLS fingerprints');
      return;
    }
    sas.fps = { local, remote };
    // The fingerprints are now pinned, so a deferred nonce reveal may go out (see maybeRevealSasNonce).
    this.maybeRevealSasNonce();
    this.trySasReady();
  }

  /**
   * Arm (or re-arm) the single SAS deadline timer, all expiries routed through the SAME failSas
   * path as every other SAS failure. Used for both the pre-SAS pairing window and the human
   * comparison window — it clears any prior handle first, so trySasReady can hand the pairing
   * deadline off to the (shorter, DEV-overridable) comparison deadline without leaking a timer.
   * No-op once the SAS has settled. The live handle lives on `sas` (core-only, never in the store).
   */
  /** Arm the 1:1 liveness deadline (see `confirmTimer`) — at pairing start for words / link / qr, so it
   *  bounds the WebRTC bring-up as well as the key-confirmation (before 2026-10-11 it armed only once
   *  the DataChannel was open, and a peer that never answered the offer left us on the server's room
   *  TTL). Same 120 s default as the SAS and reconnect deadlines, read through the same DEV-only
   *  override so e2e can drive it. */
  private armConfirmTimeout(): void {
    if (this.confirmSettled || this.confirmTimer != null) return;
    this.confirmTimer = setTimeout(() => {
      if (this.confirmSettled) return;
      this.onConfirmFailure(
        this.channelOpen
          ? 'peer did not complete key confirmation in time'
          : 'the connection did not come up in time',
      );
    }, preSasTimeoutMs());
  }

  /** Disarm it — on settle, on any failure, and on every teardown. */
  private clearConfirmTimeout(): void {
    if (this.confirmTimer != null) clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
  }

  private armSasTimeout(reason: string, ms: number): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;
    if (sas.timer != null) clearTimeout(sas.timer);
    sas.timer = setTimeout(() => this.failSas(reason), ms);
  }

  /**
   * Arm (or re-arm) the reconnect re-auth liveness deadline. On expiry → failReconnect (→ `failed` +
   * close), the SAME terminal path as a key-change / MITM / channel drop. Liveness, not security: it
   * changes nothing in the two-check verify or the crypto — a re-auth that never completes (a peer
   * that cannot produce a hello, a withheld proof) ends in `failed` instead of an infinite "agreeing
   * on keys" hang. It clears any prior handle first; the live handle lives on `this.reconnect`
   * (core-only, never in the store). No-op once the reconnect attempt has settled.
   */
  private armReconnectTimeout(reason: string, ms: number): void {
    const rc = this.reconnect;
    if (!rc || rc.settled) return;
    if (rc.timer != null) clearTimeout(rc.timer);
    rc.timer = setTimeout(() => {
      // A peer that raised a channel and then stalled the hello/proof is a failed re-auth. One that
      // never raised a channel at all is a no-show at the rendezvous — our own ghost socket, a device
      // that lost its network a second after joining — and the wait goes on (2026-10-03).
      if (!this.channelOpen) this.resumeReconnectWait('the peer never raised a channel before the deadline');
      else this.failReconnect(reason);
    }, ms);
  }

  /**
   * Once BOTH nonces are exchanged AND the fingerprints are known, derive the SAS triple, then
   * surface it for the human comparison (→ awaitingSas). Order-independent; the word computation is
   * one-shot. The nonces are bound in fixed role order (initiator, responder) so both sides agree;
   * the fingerprints are canonicalised inside computeSasWords.
   */
  private trySasReady(): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;
    if (!sas.peerNonce || !sas.fps) return;
    if (!sas.words) {
      const nonceInitiator = sas.role === 'initiator' ? sas.myNonce : sas.peerNonce;
      const nonceResponder = sas.role === 'initiator' ? sas.peerNonce : sas.myNonce;
      sas.words = computeSasWords(nonceInitiator, nonceResponder, sas.fps.local, sas.fps.remote);
      // Same material, separate label: who reads and who picks (server cannot choose it).
      this.resolveSasRole();
    }
    this.surfaceSas();
  }

  /**
   * Reveal the computed SAS triple to the human (→ awaitingSas) and hand the pre-SAS pairing
   * deadline off to the human-comparison window. One-shot (guarded by `sas.surfaced`).
   */
  private surfaceSas(): void {
    const sas = this.sas;
    if (!sas || sas.settled || sas.surfaced || !sas.words) return;
    sas.surfaced = true;
    this.dispatch(connectionActions.sasReady({ sas: sas.words.join(' ') }));
    // Hand the pre-SAS pairing deadline off to the human-comparison window (awaitingSas +
    // confirming): re-arm the SAME timer (armSasTimeout clears the pairing handle first) so a
    // stalled comparison — nobody settles — fails down the SAME failSas path. DEV-overridable for
    // cheap timeout tests; cleared on settle (trySasSettle) / fail (failSas).
    this.armSasTimeout('SAS confirmation timed out', sasConfirmTimeoutMs());
  }

  /**
   * The human clicked "matches" / "doesn't match". A reject (either side) is a HARD STOP: send
   * the verdict and fail. An approve records our half, advances to `confirming`, and tries to
   * settle — `connected` only once BOTH sides approved (the mutual confirmation gates the FSM;
   * the SAS itself is what authenticated the channel).
   */
  confirmSas(ok: boolean): void {
    const sas = this.sas;
    if (!sas || sas.settled || !sas.words) return;
    // A REJECT is accepted even after our own approval, right up until the pair settles. The reader's
    // confirm used to be irreversible the instant it was clicked — and the waiting screen offered no
    // way back — so a reader who clicked before hearing their peer had no way to stop. Fail-closed
    // always wins over an earlier "yes"; an approval, by contrast, is still one-shot.
    if (ok && sas.localApproved) return;
    if (!ok) {
      void this.peer?.send(JSON.stringify({ kind: 'sas-confirm', ok: false }));
      this.failSas('SAS rejected — words did not match');
      return;
    }
    sas.localApproved = true;
    void this.peer
      ?.send(JSON.stringify({ kind: 'sas-confirm', ok: true }))
      .catch((err) => this.failSas(`SAS: failed to send confirmation (${errText(err)})`));
    this.dispatch(connectionActions.confirmStarted()); // awaitingSas → confirming
    this.trySasSettle();
  }

  /** The peer's mutual-confirmation verdict over the DataChannel. A reject is a hard stop. */
  private onSasConfirm(ok: boolean): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;
    if (!ok) {
      this.failSas('peer reported a SAS mismatch');
      return;
    }
    sas.peerApproved = true;
    this.trySasSettle();
  }

  /** `connected` iff BOTH humans confirmed the SAS matched. One-shot. */
  private trySasSettle(): void {
    const sas = this.sas;
    if (!sas || sas.settled) return;
    if (!sas.localApproved || sas.peerApproved !== true) return;
    sas.settled = true;
    if (sas.timer != null) clearTimeout(sas.timer); // comparison window closed — disarm
    sas.timer = null;
    this.established = true; // gates file bytes — set only on a mutual match
    this.dispatch(connectionActions.connectionEstablished());
    this.startPathAttestation(); // observe WHO is on the path — ADVISORY, gates nothing (core/pathAttest.ts)
    this.startEnrollment(); // TOFU enrollment over the now-authenticated channel (does NOT gate)
    this.hooks.onEstablished?.();
    this.closeSignalingAfterConnect(); // per-pair: close our own signaling socket (server learns no duration)
  }

  /** Abort the SAS pairing: disarm the timeout, tear down the channel + signaling and fail. No
   *  file byte ever crossed (we are not yet `connected`). Guarded one-shot so a reject, a
   *  channel-close, AND the timeout firing don't double-fire. */
  private failSas(reason: string): void {
    if (!this.sas || this.sas.settled) return;
    this.sas.settled = true;
    if (this.sas.timer != null) clearTimeout(this.sas.timer);
    this.sas.timer = null;
    // Symmetric to failReconnect closing out the SAS state: close out a parallel reconnect attempt so
    // its (independent) liveness deadline can't fire a second teardown after the SAS path already failed.
    if (this.reconnect && !this.reconnect.settled) {
      this.reconnect.settled = true;
      if (this.reconnect.timer != null) clearTimeout(this.reconnect.timer);
      this.reconnect.timer = null;
    }
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.signaling?.close();
    this.fail(new Error(reason));
  }

  // ---- reconnect re-auth (step 4b-ii): hello → proof → ok over the DataChannel ----

  /** Relay a reconnect control frame to the peer over the DTLS-protected DataChannel. */
  private sendReconnect(frame: ReconnectFrame): void {
    // DEV/TEST stall knob: a side that reaches the reconnect handshake but NEVER sends its
    // reconnect-proof, to drive the reconnect liveness-deadline FIRING e2e — the peer then never
    // completes the re-auth and must fail at the deadline, not hang. Only the proof is withheld (the
    // hello still goes out). Dead-code-eliminated in prod (DEV-gated).
    if (frame.kind === 'reconnect-proof' && stallReconnectProofEnabled()) {
      this.dispatch(devActions.appendLog('reconnect: stalling — withholding reconnect-proof (DEV knob)'));
      return;
    }
    void this.peer
      ?.send(JSON.stringify(frame))
      .catch((err) => this.failReconnect(`reconnect: send failed (${errText(err)})`));
  }

  /**
   * The identity we PRESENT in our reconnect proof. Normally our real long-term identity. Under the
   * DEV/TEST forge knob it is a fresh, throwaway Ed25519 key — simulating "the peer under this
   * pairingId is now using a different key" so the OTHER side's check (1) fires the key-changed hard
   * stop. Memoized per session so the (single) proof we send is internally consistent.
   */
  private reconnectIdentity(): Promise<IdentityKey> {
    if (forgeReconnectKeyEnabled()) {
      if (!this.forgedIdentityPromise) {
        this.forgedIdentityPromise = generateStoredIdentity().then(restoreIdentity);
      }
      return this.forgedIdentityPromise;
    }
    return this.ensureIdentity();
  }

  /**
   * Channel is open: capture the DTLS fingerprints (the channel binding), derive OUR role from them,
   * and send our hello — the MAC under the pairing secret that proves we belong here, carrying no
   * identity and no identifier. Then replay any frame that beat this handler. Both sides do exactly
   * this; who proves first is decided by the role, not by who tapped first.
   */
  private onReconnectChannelOpen(local: string | null, remote: string | null): void {
    const rc = this.reconnect;
    if (!rc || rc.settled) return;
    if (!local || !remote) {
      this.failReconnect('reconnect: missing DTLS fingerprints');
      return;
    }
    const role = reconnectRoleFor(local, remote);
    if (!role) {
      // Two identical fingerprints cannot happen for two distinct certificates; defaulting a side
      // could land both on the same role and deadlock. Fail closed and say so.
      this.failReconnect('reconnect: cannot derive the role from the DTLS fingerprints');
      return;
    }
    rc.fps = { local, remote };
    rc.role = role;
    rc.helloSent = true;
    this.dispatch(devActions.appendLog(`reconnect: channel open, ${role} — sending reconnect-hello`));
    // Hello FIRST, then the replay: if the held frame is the peer's hello and we are the responder,
    // the replay sends our proof, and the peer only accepts a proof after our hello (wire order).
    this.sendReconnect({
      kind: 'reconnect-hello',
      challenge: bytesToHex(rc.myChallenge),
      mac: bytesToHex(reconnectHelloMac(rc.pairingId, rc.myChallenge, local, remote, role)),
    });
    const held = this.pendingReconnectFrames.splice(0);
    for (const frame of held) {
      this.dispatch(devActions.appendLog(`reconnect: replaying held ${frame.kind}`));
      void this.onReconnectFrame(frame).catch((err) => this.failReconnect(`reconnect: ${errText(err)}`));
    }
  }

  /** Route an inbound reconnect frame (already zod-validated to exact lengths). */
  private async onReconnectFrame(frame: ReconnectFrame): Promise<void> {
    const rc = this.reconnect;
    // A DROPPED frame here is indistinguishable, from the outside, from one that was never sent:
    // both leave the pair sitting in `pairing` until the deadline, with nothing written anywhere.
    // That ambiguity cost a whole debugging session, so every drop says which guard did it, and the
    // early-arrival case is a HOLD, not a drop (the frame beat our own channel-open handler — a race,
    // not a state — and the peer will not resend).
    if (!rc) {
      this.dispatch(devActions.appendLog(`reconnect: dropped ${frame.kind} — not a reconnect session`));
      return;
    }
    if (rc.settled) {
      this.dispatch(devActions.appendLog(`reconnect: dropped ${frame.kind} — already settled`));
      return;
    }
    if (!rc.fps || !rc.role) {
      this.dispatch(devActions.appendLog(`reconnect: holding ${frame.kind} — arrived before channel-open`));
      this.pendingReconnectFrames.push(frame);
      return;
    }
    switch (frame.kind) {
      case 'reconnect-hello':
        return this.onReconnectHello(frame.challenge, frame.mac);
      case 'reconnect-proof':
        return this.onReconnectProof(frame.challenge, frame.pubKey, frame.sig);
      case 'reconnect-ok':
        return this.onReconnectOk();
    }
  }

  /**
   * The peer's hello: does it hold the pairing secret? Recompute the MAC under OUR pairingId with
   * the PEER's challenge and role over THIS channel's fingerprints. A mismatch is a stranger the
   * server put in the room (or a relay re-terminating DTLS) — hard stop, and nothing of ours was
   * disclosed: our own hello reveals nothing without the secret. A match unlocks the proof step —
   * the responder proves first; the initiator waits for that proof.
   */
  private async onReconnectHello(challengeHex: string, macHex: string): Promise<void> {
    const rc = this.reconnect;
    if (!rc || rc.settled || !rc.fps || !rc.role) return;
    if (rc.peerChallenge) {
      this.dispatch(devActions.appendLog('reconnect: dropped a second reconnect-hello'));
      return;
    }
    const challenge = hexToBytes(challengeHex);
    const ok = verifyReconnectHello(rc.pairingId, challenge, rc.fps.local, rc.fps.remote, oppositeRole(rc.role), hexToBytes(macHex));
    if (!ok) {
      this.dispatch(devActions.appendLog('reconnect: hello MAC INVALID — the peer does not hold this pairing (hard stop)'));
      this.failReconnect(RECONNECT_STRANGER_REASON);
      return;
    }
    rc.peerChallenge = challenge;
    this.dispatch(devActions.appendLog('reconnect: peer hello verified — it holds the pairing secret'));
    if (rc.role === 'responder') {
      // Verifier-first initiator: the responder discloses its identity key first — to a peer that
      // has just proven it already knows this pairing, i.e. one that already holds that key.
      this.dispatch(connectionActions.confirmStarted()); // pairing → confirming
      await this.buildAndSendProof();
    }
  }

  /**
   * A reconnect proof arrived. Run the TWO checks (key-change vs MITM) against OUR pin. The
   * initiator processes the responder's proof first, then sends its own and waits for `reconnect-ok`;
   * the responder processes the initiator's proof (after having sent its own), answers ok, settles.
   */
  private async onReconnectProof(challengeHex: string, pubKeyHex: string, sigHex: string): Promise<void> {
    const rc = this.reconnect;
    if (!rc || rc.settled || !rc.fps || !rc.role) return;
    if (!rc.peerChallenge) {
      // A proof before a verified hello is a protocol violation, not a race (the hello is sent
      // first over an ordered channel): whoever this is skipped the step that proves it belongs.
      this.failReconnect('reconnect: proof arrived before hello — refusing');
      return;
    }
    if (!equalBytes(hexToBytes(challengeHex), rc.peerChallenge)) {
      this.failReconnect('reconnect: proof challenge does not match the hello — refusing');
      return;
    }
    if (rc.peerProofOk) {
      this.dispatch(devActions.appendLog('reconnect: dropped a second reconnect-proof'));
      return;
    }
    if (rc.role === 'initiator') {
      this.dispatch(connectionActions.confirmStarted()); // pairing → confirming
      const verdict = await this.verifyPeerProof(pubKeyHex, sigHex, 'responder');
      if (verdict !== 'ok') return this.onReconnectVerdict(verdict);
      rc.peerProofOk = true;
      // Responder verified → present our own proof; settle only on its `reconnect-ok`.
      await this.buildAndSendProof();
    } else {
      if (!rc.proofSent) {
        this.failReconnect('reconnect: the initiator proved before we did — refusing');
        return;
      }
      const verdict = await this.verifyPeerProof(pubKeyHex, sigHex, 'initiator');
      if (verdict !== 'ok') return this.onReconnectVerdict(verdict);
      rc.peerProofOk = true;
      this.sendReconnect({ kind: 'reconnect-ok' });
      this.settleReconnect();
    }
  }

  /** Initiator: the responder verified our proof too — both sides agree, settle. */
  private onReconnectOk(): void {
    const rc = this.reconnect;
    if (!rc || rc.settled || !rc.role) return;
    if (rc.role !== 'initiator' || !rc.proofSent || !rc.peerProofOk) {
      this.failReconnect('reconnect: unexpected reconnect-ok — refusing');
      return;
    }
    this.settleReconnect();
  }

  /** Build + send OUR channel-bound reconnect proof (signed under the presented identity). One-shot. */
  private async buildAndSendProof(): Promise<void> {
    const rc = this.reconnect;
    if (!rc || rc.settled || rc.proofSent) return;
    if (!rc.role || !rc.peerChallenge || !rc.fps) return;
    const identity = await this.reconnectIdentity();
    if (rc.settled) return; // failed while we were signing
    // Challenges in FIXED role order (initiator's, then responder's) so both sides agree.
    const challengeInitiator = rc.role === 'initiator' ? rc.myChallenge : rc.peerChallenge;
    const challengeResponder = rc.role === 'initiator' ? rc.peerChallenge : rc.myChallenge;
    const sig = await signReconnect(
      identity,
      rc.pairingId,
      challengeInitiator,
      challengeResponder,
      rc.fps.local,
      rc.fps.remote,
      rc.role,
    );
    rc.proofSent = true;
    this.sendReconnect({
      kind: 'reconnect-proof',
      challenge: bytesToHex(rc.myChallenge),
      pubKey: bytesToHex(identity.publicKey),
      sig: bytesToHex(sig),
    });
  }

  /**
   * The two-check verdict on a peer's reconnect proof:
   *   (1) does the PRESENTED key equal the key we PINNED for this pairingId? No → 'key-changed'.
   *   (2) does the signature verify under the PINNED key, OUR fingerprints, the PEER's role? No,
   *       with a matching key → 'auth-fail' (channel-binding / MITM).
   * Both pass → 'ok'. Kept separate so the controller can render a key change distinctly from a
   * MITM (both are hard stops — no bytes — but a key change is the SSH-style "this is a different
   * peer" warning, not a transient failure).
   */
  private async verifyPeerProof(
    presentedPubKeyHex: string,
    sigHex: string,
    peerRole: ConfirmationRole,
  ): Promise<'ok' | 'key-changed' | 'auth-fail'> {
    const rc = this.reconnect;
    if (!rc || !rc.role || !rc.peerChallenge || !rc.fps) return 'auth-fail';
    const pin = await this.keystore.getPin(bytesToHex(rc.pairingId));
    if (!pin) return 'auth-fail'; // the engaged path must hold a pin
    // Check (1): key-change detection.
    if (!presentedKeyMatchesPin(pin.peerPublicKey, presentedPubKeyHex)) return 'key-changed';
    // Check (2): channel-bound signature under the PINNED key.
    let sig: Uint8Array;
    try {
      sig = hexToBytes(sigHex);
    } catch {
      return 'auth-fail';
    }
    const challengeInitiator = rc.role === 'initiator' ? rc.myChallenge : rc.peerChallenge;
    const challengeResponder = rc.role === 'initiator' ? rc.peerChallenge : rc.myChallenge;
    const ok = await verifyReconnect(
      hexToBytes(pin.peerPublicKey),
      rc.pairingId,
      challengeInitiator,
      challengeResponder,
      rc.fps.local,
      rc.fps.remote,
      peerRole,
      sig,
    );
    return ok ? 'ok' : 'auth-fail';
  }

  /** Map a failing verdict to the right hard stop (both are terminal — no file byte crosses). */
  private onReconnectVerdict(verdict: 'key-changed' | 'auth-fail'): void {
    if (verdict === 'key-changed') {
      // SSH-style: the peer under this pairingId presented a DIFFERENT key. A deliberate, visible
      // hard stop — never a dismissable toast — and not a single byte flows.
      this.dispatch(devActions.setReconnect({ active: true, outcome: 'key-changed' }));
      this.dispatch(devActions.appendLog('reconnect: KEY CHANGED — presented key ≠ pinned key (hard stop)'));
      this.failReconnect('key changed — the peer under this pairingId presented a different identity key');
    } else {
      this.failReconnect('reconnect signature invalid — possible man-in-the-middle (channel binding failed)');
    }
  }

  /**
   * Reconnect authenticated: both proofs verified under the pinned keys, channel-bound, and both
   * sides know it (the ok). Settle to `connected` with NO human step and NO re-enrollment (the pins
   * already stand). Same post-connect steps as every other method: path attestation (advisory) and
   * the privacy close of the signaling socket.
   */
  private settleReconnect(): void {
    const rc = this.reconnect;
    if (!rc || rc.settled) return;
    rc.settled = true;
    if (rc.timer != null) clearTimeout(rc.timer); // re-auth succeeded — disarm the liveness deadline
    rc.timer = null;
    this.clearReconnectWait();
    this.established = true; // gates file bytes — set only after both proofs verify
    this.dispatch(connectionActions.connectionEstablished());
    this.dispatch(devActions.setReconnect({ active: true, outcome: 'authenticated' }));
    this.dispatch(devActions.appendLog('reconnect: authenticated via pinned key — no SAS needed'));
    this.startPathAttestation(); // observe WHO is on the path — ADVISORY, gates nothing (core/pathAttest.ts)
    // Same privacy step as every other method: signaling is done here (ICE/SDP exchanged, the
    // re-auth rode the DataChannel), so drop the socket rather than let the server watch the session.
    this.hooks.onEstablished?.();
    this.closeSignalingAfterConnect();
  }

  /** Hard stop on the reconnect path (stranger / key change / MITM / channel drop / send failure /
   *  nobody came): tear down the channel + signaling and fail. No file byte ever crossed (we are not
   *  yet `connected`). Guarded one-shot. */
  private failReconnect(reason: string): void {
    if (!this.reconnect || this.reconnect.settled) return;
    this.reconnect.settled = true;
    if (this.reconnect.timer != null) clearTimeout(this.reconnect.timer); // disarm the liveness deadline
    this.reconnect.timer = null;
    this.clearReconnectWait();
    this.peer?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.signaling?.close();
    this.fail(new Error(reason));
  }

  // ===========================================================================
  // STEP 4b-i — identity + TOFU enrollment. After (and only after) an AUTHENTICATED
  // `connected` (words: CPace + key-confirmation; room: SAS), the two sides exchange and
  // PIN their long-term Ed25519 identities over the DataChannel. The channel is already
  // MITM-free, so this key exchange is the trust-on-first-use moment. Enrollment is an
  // ACTION on entering `connected` (status stays `connected`); it does NOT gate the FSM and
  // does NOT block file transfer, and a bad signature only declines to pin — the session,
  // already human/PAKE-authenticated, is NEVER torn down by enrollment. Key-change detection
  // and reconnect-via-pin are step 4b-ii (NOT here): in 4b-i pairingId is always fresh, so a
  // new pin is always written.
  // ===========================================================================

  /** Load (or generate) our long-term identity once; memoized across sessions. */
  private ensureIdentity(): Promise<IdentityKey> {
    if (this.sharedIdentity) return this.sharedIdentity.get();
    if (!this.identityPromise) this.identityPromise = getOrCreateIdentity(this.keystore);
    return this.identityPromise;
  }

  /** Surface our own public key (hex) into the store for the harness. Non-fatal on failure. */
  private async publishIdentity(): Promise<void> {
    try {
      const id = await this.ensureIdentity();
      this.dispatch(devActions.setOwnPublicKey(bytesToHex(id.publicKey)));
    } catch (err) {
      if (import.meta.env.DEV) console.debug('[session] identity unavailable:', errText(err));
    }
  }

  /** True on the AUTHENTICATED methods (words / link / qr key-confirmation, or SAS room) — i.e.
   *  everywhere TOFU enrollment may run. Since the 2026-09-12 audit this is a necessary but NOT a
   *  sufficient check — `onEnrollFrame`/`runEnrollment` also require `established`. */
  private isAuthenticatedMethod(): boolean {
    return (
      this.method === 'words' || this.method === 'link' || this.method === 'qr' || this.method === 'reconnect' || this.sas != null
    );
  }

  /** Our role on the authenticated path (SAS, words, or link/qr); null off those paths. */
  private authRole(): ConfirmationRole | null {
    if (this.sas) return this.sas.role;
    return this.role;
  }

  /** The DTLS fingerprints captured for this authenticated channel (SAS or words). */
  private authFingerprints(): { local: string; remote: string } | null {
    if (this.sas?.fps) return this.sas.fps;
    return this.confirmFps;
  }

  /**
   * Kick off enrollment on entering an AUTHENTICATED `connected`. The initiator sends its
   * signed identity immediately (it owns the pairingId); the responder waits for that frame.
   * No-op off the authenticated paths.
   */
  /**
   * Begin path attestation for a freshly AUTHENTICATED pairing (see `core/pathAttest.ts`).
   *
   * Send the addresses we can be reached at; the peer checks the address it actually selected
   * against them. The frame rides the DataChannel, which is DTLS-protected and — since we are
   * `established` — authenticated, so the untrusted server can neither read nor forge it.
   *
   * ⚠️ **ADVISORY, NOT A CONTROL — and that is a measured decision, not an oversight.** It was built
   * to tear the session down on a mismatch and to gate file bytes. Then a firefox↔webkit pair on one
   * LAN failed it, reproducibly, with no attacker present. The cause is structural: WebKit cannot
   * disable mDNS obfuscation of its host candidates, so it only ever offers `<uuid>.local`, its peer
   * learns its real address peer-reflexively, and WebKit therefore **cannot attest to the address it
   * was actually reached on**. That is not a test artifact — it is what real Safari, including iOS,
   * does. A control that fails closed there would break honest transfers on a primary target
   * platform, which is worse than the leak it closes.
   *
   * So the verdict is computed, logged and projected (`dev.pathVerdict` / `pathSelected` /
   * `pathPeerAddrs`) but nothing is torn down and no byte is gated. What it buys today is evidence:
   * the real-device pass (README § Test plan) can now record what each engine actually reports, which is
   * exactly the input needed to decide whether this can become a control. Tracked in README § Security — open.
   */
  private startPathAttestation(): void {
    if (this.pathAttest) return; // one per pairing
    this.pathAttest = { peerAddrs: null, verified: false, settled: false, timer: null };
    this.pathAttest.timer = setTimeout(() => {
      const pa = this.pathAttest;
      if (!pa || pa.settled) return;
      pa.settled = true;
      this.dispatch(devActions.setPath({ verdict: 'unknown', selected: null, peerAddrs: [] }));
      // `unknown`, NOT `mismatch`: silence is not evidence of an interposer. It is what an engine
      // that cannot enumerate its candidates produces, and the user-facing copy for `unknown` says
      // exactly that. (If this ever becomes a control, silence is the case that must be argued
      // about separately — see README § Security — open.)
      this.dispatch(connectionActions.pathSettled({ verdict: 'unknown' }));
      this.dispatch(devActions.appendLog('path: peer never attested — UNVERIFIED (advisory)'));
    }, PATH_ATTEST_TIMEOUT_MS);
    // Replay an attestation that beat our own settle (the two peers do not settle at the same instant).
    const held = this.pendingPathAttest;
    this.pendingPathAttest = null;
    void (async () => {
      // An engine that cannot enumerate its candidates attests an EMPTY set, which the peer reads as
      // "cannot judge" — never as a mismatch. Failing to attest at all is not an option: silence is
      // what the deadline treats as an attacker, so any error here still sends the empty set.
      let addrs: string[] = [];
      try {
        addrs = (await this.peer?.localAddresses()) ?? [];
      } catch {
        /* stats unavailable — attest nothing rather than nothing at all */
      }
      this.dispatch(devActions.appendLog(`path: attesting ${addrs.length} local address(es)`));
      void this.peer?.send(JSON.stringify({ kind: 'path-attest', addrs })).catch(() => {});
      if (held) this.onPathAttest(held);
    })().catch(() => {});
  }

  /** The peer's attested addresses. Held if we have not settled yet (same reasoning as enrollment). */
  private onPathAttest(addrs: string[]): void {
    const pa = this.pathAttest;
    if (!pa) {
      this.pendingPathAttest = addrs;
      return;
    }
    if (pa.settled || pa.peerAddrs) return; // one attestation per pairing
    pa.peerAddrs = addrs;
    void this.verifyPath();
  }

  /**
   * Compare the address ICE actually selected for us against the peer's attested set.
   *
   * ⚠️ NOTHING HERE TEARS ANYTHING DOWN. This docstring used to open by calling `mismatch` "a HARD
   * STOP on the same terminal path as a SAS mismatch"; the body below has never done that, and the
   * gap survived two audits because the sentence read as a specification. It is not one. All three
   * verdicts are RECORDED and shown to the user, and the transfer proceeds either way — see
   * `startPathAttestation` for the measured reason enforcement is deferred, and README § Security —
   * open for what has to land before it can become a control.
   *
   * `unknown` (no selected address yet, or an engine that reports no usable candidates) is benign by
   * design: absence of evidence is not evidence. The downgrade that would otherwise open — drop the
   * frame and never be judged — is closed by the deadline, not by treating `unknown` as guilt.
   * `mismatch` is the only positive evidence available, so it gets its own user-facing state rather
   * than sharing `unknown`'s (which blames the browser, and on a mismatch is false).
   */
  private async verifyPath(): Promise<void> {
    const pa = this.pathAttest;
    if (!pa || pa.settled) return;
    // WAIT for ICE to have selected a pair. The attestation frame can beat the selection — measured
    // on a firefox↔webkit pair, where one side had no selected pair yet when the peer's addresses
    // arrived. Judging then yields `unknown` (or worse, a verdict on a pair that is about to change),
    // which would make this control silently inert exactly where it is hardest to get right. Poll
    // instead, bounded, and let the attestation deadline be the backstop.
    let selected: string | null = null;
    for (let i = 0; i < 20 && selected === null; i++) {
      selected = (await this.peer?.selectedRemoteAddress()) ?? null;
      if (selected !== null) break;
      if (!this.pathAttest || this.pathAttest.settled) return; // torn down while polling
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!this.pathAttest || this.pathAttest.settled) return; // torn down while awaiting stats
    // A RELAYED pair (Reliable mode) is its own verdict: the relayed peer honestly names its relay
    // address, so the address check below would pass and the screen would say "direct path
    // confirmed" about a session that runs through the server (docs/history/ux-fixes.md, confirmed on Chrome
    // ↔ the Android emulator).
    const relayed = (await this.peer?.selectedPathRelayed()) === true;
    if (!this.pathAttest || this.pathAttest.settled) return;
    // DEV knob stubs the VERDICT only — everything downstream of this line is production code.
    const verdict = forcePathMismatchEnabled()
      ? 'mismatch'
      : relayed
        ? 'relayed'
        : pathVerdict(selected, pa.peerAddrs);
    this.dispatch(devActions.setPath({ verdict, selected, peerAddrs: pa.peerAddrs ?? [] }));
    // The verdict goes through VERBATIM. It used to be collapsed to `ok` / not-`ok` here, which made
    // the one positive detection this system can produce render exactly like the everyday "this
    // browser cannot tell" state — under copy that blamed the browser. See connectionSlice.pathCheck.
    this.dispatch(connectionActions.pathSettled({ verdict }));
    pa.settled = true;
    pa.verified = verdict === 'ok';
    if (pa.timer != null) clearTimeout(pa.timer);
    pa.timer = null;
    if (verdict === 'mismatch') {
      // STILL ADVISORY, and this was RE-TESTED rather than assumed. Enforcement was switched back on
      // once the "wait for ICE to select a pair" fix landed, on the theory that the earlier failure
      // had been a race. It is not: `interop · firefox → webkit` then failed INTERMITTENTLY — one run
      // in two — which is worse than a clean failure, because an occasional spurious "someone is in
      // between" on an honest connection both destroys a transfer at a random moment and teaches the
      // user to dismiss the warning that matters. The cause is structural: a peer behind NAT does not
      // reliably know the address its peer reaches it on (mDNS host candidates, peer-reflexive
      // learning), so "the address I selected is not one you named" is not, on its own, evidence of an
      // attacker. Whether that disagreement survives on REAL networks with a real STUN server is
      // exactly what README § Phase B is now collecting; flipping this to fatal is a decision for
      // that data, not for a loopback run.
      this.dispatch(
        devActions.appendLog(
          `path: MISMATCH — we selected ${selected}, peer attested [${(pa.peerAddrs ?? []).join(', ')}] (advisory)`,
        ),
      );
      return;
    }
    this.dispatch(devActions.appendLog(`path: ${verdict === 'ok' ? `verified (${selected})` : 'UNVERIFIABLE on this engine'}`));
  }

  /**
   * Ask every configured STUN server, once per session, what our public address is, and compare.
   *
   * WHY IT IS WORTH RUNNING EVEN THOUGH IT IS ADVISORY. Path attestation rests on each peer naming
   * the address it can be reached at, and behind NAT that address comes from STUN. An operator that
   * runs BOTH signaling and STUN can therefore lie consistently on both — inject its own candidate
   * AND tell the peer to attest that same address — and the attestation passes with an attacker in
   * the middle. Two independent STUN servers make that lie visible. Today the deployment has ONE, so
   * this reports `unknown` and buys nothing yet; it is the client half of a property that starts to
   * exist when the servers are run by different people (README § Security — open).
   *
   * Fire-and-forget, never gating: a disagreement can also be an honest multi-WAN or CGNAT client,
   * so it is surfaced and not acted on — the same rule as `mismatch` in path attestation, for the
   * same reason.
   */
  private async crossCheckStun(): Promise<void> {
    try {
      const result = await probeStunViews(configuredStunUrls());
      this.dispatch(devActions.setStun({ verdict: result.verdict, addresses: result.addresses }));
      if (result.verdict === 'disagree') {
        this.dispatch(
          devActions.appendLog(`stun: servers DISAGREE on our address — ${result.addresses.join(' vs ')}`),
        );
        this.dispatch(connectionActions.stunDisagreement());
      }
    } catch (err) {
      // Never let a diagnostic break a session.
      if (import.meta.env.DEV) console.debug('[session] stun cross-check failed:', errText(err));
    }
  }

  /** Disarm + forget the attestation (teardowns). */
  private clearPathAttest(): void {
    if (this.pathAttest?.timer != null) clearTimeout(this.pathAttest.timer);
    this.pathAttest = null;
    this.pendingPathAttest = null;
  }

  private startEnrollment(): void {
    if (!this.isAuthenticatedMethod()) return; // authenticated paths only
    // Replay an enroll frame that arrived in the gap before we settled (see pendingEnrollFrame).
    const held = this.pendingEnrollFrame;
    this.pendingEnrollFrame = null;
    if (held) {
      void this.onEnrollFrame(held).catch((err) => this.dispatch(devActions.appendLog(`enroll: ${errText(err)}`)));
    }
    void this.runEnrollment().catch((err) => this.dispatch(devActions.appendLog(`enroll: ${errText(err)}`)));
  }

  private async runEnrollment(): Promise<void> {
    const role = this.authRole();
    const fps = this.authFingerprints();
    if (!role || !fps) return; // should hold on `connected`
    const identity = await this.ensureIdentity();
    if (role !== 'initiator' || this.enrollInitiated) return; // responder waits for enroll-init
    this.enrollInitiated = true;
    this.pairingId = crypto.getRandomValues(new Uint8Array(PAIRING_ID_BYTES));
    const sig = await signEnrollment(identity, this.pairingId, fps.local, fps.remote, 'initiator');
    void this.peer
      ?.send(
        JSON.stringify({
          kind: 'enroll-init',
          pairingId: bytesToHex(this.pairingId),
          pubKey: bytesToHex(identity.publicKey),
          sig: bytesToHex(sig),
        }),
      )
      .catch((err) => this.dispatch(devActions.appendLog(`enroll: send failed (${errText(err)})`)));
  }

  /**
   * Handle an inbound enrollment frame over the authenticated channel.
   *  - enroll-init (responder side): verify the initiator's sig against the SENT pubkey (TOFU —
   *    the channel is authenticated, so we trust the key), pin pairingId → initiatorPubKey, and
   *    reply with our own signed identity (role=responder, same pairingId).
   *  - enroll-ack  (initiator side): verify the responder's sig, pin pairingId → responderPubKey.
   * A signature failure does NOT tear the session down (it's already human/PAKE-authenticated):
   * we skip the pin and log a non-fatal warning. Pins exactly once per connection.
   */
  private async onEnrollFrame(frame: EnrollFrame): Promise<void> {
    // AUTHENTICATED paths only — and `authenticated` is a STATE, not a method. `isAuthenticatedMethod`
    // is true from the first moment of every real session, and the fingerprints it needs are captured
    // at CHANNEL-OPEN, so until the 2026-09-12 audit this handler ran before any authentication: any
    // peer that reached the open DataChannel (which an untrusted server can arrange with no user
    // action at all) could send `enroll-init`, have its own key verified against ITSELF — pure TOFU —
    // and written into the keystore as a pin, then receive our long-term identity key in the ack. That
    // is a planted "known device" that reconnects with no SAS and no human step, plus the strongest
    // cross-session tracker in the system handed to a stranger. Gate on `established`.
    if (!this.established) {
      this.pendingEnrollFrame = frame; // hold until settle, then replay (startEnrollment)
      return;
    }
    if (!this.isAuthenticatedMethod()) return; // authenticated paths only
    if (this.enrollPinned) return; // one pin per connection
    const fps = this.authFingerprints();
    if (!fps) return;

    if (frame.kind === 'enroll-init') {
      const pairingId = hexToBytes(frame.pairingId);
      const peerPub = hexToBytes(frame.pubKey);
      const sig = hexToBytes(frame.sig);
      const ok = await verifyEnrollment(peerPub, pairingId, fps.local, fps.remote, 'initiator', sig);
      if (!ok) {
        this.dispatch(devActions.appendLog('enroll: initiator signature INVALID — not pinning'));
        return;
      }
      // FIRST-WRITE-WINS. `putPin` is an upsert and the pairingId comes straight off the peer's
      // frame, so an authenticated peer could name a pairingId we ALREADY hold and silently replace
      // the pinned key for that pair — which is precisely the SSH-style key-change hard stop this
      // pin exists to trigger. Refuse to overwrite; a genuine re-enrollment mints a fresh id.
      const existing = await this.keystore.getPin(frame.pairingId);
      if (existing && existing.peerPublicKey !== frame.pubKey) {
        this.dispatch(devActions.appendLog('enroll: pairingId already pinned to a DIFFERENT key — refusing to overwrite'));
        return;
      }
      this.enrollPinned = true;
      this.pairingId = pairingId;
      await this.keystore.putPin(frame.pairingId, frame.pubKey);
      this.dispatch(devActions.setPinnedPeer({ pairingId: frame.pairingId, peerPublicKey: frame.pubKey }));
      // Reply with our own (responder) signed identity over the SAME pairingId.
      const identity = await this.ensureIdentity();
      const mySig = await signEnrollment(identity, pairingId, fps.local, fps.remote, 'responder');
      void this.peer
        ?.send(JSON.stringify({ kind: 'enroll-ack', pubKey: bytesToHex(identity.publicKey), sig: bytesToHex(mySig) }))
        .catch((err) => this.dispatch(devActions.appendLog(`enroll: ack send failed (${errText(err)})`)));
      return;
    }

    // enroll-ack — initiator side. We must already hold the pairingId we generated.
    if (!this.pairingId) return;
    const peerPub = hexToBytes(frame.pubKey);
    const sig = hexToBytes(frame.sig);
    const ok = await verifyEnrollment(peerPub, this.pairingId, fps.local, fps.remote, 'responder', sig);
    if (!ok) {
      this.dispatch(devActions.appendLog('enroll: responder signature INVALID — not pinning'));
      return;
    }
    this.enrollPinned = true;
    const pairingIdHex = bytesToHex(this.pairingId);
    await this.keystore.putPin(pairingIdHex, frame.pubKey);
    this.dispatch(devActions.setPinnedPeer({ pairingId: pairingIdHex, peerPublicKey: frame.pubKey }));
  }

  /**
   * Harness "Forget pins / reset identity": wipe the keystore (own identity + all pins) and
   * regenerate a fresh identity. The long-term identity normally SURVIVES sessions/reloads — this
   * is the explicit reset path, separate from per-session dispose().
   */
  async resetIdentity(): Promise<void> {
    await this.keystore.clearAll();
    this.identityPromise = null;
    this.sharedIdentity?.clear();
    this.pairingId = null;
    this.enrollInitiated = false;
    this.enrollPinned = false;
    this.pendingEnrollFrame = null;
    this.pendingReconnectFrames = [];
    this.clearPathAttest();
    this.dispatch(devActions.setPinnedPeer(null));
    await this.publishIdentity(); // generate + show a fresh identity
  }

  /**
   * Words method recovery: discard the current (failed / expired) session and start a fresh one
   * with NEW secret words and a NEW rendezvous. Surfaced as the harness "new words" button after
   * the attempt cap or a TTL expiry. dispose() resets the FSM + counter projection to zero first.
   */
  async regenerate(): Promise<void> {
    this.dispose();
    await this.createWordsSession();
  }

  /**
   * "Retry with relay" — THIS side's user asks for the relay (README § Max-privacy strict model). The
   * pairing that failed for want of a path continues: both sides, each on its own user's tap, meet at
   * the retry rendezvous in Reliable and authenticate the new transport with what the method already
   * holds — the link secret, the CPace key of the failed attempt (no second CPace: that would be a
   * second guess at the words), a SAS run afresh, or the pin under a fresh challenge. Nothing is
   * scanned or typed again and no secret crosses signaling.
   *
   * The only caller is the button. The peer is told over the old socket, if it is still there, so its
   * screen can say that this side waits; that frame starts nothing on the peer (onPeerAsksRelay). TURN
   * credentials are requested when a peer arrives at the rendezvous (beginPairing), not before.
   *
   * Where nothing can be continued — no retry was armed — it starts over instead
   * (startOverWithRelay); in a session that already is the retry it does nothing. The core's own mode is set here; the stored preference is the
   * UI's (prefs.tsx), which the caller switches for this visit.
   */
  async retryWithRelay(): Promise<void> {
    const retry = this.relayRetry;
    // One retry, started once: a second tap while it runs — or after it failed — is not a request
    // to start over (that is startOverWithRelay, behind its own button).
    if (retry?.active) return;
    if (!retry) {
      await this.startOverWithRelay();
      return;
    }
    if (this.peerId) this.signaling?.send(this.peerId, { kind: 'relay-retry' });
    const method = this.method;
    const token = retry.token;
    if (!method || method === 'invite') {
      await this.startOverWithRelay();
      return;
    }
    const keep = {
      isCreator: this.isCreator,
      linkSecret: this.linkSecret,
      sessionKey: this.sessionKey,
      sas: this.sas !== null,
      pairingId: this.reconnect?.pairingId ?? null,
      inviteOrigin: this.inviteOrigin,
    };
    this.dispose();
    const epoch = this.epoch;
    this.privacyMode = 'reliable';
    this.method = method;
    this.inviteOrigin = keep.inviteOrigin; // only the secret of the path that failed came along
    this.isCreator = keep.isCreator; // what "start over" means for this side, should the retry fail
    this.linkSecret = keep.linkSecret;
    this.sessionKey = keep.sessionKey;
    if (keep.sas) this.sas = newSasState(); // fresh nonce: the SAS runs again over the new fingerprints
    if (keep.pairingId) {
      // The same pin, a fresh challenge. No wait timers of its own: the retry rendezvous has one wait.
      this.reconnect = newReconnectState(keep.pairingId);
      this.dispatch(devActions.setReconnect({ active: true, outcome: null }));
    }
    this.relayRetry = {
      token,
      active: true,
      waitTimer: setTimeout(() => this.failRelayRetryNoShow(), relayRetryWaitMs()),
    };
    this.dispatch(connectionActions.relayRetryStarted());
    this.dispatch(connectionActions.joinStarted({ method, room: '' }));
    try {
      this.openSignaling();
      await this.signaling!.connect({ join: token, codeType: 'token' });
    } catch (err) {
      this.failSession(epoch, err);
    }
  }

  /**
   * The fallback of "Retry with relay", and all of it until 2026-11-23: end the session and start a
   * NEW pairing in Reliable. What "start over" means is what this side can do alone: whoever made the
   * invite gets a fresh one (new link, new words, a new room); a reconnect is tried again with the
   * same device; a joiner goes home and waits for the peer's new invite.
   */
  async startOverWithRelay(): Promise<void> {
    const method = this.method;
    const creator = this.isCreator;
    const invite = this.inviteOrigin && creator;
    const pairingIdHex = this.reconnect ? bytesToHex(this.reconnect.pairingId) : null;
    this.dispose();
    this.privacyMode = 'reliable';
    // An invite's creator starts over with a new invite, which the coordinator makes (both waits).
    if (invite && this.hooks.onStartOver) this.hooks.onStartOver();
    else if (pairingIdHex) await this.reconnectTo(pairingIdHex);
    else if (!creator) return;
    else if (method === 'words') await this.createWordsSession();
    else if (method === 'link' || method === 'qr') await this.createLinkSession(method);
    else if (method === 'room') await this.createRoomSession();
  }

  /**
   * The page is going away for good (tab closed, reload, navigation — App.tsx calls this on a
   * non-persisted `pagehide`). Close the transport OURSELVES, so the other side hears it now instead
   * of from ICE consent failure. Without this a closed tab left the survivor waiting exactly as long as
   * a crashed one — 16.5 s on Chrome 154, 2026-09-27 — as if the tab went without any WebRTC teardown;
   * with it, 41 ms (tests/e2e/connection-lost.spec.ts logs the figure). Sends nothing at the
   * application level — the peer's own loss path names what happened — and touches no state here:
   * the page is being torn down anyway.
   */
  closeOnPageHide(): void {
    this.peer?.close();
    if (this.invite && this.isCreator) this.signaling?.destroyRoom(); // both names, now
    this.signaling?.close();
  }

  /** Tear everything down and reset state (cancel / session end / failure). */
  dispose(): void {
    this.sender?.cancel();
    this.receiver?.cancel();
    this.sender = null;
    this.receiver = null;
    this.pendingOffer = null;
    this.planningOffer = false;
    this.dropPendingSave();
    this.peer?.close();
    // An invite's names are freed by `destroy` at once, by a plain close only once the server has
    // seen it — so the destroy goes first (README § Invite — one link and one set of words for one receiver).
    if (this.invite && this.isCreator) this.signaling?.destroyRoom();
    this.signaling?.close();
    this.peer = null;
    this.clearPendingPeerSignals();
    this.signaling = null;
    this.selfId = null;
    this.peerId = null;
    this.members.clear();
    this.isCreator = false;
    this.established = false;
    this.channelOpen = false;
    this.ended = false;
    this.epoch += 1;
    this.signalingGone = null;
    this.clearInterruptTimer();
    this.clearRelayRetryWait();
    this.relayRetry = null;
    this.peerAsksRelay = false;
    this.natCheckStarted = false;
    this.natCheckRun += 1;
    this.invite = null; // both reserved secrets go with the session
    this.inviteOrigin = false;
    this.lastCloseCode = null;
    // words-method state
    this.method = null;
    if (this.sas?.timer != null) clearTimeout(this.sas.timer); // disarm a pending SAS timeout
    this.sas = null; // room-method (SAS) state
    if (this.reconnect?.timer != null) clearTimeout(this.reconnect.timer); // disarm the reconnect deadline
    this.clearReconnectWait();
    this.reconnect = null; // reconnect (4b-ii) state
    this.forgedIdentityPromise = null; // DEV/TEST forged key (if any) is per-session
    this.role = null;
    this.pendingSecretWords = null;
    this.prs = null;
    // link/qr (5b) state
    this.linkSecret = null;
    this.linkSecretEncoded = null;
    this.linkSettled = false;
    this.cpaceState = null;
    this.sessionKey = null;
    this.confirmFps = null;
    this.peerConfirmTag = null;
    this.confirmSettled = false;
    this.clearConfirmTimeout();
    this.rendezvous = null;
    this.waitingInRoom = false;
    this.attemptCount = 0;
    this.attemptResolved = false;
    // per-session enrollment state (the long-term identity + keystore intentionally PERSIST)
    this.pairingId = null;
    this.enrollInitiated = false;
    this.enrollPinned = false;
    this.pendingEnrollFrame = null;
    this.pendingReconnectFrames = [];
    this.clearPathAttest();
    this.dispatch(connectionActions.reset());
    this.dispatch(transferActions.reset());
    this.dispatch(devActions.reset());
    // devActions.reset() cleared the projected own pubkey — re-surface it (identity outlives the session).
    void this.publishIdentity();
  }
}

export function createSessionController(dispatch: AppDispatch): SessionController {
  return new SessionController(dispatch);
}
