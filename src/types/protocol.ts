import { z } from 'zod';

/**
 * Signaling frames (server <-> peer). The signaling server is UNTRUSTED, so every
 * inbound frame is validated against these schemas before we act on it — we never
 * trust the shape of what the server relays.
 *
 * Outbound from a peer is always: { type: 'signal', to: <peerId>, data: <opaque> }.
 * The server stamps `from` itself (no source spoofing).
 */
/**
 * A peer in the room roster (mesh lobby — room method). `id` is the readable signaling label (a
 * LABEL, not identity); `joinedAt` is the server's clock at join. Neither authenticates anything (the
 * SAS does) — it is display metadata for the human picking whom to pair with. The server is UNTRUSTED,
 * so it is validated here before reaching the store/UI.
 *
 * There used to be a third field, `device` — a coarse "Desktop" / "Mobile" the client sent on connect.
 * Removed 2026-09-27 (owner's decision): since the 2026-09-26 redesign no screen showed it, so it was
 * pure metadata handed to the untrusted server. A server that still sends it is harmless: zod strips
 * the unknown key.
 */
/** Bounds on every server-supplied string. The honest server mints short ids; a MALICIOUS one does
 *  not, and these land in the roster and on screen. Unbounded `z.string()` let it push megabyte
 *  strings into the store for layout/memory abuse — cheap to refuse at the boundary that exists for
 *  exactly this. (2026-09-12 audit.) */
const ID_MAX = 64;
const ROOM_MAX = 64; // 4-digit room, a word, or a 22-char base64url token
const REASON_MAX = 256;

export const peerInfoSchema = z.object({
  id: z.string().max(ID_MAX),
  joinedAt: z.number(),
});
export type PeerInfo = z.infer<typeof peerInfoSchema>;

export const welcomeSchema = z.object({
  type: z.literal('welcome'),
  selfId: z.string().max(ID_MAX),
  room: z.string().max(ROOM_MAX),
  peers: z.array(peerInfoSchema).max(64),
});

/**
 * `via` — only in an invite room (`codeType=invite`) and only to its creator: which of the room's two
 * names the newcomer used, the word or the token. The creator picks the one secret it pairs with from
 * it. A hint from the UNTRUSTED server and nothing more: a lie about it can only make the attempt fail
 * (README § Invite — one link and one set of words for one receiver).
 */
export const inviteViaSchema = z.enum(['word', 'token']);
export type InviteVia = z.infer<typeof inviteViaSchema>;

export const peerJoinedSchema = z.object({
  type: z.literal('peer-joined'),
  peerId: z.string().max(ID_MAX),
  joinedAt: z.number(),
  via: inviteViaSchema.optional(),
});

export const peerLeftSchema = z.object({
  type: z.literal('peer-left'),
  peerId: z.string().max(ID_MAX),
});

export const signalSchema = z.object({
  type: z.literal('signal'),
  from: z.string().max(ID_MAX),
  data: z.unknown(),
});

/**
 * The server invalidated our word room (words method): TTL expiry (`reason: 'expired'`) or the
 * creator's destroy command (`reason: 'destroyed'`). The client treats either as "room gone".
 */
export const roomClosedSchema = z.object({
  type: z.literal('room-closed'),
  reason: z.string().max(REASON_MAX),
});

/**
 * The server's reply to a `turn-request` (step 6d, Reliable mode): short-lived coturn credentials
 * (`use-auth-secret` scheme) so a pair that can't connect directly can fall back through a relay.
 * The server is UNTRUSTED, so this is validated before the client feeds it into `iceServers`. An
 * empty `urls` means TURN is unconfigured/undeployed → the client stays direct-only (it ignores
 * username/credential when urls is empty). `ttl` is informational (the username embeds the expiry).
 */
export const turnCredentialsSchema = z.object({
  type: z.literal('turn-credentials'),
  urls: z.array(z.string()),
  username: z.string(),
  credential: z.string(),
  ttl: z.number(),
});

export const serverMessageSchema = z.discriminatedUnion('type', [
  welcomeSchema,
  peerJoinedSchema,
  peerLeftSchema,
  signalSchema,
  roomClosedSchema,
  turnCredentialsSchema,
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type SignalMessage = z.infer<typeof signalSchema>;
