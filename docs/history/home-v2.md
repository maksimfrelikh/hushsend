# The new home — one invite, the room beside it, a desktop home (2026-11-27 … 2026-11-30)

A dated record, written on 2026-11-30 when the work was done on branch `home-v2` of both repositories
and NOT deployed: the live site still served `main`. What was true on that date; the current state is
in [README.md](../../README.md) — § Invite — one link and one set of words for one receiver, § UI,
§ Risk 7, the owner's decisions on the new home in § Decisions.

## Why

The home of 2026-09-26 made the user pick a method first — a link or a QR, words, a room — and each
had a screen of its own (Method, Share, the words screen, Scan). The owner reopened that set
(2026-11-27): one screen, nothing to choose; the link, its QR and the words as ONE invitation that
reaches one guest by whichever way he comes; the 4-digit room beside it; and on a computer, the codes
already there when the page opens. The decisions are in README § Decisions; they reverse the screen
set § UI had marked "do not relitigate".

## What was done, by stage

**1 · Server (hush-signaling-server `4b9e456`, `7ca4caf`, `9df4c33`, 2026-11-29).**
`codeType=invite`: one strictly 1:1 room under a token the client brings plus a word the server
allocates (an entry in a separate `aliases` map, so `MAX_ROOMS` counts rooms), joined by the existing
word and token paths; `peer-joined` tells the creator which name the newcomer used (`via`); close
4012 `token taken`. `kick {peerId}`: the creator of a managed 1:1 room frees its one seat (4013
`removed`) without ending the room — after a failed attempt the next guest can come in. Creator rights
(`destroy`, `kick`, `via`) bound to the creator's socket, not its readable id. New defaults:
`INVITE_ROOM_TTL_MS` 630 s from create, `ROOM_TTL_MS` 180 → 630 s (idle), `MAX_CONNS_PER_IP` 20 → 64,
`MAX_ROOMS` 2000 → 10 000; the per-IP attempt limit split into joins by a guessable code (`IP_RL_MAX`
60) and creates plus token joins (`IP_CREATE_RL_MAX` 120, new). Deploy order: the server first.

**2 · The invite and the coordinator (client `0482113`, `9a327a9`, `73b96a1`, 2026-11-29).**
`SessionController.createInviteSession` holds the link secret and four secret words in reserve; at the
start of each attempt `via` puts exactly one of them into the working fields and the existing words or
link path runs it (no `via`, or both secrets, or neither: refused and counted). One counter for both
names, a `kick` after each failure, `destroy` at the cap. `InviteCoordinator` (`src/core/invite/`)
became what `useSession()` returns: a controller for the invite, one for the 4-digit room, one for
every entry, and the one the screen follows; the waiting controllers dispatch through a lens into the
new `invite` slice, so `connection` stays `idle` while only waiting. The hush-signaling-server pin
moved to `9df4c33`.

**3 · The touch home and the Invite screen (`1fe8d48`, `ee07f15`, `3440f38`, 2026-11-29/30).**
The home joins in place — the room code, the link with Paste, "Enter code words" and "Scan a QR code"
opening where their buttons were — and "Invite someone" shows every code at once on the Invite
screen. The Method, Share, words and scan screens were deleted. The rule of what ends an invite as
compromised was set and then narrowed (below).

**4 · The desktop home (`e3e96c4`, `c405aaa`, `2b371fd`, `06f6022`, 2026-11-30).** A page whose
pointer is not coarse at load has no "Invite someone": it makes the codes when it is idle with no code
block, beside the join block, in two columns from 960 px; after a session that connected it makes
none by itself ("New codes"), so the server does not learn when the session ended.

**5 · The gates (`e6476a9`, `20d0211`, `e86095c`, `328cf24`, `d83f402`, `2808601`, 2026-11-30).** The
axe and screenshot scenes for both homes and the Invite screen, the e2e on every engine, the NAT suite
— numbers and findings in the [2026-11-30 run](../test-runs/2026-11-30.md).

**6 · The documents (2026-11-30).** README brought to the new state as a whole — the threat model's
§ Risk 7, the decisions, the open items, the test plan's Phase G — and the server's README, `.env`
template and runbook.

## What the reviews found, and how each was closed

- **A phantom pairing at the waiting room** (review of stage 2). The 4-digit room waits beside the
  invite; a forged `pair-request` into it — while waiting, or with an invite attempt under way —
  started a SECOND pairing on the page beside the invite's. Closed: the room pairs only as the
  session on screen (its hook refuses otherwise, answering `busy`), and a `pair-request` from an id
  the server never announced in the room starts nothing. One pairing per page.
- **Cancel on the SAS screen hung** (stage 2). A lobby pick cancelled on the SAS screen, or a `busy`
  from the engaged peer there, put the core back in the lobby while the store stayed on the SAS words
  of a pairing that no longer existed. Closed: `awaitingSas → awaitingPeer` is a legal transition and
  `returnToLobby` clears the words; `roomReady` clears what the last pairing left the same way.
- **The `path-attest` frame of a failed attempt** (stage 2). A frame held before settle survived the
  attempt it came in, so a failed joiner's `path-attest` decided the verdict of the NEXT,
  authenticated pairing of a words creator, whose own frame was then ignored. Closed: a failed attempt
  drops its held `path-attest` and `enroll-*` frames and the attestation state (`forgetAttemptFrames`,
  in every teardown that lets the side wait for another peer).
- **A stranger with the public word, and the terminal rule narrowed** (stages 3, `ee07f15` →
  `3440f38`). The first rule ended the invite as compromised on any refused description or
  key-confirmation mismatch, by either name. On the word path that handed anyone with the public word
  a way to destroy somebody else's invite in ONE try: CPace does not fail early on a wrong password and
  the descriptions cross before the key-confirmation. Narrowed the same morning: only the LINK path
  (whose 128-bit token only the link's holder and the server know) ends the invite for good; on the
  word path a doctored description is one counted attempt, as a wrong guess is. Not closed, and
  recorded as an accepted risk: in Max privacy a stranger with the word can still end the invite once
  by letting ICE fail, which the creator cannot tell from an honest guest behind an unfriendly NAT
  (README § Risk 7).
- **Back on expired codes** (stage 3). Back left an expired or lost block in place, so the Invite
  screen came back by itself; an entry made while the codes were expired had the same effect. Closed:
  Back (`cancelInvite`) and every entry empty the block whatever its state.
- **Codes in background tabs** (review of stage 4). A tab opened in the background or prerendered made
  its codes at once — the server learned of a page nobody had looked at, and held two sockets of the
  address's budget for it. Closed: codes are made only while the page is visible; a hidden tab makes
  them when first shown, and codes already made stay when it is hidden.
- **The stuck guest** (stage 4). A guest who came through the codes and then went silent held the
  creator on the Connecting screen until the pairing's 120 s deadline — and the next guest could do
  the same, ten times. Closed: while an attempt through the codes is under way the Connecting screen
  has a quiet Cancel (`cancelAttempt`, counted, back to the same codes), on a phone and on a computer.
- Smaller, from the same reviews: a mismatch whose channel closed inside its own teardown was counted
  twice (now once); only an unreachable server holds the desktop join block — a create the server
  REFUSED (a 4xxx close, 1011, 1013, a server from before invites) leaves joining and Reconnect live,
  since a join draws on another budget; "Forget pinned devices" closes both waits first and makes no
  codes until the keystore is wiped, so a guest arriving in that window cannot pin a key after it;
  "Close channel" got a testid of its own.

## Found by the gates

- Under reduced motion a held entry's Cancel did not take the focus, and closing the word fields or the
  viewfinder left the focus on the body (`06f6022`).
- A desktop page's codes drew from the seeded random before the SAS picker did, which moved the decoys
  in eight screenshots; the words failure scenes had to be the creator's own session to offer "New
  words" (`20d0211`).
- A full-page capture drops the touch emulation and passes through a 1px-wide viewport, which folded
  the desktop home and closed its open popover; the home scenes are captured by growing the viewport
  (`328cf24`).
- On Firefox a guest by the link whose owner closed the tab can read the direct failure (its ICE sees
  the closed tab before the server closes the room); that e2e case is skipped on Firefox with the
  reason (`e86095c`).

## Left open on 2026-11-30

In README § Backlog, "The new home — open": no real device has run the new home; the failure screens'
copy still speaks of separate words, links and rooms; a refused create reads as a lost network; a long
word breaks at 200 % text size; Cancel of one's own entry only during the hold; no e2e of the `qr`
method through a camera; a keystore wipe that never finishes leaves the desktop home without codes;
several tabs; a stranger in the room ending the invite; and the server-side items (word space per IP,
IPv6 by /64, word choice on a miss, monitoring, the kicked socket's slot, a word-exhaustion test),
recorded in hush-signaling-server's README.
