import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Shared e2e helpers for the REAL, status-driven screens (the dev harness is gone).
 *
 * The home (no URL router — local view state), in the order the screen has it:
 *   - join by room code: `room-sas-input` + `join-room-sas-btn`;
 *   - join by link: `link-input` + `link-join-btn`, or `link-paste-btn` (reads the clipboard; a valid
 *     link joins at once); an invalid one fills `link-error` and Paste becomes `link-clear-btn`;
 *   - join by the words: `enter-words-btn` opens five fields (`word-input-N`) in its place — no Connect
 *     button: the join starts when the fifth field holds a list word; `words-error` names the bad ones;
 *   - `scan-qr-btn` opens the viewfinder in its place;
 *   - on a phone or a tablet (`data-device="touch"` on the app root) `invite-btn` opens the Invite
 *     screen (`invite`): `link-url`, the words (`invite-words`, the plain phrase), the room
 *     (`invite-room-code`), `invite-attempts`, `invite-back-btn`;
 *   - on a computer (`data-device="desktop"`) there is neither: the same codes, under the same
 *     testids, are made when the page opens and sit in the home's Invite column (`home-invite`).
 * Which one a page is: the pointer at load (`pointer: coarse` → touch); the DEV-only `?pointer=coarse`
 * / `?pointer=fine` picks either on any engine. The engine projects (chromium, firefox, webkit,
 * interop) are computers, `mobile-webkit` a phone.
 * While the creator only waits, its `status` stays `idle` — the coordinator's waits live in the invite
 * slice, not in `connection`. An attempt through the invite drives `connection` as before.
 * Reconnect (`reconnect-btn` per device) sits on the home when a device is paired.
 *
 * The SAS confirmation is ASYMMETRIC "pick from 3 phrases":
 *   - the READER sees its phrase (`sas-words`) and reads it aloud; it has NO options, only
 *     a "my peer found it" confirm (`sas-reader-confirm`) and an abort (`sas-reader-abort`);
 *   - the PICKER is BLIND — it has NO `sas-words`, only three look-alike options
 *     (`sas-option-N`) + confirm (`sas-confirm-btn`) / "none match" (`sas-nomatch-btn`).
 * In a real comparison the picker hears the reader; the e2e simulates that by reading the reader's
 * phrase (cross-page) and clicking the matching option on the (blind) picker.
 */

/**
 * Origin the app is served on, mirroring playwright.config's VITE_PORT (`E2E_VITE_PORT`). Tests that
 * open their OWN browser context do NOT inherit `use.baseURL`, so they must build absolute URLs —
 * and a hardcoded port here silently breaks every one of them the moment the port moves (which it
 * must on a host already serving something on 5173).
 */
export const BASE = `http://localhost:${process.env.E2E_VITE_PORT ?? '5173'}`;

/**
 * Which Chromium to drive. Default is the installed Google Chrome (`channel: 'chrome'`), but a
 * machine may have a different Chromium build and no Chrome at all — Brave, Chromium itself, Edge.
 *   E2E_CHROME_PATH=/path/to/binary   → launch that binary (Brave: the app's MacOS/… executable)
 *   E2E_CHROME_CHANNEL=msedge         → a channel Playwright knows
 *   E2E_CHROME_CHANNEL=               → empty: Playwright's own bundled Chromium
 * A path wins over a channel, because the two cannot be combined.
 */
/**
 * Forward a page's console to the test output when E2E_PAGE_LOGS=1. Off by default (the app is
 * chatty in dev), but without it a failure that lives INSIDE the page — a handshake that never
 * completes, an exception in a callback — is invisible: Playwright only shows the assertion that
 * timed out. Label it so two tabs can be told apart.
 */
export function forwardConsole(page: Page, label: string): void {
  if (process.env.E2E_PAGE_LOGS !== '1') return;
  page.on('console', (m) => console.log(`[${label}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => console.log(`[${label}] pageerror: ${e.message}`));
}

export const CHROME_PATH = process.env.E2E_CHROME_PATH ?? '';
export const CHROME_CHANNEL = CHROME_PATH ? '' : (process.env.E2E_CHROME_CHANNEL ?? 'chrome');

const norm = (s: string | null): string => (s ?? '').trim().replace(/\s+/g, ' ');

export interface InviteCodes {
  /** `<origin>/#<token>.<S>` */
  link: string;
  /** [public word, 4 secret words] */
  words: string[];
  /** the 4-digit room */
  room: string;
}

/** Whether a page has the desktop home (codes on the home) or the touch one (Invite someone). */
export async function isDesktop(page: Page): Promise<boolean> {
  const root = page.locator('[data-device]');
  await expect(root).toHaveCount(1);
  return (await root.getAttribute('data-device')) === 'desktop';
}

/** Where a tab shows its codes: the Invite screen, or the desktop home's Invite column. */
export async function codesView(page: Page): Promise<Locator> {
  return page.getByTestId((await isDesktop(page)) ? 'home-invite' : 'invite');
}

/** The codes on a tab — its Invite screen, or the desktop home's Invite column — once both parts are
 *  there. */
export async function readInvite(page: Page): Promise<InviteCodes> {
  await expect(await codesView(page)).toBeVisible();
  // #<token>.<S>: both halves are 16-byte base64url (22 chars). The token is unguessable, so a stray
  // peer can't race the intended 1:1 — interloper-resistance is structural.
  await expect(page.getByTestId('link-url')).toHaveText(/#[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/, {
    timeout: 30_000,
  });
  await expect(page.getByTestId('invite-room-code')).toHaveText(/^\d{4}$/, { timeout: 30_000 });
  const link = norm(await page.getByTestId('link-url').textContent());
  const words = norm(await page.getByTestId('invite-words').textContent())
    .split(' ')
    .filter(Boolean);
  expect(words).toHaveLength(5);
  const room = norm(await page.getByTestId('invite-room-code').textContent());
  return { link, words, room };
}

/** A's codes: on a phone it taps "Invite someone" and reads the Invite screen; on a computer it reads
 *  the home, where they were made when the page opened — no click. A stays `idle` meanwhile. */
export async function openInvite(page: Page): Promise<InviteCodes> {
  if (!(await isDesktop(page))) await page.getByTestId('invite-btn').click();
  const codes = await readInvite(page);
  await expect(page.getByTestId('status')).toHaveText('idle');
  return codes;
}

/** A opens an invite; returns its five words. */
export async function createWords(page: Page): Promise<string[]> {
  return (await openInvite(page)).words;
}

/** A opens an invite; returns its one-time link. `_kind` only names which receive path the caller
 *  will drive (the QR encodes exactly this link). */
export async function createLink(page: Page, _kind: 'link' | 'qr' = 'link'): Promise<string> {
  return (await openInvite(page)).link;
}

/** A opens an invite; returns its 4-digit room. A is in the lobby once somebody enters the room. */
export async function createSasRoom(page: Page): Promise<string> {
  return (await openInvite(page)).room;
}

/**
 * B types a 5-word credential into the five fields that open in place of "Enter code words". Each
 * field is an autocomplete over the full list; on a pointer device the completion is inline and Enter
 * accepts it, which leaves the exact word in the field and moves focus on. There is no Connect button:
 * the join starts by itself once the fifth field holds a list word.
 */
export async function pickWords(page: Page, words: string[]): Promise<void> {
  await page.getByTestId('enter-words-btn').click();
  for (let i = 0; i < words.length; i++) {
    const field = page.getByTestId(`word-input-${i}`);
    await field.fill(words[i]);
    if (i === words.length - 1) break; // the set is complete: the join has started, the fields hold
    await field.press('Enter');
    await expect(field).toHaveValue(words[i]);
  }
}

/** The `#<token>.<S>` fragment of a link (what the joiner's page load consumes). */
export function fragmentOf(link: string): string {
  return link.slice(link.indexOf('#'));
}

/**
 * B joins by putting the link into the home's link field: `paste` taps Paste over a clipboard holding
 * the link (the engine must grant `clipboard-read` — Chromium, with the permission granted here),
 * `type` types it and taps Join.
 */
export async function setClipboard(page: Page, text: string): Promise<void> {
  if (page.context().browser()?.browserType().name() === 'chromium') {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate((t) => navigator.clipboard.writeText(t), text);
    return;
  }
  await page.evaluate((t) => {
    Clipboard.prototype.readText = async () => t;
  }, text);
}

export async function joinByLinkField(page: Page, link: string, how: 'paste' | 'type' = 'type'): Promise<void> {
  if (how === 'paste') {
    await setClipboard(page, link);
    await page.getByTestId('link-paste-btn').click();
    return;
  }
  await page.getByTestId('link-input').fill(link);
  await page.getByTestId('link-join-btn').click();
}

/** B joins a SAS room by code (the join-by-code input on the landing). B lands in the LOBBY
 *  (awaitingPeer), exactly like the creator — pairing begins only when someone picks. */
export async function joinSasRoom(page: Page, code: string): Promise<void> {
  await page.getByTestId('room-sas-input').fill(code);
  await page.getByTestId('join-room-sas-btn').click();
}

/** Read a tab's own readable signaling id (from the DEV diagnostics `self-id`). Used to target a
 *  specific peer's "Connect" button in another tab's lobby roster. */
export async function readSelfId(page: Page): Promise<string> {
  await expect(page.getByTestId('self-id')).toHaveText(/\S+-\S+/, { timeout: 30_000 });
  return norm(await page.getByTestId('self-id').textContent());
}

/** In a SAS-room LOBBY, have `picker` connect to the peer whose readable id is `targetId` (click that
 *  roster row's "Connect"). Triggers the 1:1 pairing handshake (pair-request → offer by id-role). */
export async function lobbyConnect(picker: Page, targetId: string): Promise<void> {
  await picker.getByTestId(`lobby-connect-${targetId}`).click();
}

/**
 * Start the 1:1 pairing in a SAS-room LOBBY and decide which tab is the SAS READER vs PICKER.
 *
 * The room method is now a mesh LOBBY: both peers sit in `awaitingPeer` seeing a roster, and pairing
 * begins only on a human PICK. So this first makes `a` connect to `b` (by b's readable id), then
 * resolves the asymmetric roles. The role is fixed PER PAIR from the SAS material (see
 * core/sasRole.ts), NOT "creator = reader", so either tab may be the reader; we detect it by which
 * one renders its phrase (`sas-words`). Works for ANY pair, including joiner↔joiner (pass the two
 * joiner tabs).
 */
export async function resolveSasParties(a: Page, b: Page): Promise<{ reader: Page; picker: Page }> {
  // Both peers are in the lobby; `a` picks `b`. (Pre-lobby this pairing was automatic.)
  await expect(b.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 60_000 });
  await lobbyConnect(a, await readSelfId(b));
  await expect(a.getByTestId('status')).toHaveText('awaitingSas', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('awaitingSas', { timeout: 60_000 });
  const aIsReader = (await a.getByTestId('sas-words').count()) > 0;
  return aIsReader ? { reader: a, picker: b } : { reader: b, picker: a };
}

/**
 * Assert the asymmetric SAS choreography and return the reader's phrase:
 *   - the READER shows its 3-word phrase (`sas-words`);
 *   - the PICKER is BLIND (NO `sas-words`) and shows three options that INCLUDE the reader's phrase
 *     (proving both sides derived the same phrase via the channel binding).
 */
export async function expectSas(reader: Page, picker: Page): Promise<string> {
  await expect(reader.getByTestId('status')).toHaveText('awaitingSas', { timeout: 60_000 });
  await expect(picker.getByTestId('status')).toHaveText('awaitingSas', { timeout: 60_000 });
  const phrase = norm(await reader.getByTestId('sas-words').textContent());
  expect(phrase.split(' ').filter(Boolean)).toHaveLength(3); // 3 EFF short #2 words
  // the picker must NOT expose the real phrase anywhere — it is blind, only 3 look-alike options
  await expect(picker.getByTestId('sas-words')).toHaveCount(0);
  const opts = await Promise.all(
    [0, 1, 2].map((i) => picker.getByTestId(`sas-option-${i}`).textContent()),
  );
  expect(opts.map(norm)).toContain(phrase); // channel binding: picker derived the same phrase
  return phrase;
}

/**
 * Confirm the SAS the way a correct human pair does: the reader reads its phrase; the (blind) picker
 * selects the option matching what it hears, then both confirm. ok=true is sent on the picker only
 * because it selects the real phrase (sasSelectionOk); the reader confirms its peer found it.
 */
export async function confirmSas(reader: Page, picker: Page): Promise<void> {
  const phrase = await expectSas(reader, picker);
  let clicked = false;
  for (let i = 0; i < 3; i++) {
    if (norm(await picker.getByTestId(`sas-option-${i}`).textContent()) === phrase) {
      await picker.getByTestId(`sas-option-${i}`).click(); // picker identifies the heard phrase
      clicked = true;
      break;
    }
  }
  expect(clicked, "the reader's phrase must be one of the picker's three options").toBe(true);
  await reader.getByTestId('sas-reader-confirm').click();
  await picker.getByTestId('sas-confirm-btn').click();
}

// ── reconnect flow (shared: reconnect.spec + ws-close.spec) ───────────────────
// Lifted out of reconnect.spec so a second suite can drive a reconnect session without copying a
// twelve-line ritual — and so the two can never drift into testing subtly different flows.

export async function enrollViaSas(a: Page, b: Page): Promise<void> {
  const code = await createSasRoom(a);
  await joinSasRoom(b, code);

  // Asymmetric SAS: one side READS its phrase, the other is the BLIND picker. The role is fixed by
  // the SAS material (not by who created the room), so resolve it at runtime → both confirm →
  // authenticated connected → enrollment pins.
  const { reader, picker } = await resolveSasParties(a, b);
  await confirmSas(reader, picker);
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });

  // Enrollment pinned the peer on both sides (each holds the other's 32-byte key under a pairingId).
  await expect(a.getByTestId('pinned-peer-pubkey')).toHaveText(/^[0-9a-f]{64}$/, {
    timeout: 30_000,
  });
  await expect(b.getByTestId('pinned-peer-pubkey')).toHaveText(/^[0-9a-f]{64}$/, {
    timeout: 30_000,
  });
}

export async function leaveSession(page: Page): Promise<void> {
  await page.getByTestId('close-channel-btn').or(page.getByTestId('reset-btn')).click();
}

export async function resetBoth(a: Page, b: Page): Promise<void> {
  await a.getByTestId('close-channel-btn').click();
  await leaveSession(b);
  await expect(a.getByTestId('status')).toHaveText('idle');
  await expect(b.getByTestId('status')).toHaveText('idle');
}

/** Codeless reconnect: each side taps Reconnect on the other's row and they meet at the derived
 *  rendezvous. No code is shown or typed; A waits on the wait screen until B taps. Order does not
 *  matter (see reconnect.spec.ts) — A first here so the wait screen is asserted along the way. */
export async function startReconnect(a: Page, b: Page): Promise<void> {
  await a.getByTestId('reconnect-btn').click();
  await expect(a.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  await expect(a.getByTestId('reconnect-waiting')).toBeVisible();
  await expect(a.getByTestId('room-code')).toHaveCount(0); // nothing to carry — no code, ever
  await b.getByTestId('reconnect-btn').click();
}

/**
 * Runs in the page, before the app: every value the status beacon (`status`) ever shows, in order,
 * in `window.__statuses`. "Idle now" says nothing about what came before — a creator whose attempt
 * failed is reset to idle — so a test that must prove a side never reached `connected` reads this.
 */
export function recordStatuses(): void {
  const w = window as unknown as { __statuses: string[] };
  w.__statuses = [];
  const take = (): void => {
    const v = document.querySelector('[data-testid="status"]')?.textContent ?? null;
    if (v !== null && w.__statuses[w.__statuses.length - 1] !== v) w.__statuses.push(v);
  };
  const start = (): void => {
    take();
    new MutationObserver(take).observe(document.body, { subtree: true, childList: true, characterData: true });
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
}

/** What `recordStatuses` saw on this page. */
export async function statusesOf(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __statuses?: string[] }).__statuses ?? []);
}
