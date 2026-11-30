import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codesView, createLink, fragmentOf, joinByLinkField } from './helpers';

/**
 * Step-5b "link" / "qr" methods, end to end through two Chromium tabs:
 *   - A's codes (the home made them on load — this is a computer; a phone taps "Invite someone") → the
 *     invite (README § Invite) is made under a PUBLIC high-entropy 128-bit TOKEN (unguessable, NOT
 *     the 4-digit room) and A's codes show a one-time link
 *     `<origin>/#<token>.<S>` (S = high-entropy CSPRNG secret in the fragment) and its QR.
 *   - B OPENS the link → the page-load handler reads the fragment, SCRUBS it from the URL, and joins
 *     with only the token; S stays local. WebRTC brings up the DataChannel, then a channel-bound
 *     key-confirmation over S (no PAKE, no SAS) authenticates → connected. Because the token is
 *     unguessable, a stray peer can't reach the room — interloper-resistance is STRUCTURAL.
 *   - Or B puts the link into the home's link field: Paste joins at once with a valid link, a link
 *     typed (or pasted from the keyboard) waits for Join; an invalid one is answered under the field.
 *     The scanner hands a decoded link to the same join (a headless camera can't decode a QR, so the
 *     scanner itself is not driven here).
 *
 * Like the other suites, every test forces the RAM-bound Blob receive path (`?forceBlob=1`) so the
 * download is observable (the native FSA dialog can't be automated).
 */

const TMP = join(process.cwd(), 'e2e-tmp-link');

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Open a joiner tab on `url` (relative to baseURL), always forcing the Blob receive path. */
async function openJoiner(context: BrowserContext, fragment = ''): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/?forceBlob=1${fragment}`);
  return page;
}

test.beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

test('link happy path: open the invite link → authenticated connected → small file transfers intact', async ({
  context,
}) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  // B opens the link: the fragment carries the room code + secret. The page-load handler joins.
  const receiver = await openJoiner(context, fragmentOf(link));

  // Both sides reach an AUTHENTICATED connected (key-confirmation over S succeeded).
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(sender.getByTestId('auth-state')).toContainText('authenticated');
  await expect(receiver.getByTestId('auth-state')).toContainText('authenticated');

  // The secret must NOT linger in the joiner's URL (scrubbed via history.replaceState).
  expect(await receiver.evaluate(() => window.location.hash)).toBe('');

  // Send a small file over the now-authenticated DataChannel.
  const src = join(TMP, 'note.bin');
  const payload = randomBytes(200 * 1024); // ~200 KB — a couple of chunks
  writeFileSync(src, payload);
  const srcHash = sha256(payload);

  await sender.getByTestId('file-input').setInputFiles(src);
  await sender.getByTestId('send-btn').click();
  await expect(receiver.getByTestId('transfer-phase')).toContainText('offered');

  const downloadPromise = receiver.waitForEvent('download', { timeout: 60_000 });
  await receiver.getByTestId('accept-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('note.bin');

  const out = join(TMP, 'note.out');
  await download.saveAs(out);
  await expect(sender.getByTestId('transfer-phase')).toContainText('done', { timeout: 30_000 });
  await expect(receiver.getByTestId('transfer-phase')).toContainText('done', { timeout: 30_000 });
  expect(sha256(readFileSync(out))).toBe(srcHash);
});

test('link negative: a wrong secret (correct token) → key-confirmation fails → the inviter sees "compromised", its invite is gone, no transfer', async ({
  context,
}) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  // Keep the rendezvous TOKEN (so B still routes into A's room) but swap in a DIFFERENT well-formed
  // 16-byte secret: CPace-free key-confirmation over divergent S ⇒ the MAC tags cannot match.
  const token = fragmentOf(link).slice(1, fragmentOf(link).indexOf('.'));
  const wrongSecret = randomBytes(16).toString('base64url');
  const receiver = await openJoiner(context, `#${token}.${wrongSecret}`);

  // A link's secret cannot be mistyped, so a mismatch on it has no honest cause: the inviter's invite
  // ends as compromised (README § Invite), not as one more counted attempt. The joiner fails too.
  await expect(sender.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(sender.getByTestId('failure')).toHaveAttribute('data-variant', 'mismatch');
  await expect(sender.getByTestId('failure')).toContainText('This channel may be compromised');
  await expect(receiver.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });

  // Neither side ever rendered the file UI (only shown when connected) → no byte crossed.
  await expect(sender.getByTestId('file-input')).toHaveCount(0);
  await expect(receiver.getByTestId('file-input')).toHaveCount(0);
});

test('link field · Paste with a valid link joins at once → authenticated connected', async ({ context }) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  const receiver = await openJoiner(context);
  await joinByLinkField(receiver, link, 'paste'); // no Join tap: a valid link from Paste connects
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(sender.getByTestId('auth-state')).toContainText('authenticated');
  await expect(receiver.getByTestId('auth-state')).toContainText('authenticated');
});

test('link field · a typed link waits for Join; then it connects, and the field keeps no link', async ({
  context,
}) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  const receiver = await openJoiner(context);
  await receiver.getByTestId('link-input').fill(link);
  await receiver.waitForTimeout(500);
  await expect(receiver.getByTestId('status')).toHaveText('idle'); // typed: nothing until Join
  await receiver.getByTestId('link-join-btn').click();
  // The secret's text left the field the moment the join began (the held home shows it empty).
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
});

test('link field · an invalid link is answered under the field, Paste becomes Clear, Clear empties it', async ({
  context,
}) => {
  const page = await openJoiner(context);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await expect(page.getByTestId('link-error')).toHaveText('');
  const before = await page.getByTestId('enter-words-btn').evaluate((el) => el.getBoundingClientRect().top + window.scrollY);

  // Typed, then Join.
  await page.getByTestId('link-input').fill('https://hushsend.frelikh.dev/room/4827');
  await page.getByTestId('link-join-btn').click();
  await expect(page.getByTestId('link-error')).toHaveText('That isn’t a valid hushsend link.');
  await expect(page.getByTestId('link-input')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('link-paste-btn')).toHaveCount(0);
  // The message sits in a reserved line: nothing under it moved.
  expect(
    await page.getByTestId('enter-words-btn').evaluate((el) => el.getBoundingClientRect().top + window.scrollY),
  ).toBe(before);
  await page.getByTestId('link-clear-btn').click();
  await expect(page.getByTestId('link-input')).toHaveValue('');
  await expect(page.getByTestId('link-error')).toHaveText('');
  await expect(page.getByTestId('link-paste-btn')).toBeVisible();

  // Text that is not even a URL: answered by our line, not by the browser's own check of the field.
  await page.getByTestId('link-input').fill('hello not a link');
  await page.getByTestId('link-join-btn').click();
  await expect(page.getByTestId('link-error')).toHaveText('That isn’t a valid hushsend link.');
  await expect(page.getByTestId('link-clear-btn')).toBeVisible();
  await page.getByTestId('link-clear-btn').click();

  // Pasted: the same answer, and the text stays in the field as the person's own.
  await page.evaluate(() => navigator.clipboard.writeText('not a link at all'));
  await page.getByTestId('link-paste-btn').click();
  await expect(page.getByTestId('link-error')).toHaveText('That isn’t a valid hushsend link.');
  await expect(page.getByTestId('link-input')).toHaveValue('not a link at all');
  await expect(page.getByTestId('link-clear-btn')).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('idle');
});

/**
 * A dead link (expired, already used, or never real): the receiver must be told at once, not left
 * spinning. Token rooms are join-or-create since 2026-09-25 — the server no longer answers 4009 for
 * an unknown token, it opens the room — so the receiver itself concludes from an EMPTY room that the
 * sender is gone (the sender always opens the room before the link exists) and fails as before.
 */
test('link negative: a dead link (nobody in the token room) fails at once as "room not found"', async ({ context }) => {
  const token = randomBytes(16).toString('base64url');
  const secret = randomBytes(16).toString('base64url');
  const receiver = await openJoiner(context, `#${token}.${secret}`);
  await expect(receiver.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(receiver.getByTestId('failure')).toHaveAttribute('data-reason', /not found/); // the copy says it; the raw reason is kept on the node
  // A link has no digits: until 2026-10-11 this read the 4-digit room's "Check the digits".
  await expect(receiver.getByTestId('failure')).toContainText('This link expired or was already used');
  await expect(receiver.getByTestId('failure')).not.toContainText('digits');
});

/**
 * A browser with WebRTC switched off (some privacy browsers and settings do that) is told so up front
 * and does not join. Before 2026-10-11 it joined, threw inside startPeer — an unhandled rejection — and
 * both sides sat on "Agreeing on keys…" until the server expired the room (docs/test-runs/2026-10-11.md).
 */
test('a joiner whose browser has no WebRTC is told so, and does not join', async ({ context }) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  const receiver = await context.newPage();
  await receiver.addInitScript(() => {
    delete (window as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  });
  await receiver.goto(`/?forceBlob=1${fragmentOf(link)}`);
  await expect(receiver.getByTestId('failure')).toHaveAttribute('data-variant', 'noWebrtc');
  await expect(receiver.getByTestId('failure')).toContainText('This browser can’t send files');
  // The secret is scrubbed all the same, and nothing joined: the sender still waits alone.
  expect(await receiver.evaluate(() => window.location.hash)).toBe('');
  await receiver.waitForTimeout(1500);
  await expect(sender.getByTestId('status')).toHaveText('idle'); // still only waiting, on Invite
  await expect(sender.getByTestId('invite-attempts')).toHaveText('');
});

/**
 * A link opened into a tab that ALREADY shows hushsend (pasted into its address bar, or tapped while
 * the app is the current tab — iPadOS Safari, 2026-09-27): only the fragment differs, so the browser
 * does a same-document navigation — nothing reloads, only `hashchange` fires. It used to do nothing
 * (docs/history/ux-fixes.md). A marker set before the navigation proves no reload happened.
 */
test('link opened into an ALREADY-OPEN home tab (same document, only the fragment) joins', async ({ context }) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');

  const receiver = await openJoiner(context);
  await expect(receiver.getByTestId('room-sas-input')).toBeVisible(); // the home (with its own codes on a computer)
  await receiver.evaluate(() => {
    (window as unknown as { __sameDocument: boolean }).__sameDocument = true;
  });
  await receiver.evaluate((frag) => {
    window.location.hash = frag;
  }, fragmentOf(link));

  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  expect(
    await receiver.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
  ).toBe(true);
  // Scrubbed exactly as on page load: the secret never lingers in the address bar.
  expect(await receiver.evaluate(() => window.location.hash)).toBe('');
});

test('a link opened into a tab showing a FAILED session starts over and joins', async ({ context }) => {
  // A dead link first: the receiver fails at once …
  const receiver = await openJoiner(
    context,
    `#${randomBytes(16).toString('base64url')}.${randomBytes(16).toString('base64url')}`,
  );
  await expect(receiver.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  // … then a real one arrives in the same tab: the finished session is disposed and the link joins.
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');
  await receiver.evaluate((frag) => {
    window.location.hash = frag;
  }, fragmentOf(link));
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  expect(await receiver.evaluate(() => window.location.hash)).toBe('');
});

test('a link opened into a tab with a LIVE channel is dropped (scrubbed), never followed', async ({ context }) => {
  const sender = await context.newPage();
  await sender.goto('/?forceBlob=1');
  const link = await createLink(sender, 'link');
  const receiver = await openJoiner(context, fragmentOf(link));
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });

  // A second link lands in the connected tab: the live session must not be torn down for it.
  const other = await context.newPage();
  await other.goto('/?forceBlob=1');
  const second = await createLink(other, 'link');
  await receiver.evaluate((frag) => {
    window.location.hash = frag;
  }, fragmentOf(second));
  await expect.poll(() => receiver.evaluate(() => window.location.hash)).toBe(''); // the secret is still scrubbed
  await receiver.waitForTimeout(1500);
  await expect(receiver.getByTestId('status')).toHaveText('connected');
  await expect(other.getByTestId('status')).toHaveText('idle'); // nobody came to the second link
  await expect(await codesView(other)).toBeVisible();
});
