import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  joinByLinkField,
  joinSasRoom,
  openInvite,
  pickWords,
  readInvite,
} from './helpers';

/**
 * The Invite screen (README § Invite — one link and one set of words for one receiver), end to end:
 * "Invite someone" opens BOTH waits — the invite (a link, its QR, five words) and the 4-digit room —
 * and whoever comes by any of them decides what happens to the other.
 *
 *   - the link and the words are two names of ONE invite: one counter, the same codes after a failed
 *     attempt, and a success by either;
 *   - the room is the lobby once somebody is in it, and the invite goes; a 1:1 success closes the room;
 *   - Back closes both; the codes expire (`?inviteTtlMs=`, DEV) and "New codes" makes new ones;
 *   - while somebody pairs through the invite, the room answers a pick with `busy`.
 *
 * The creator's `connection` stays `idle` while it only waits; the screen is Invite — on a phone. This
 * project is a computer, where the same codes sit on the home from the start (helpers' `openInvite`
 * reads either); Back and its Invite screen exist only on a phone, forced here with `pointer=coarse`.
 * What the desktop home does around the codes: desktop.spec.ts.
 */

async function tab(context: BrowserContext, query = ''): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/?forceBlob=1${query}`);
  return page;
}

/** The creator as a phone (the Invite screen) and as a computer (the codes on the home): the key
 *  cases run in both. */
const VIEWS = [
  ['a phone', '&pointer=coarse'],
  ['a computer', '&pointer=fine'],
] as const;

/** Every frame this page sends is dropped once its socket is open: it joins (by the URL) and then says
 *  nothing more — a guest gone silent. */
async function silent(page: Page): Promise<void> {
  await page.routeWebSocket(new RegExp(`:${process.env.E2E_SIGNALING_PORT ?? '8080'}(/|\\?|$)`), (ws) => {
    ws.connectToServer();
    ws.onMessage(() => {
      /* dropped */
    });
  });
}

/** Whether the element can be reached at all — false inside an `inert` part. */
const reachable = (page: Page, testId: string): Promise<boolean> =>
  page.getByTestId(testId).evaluate((el) => !el.closest('[inert]'));

function wrong(words: string[]): string[] {
  // The right rendezvous (so the guess reaches the invite and CPace runs), a wrong secret.
  return [words[0], words[0], words[0], words[0], words[0]];
}

for (const [view, pointer] of VIEWS) {
test(`a wrong guess by the words: back on the codes with the SAME link, words and room, the counter at 1 — and the link then connects (${view})`, async ({
  context,
}) => {
  const a = await tab(context, pointer);
  const codes = await openInvite(a);

  const b = await tab(context);
  await pickWords(b, wrong(codes.words));
  await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });

  await expect(a.getByTestId('invite-attempts')).toHaveText('1 / 10 failed attempts', { timeout: 60_000 });
  await expect(a.getByTestId('status')).toHaveText('idle');
  expect(await readInvite(a)).toEqual(codes);

  // The other name of the same invite: the link connects to the same creator.
  const c = await tab(context);
  await joinByLinkField(c, codes.link, 'type');
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(c.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
});
}

test('a wrong secret by the link ends the invite as compromised: both names are gone', async ({ context }) => {
  const a = await tab(context);
  const codes = await openInvite(a);

  // The right token (so the guess reaches the invite), a different well-formed secret.
  const hash = codes.link.indexOf('#');
  const token = codes.link.slice(hash + 1, codes.link.indexOf('.', hash));
  const b = await tab(context);
  await joinByLinkField(b, `${codes.link.slice(0, hash)}#${token}.${randomBytes(16).toString('base64url')}`, 'type');
  await expect(a.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(a.getByTestId('failure')).toHaveAttribute('data-variant', 'mismatch');
  await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });

  // Destroyed with it: the words and the room find nothing.
  const c = await tab(context);
  await pickWords(c, codes.words);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  const d = await tab(context);
  await joinSasRoom(d, codes.room);
  await expect(d.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(d.getByTestId('failure')).toContainText('Room not found or code expired');
});

for (const [view, pointer] of VIEWS) {
test(`somebody enters the room: the creator is in the lobby, and the invite is gone ("no room" by its words) (${view})`, async ({
  context,
}) => {
  const a = await tab(context, pointer);
  const codes = await openInvite(a);

  const b = await tab(context);
  await joinSasRoom(b, codes.room);
  await expect(b.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  await expect(a.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  await expect(a.getByTestId('lobby-roster')).toBeVisible();
  await expect(a.getByTestId('room-code')).toHaveAttribute('aria-label', new RegExp(codes.room));

  const c = await tab(context);
  await pickWords(c, codes.words);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByTestId('failure')).toHaveAttribute('data-variant', 'expired');
  await expect(c.getByTestId('failure')).toContainText('These words don’t work any more');
  await expect(a.getByTestId('status')).toHaveText('awaitingPeer'); // the lobby, undisturbed
});
}

for (const [view, pointer] of VIEWS) {
test(`a 1:1 success by the link closes the room: its four digits then find nothing (${view})`, async ({ context }) => {
  const a = await tab(context, pointer);
  const codes = await openInvite(a);
  const b = await tab(context, codes.link.slice(codes.link.indexOf('#')));
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });

  const c = await tab(context);
  await joinSasRoom(c, codes.room);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByTestId('failure')).toContainText('Room not found or code expired');
  await expect(a.getByTestId('status')).toHaveText('connected');
});
}

test('Back on Invite closes both: the room and the words find nothing; the next tap makes new codes (a phone)', async ({
  context,
}) => {
  const a = await tab(context, '&pointer=coarse');
  const codes = await openInvite(a);
  await a.getByTestId('invite-back-btn').click();
  await expect(a.getByTestId('invite-btn')).toBeVisible();
  await expect(a.getByTestId('status')).toHaveText('idle');

  const b = await tab(context);
  await joinSasRoom(b, codes.room);
  await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(b.getByTestId('failure')).toContainText('Room not found or code expired');

  const c = await tab(context);
  await pickWords(c, codes.words);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByTestId('failure')).toContainText('These words don’t work any more');

  const again = await openInvite(a);
  expect(again.link).not.toBe(codes.link);
  expect(again.words).not.toEqual(codes.words);
});

test('the codes expire: "These codes expired" takes their place, and "New codes" makes new ones', async ({
  context,
}) => {
  const a = await tab(context, '&inviteTtlMs=4000');
  const codes = await openInvite(a);
  await expect(a.getByTestId('codes-expired')).toBeVisible({ timeout: 15_000 });
  await expect(a.getByTestId('codes-expired')).toContainText('These codes expired');
  await expect(a.getByTestId('codes-expired')).toContainText('work for 10 minutes');
  await expect(a.getByTestId('link-url')).toHaveCount(0);
  await expect(a.getByTestId('invite-room-code')).toHaveCount(0);
  await expect(a.getByTestId('invite-words')).toHaveCount(0);
  await expect(a.getByTestId('status')).toHaveText('idle');

  // The expired room is gone on the server as well.
  const b = await tab(context);
  await joinSasRoom(b, codes.room);
  await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });

  await a.getByTestId('new-codes-btn').click();
  const fresh = await readInvite(a);
  expect(fresh.link).not.toBe(codes.link);
  expect(fresh.words).not.toEqual(codes.words);
});

test('a pick in the room while somebody pairs through the invite is answered "busy"', async ({ context }) => {
  // The creator holds its open channel back a while (DEV `gateDelayMs`), so the attempt by the words
  // is still under way when the room is used.
  const a = await tab(context, '&gateDelayMs=6000');
  const codes = await openInvite(a);

  const b = await tab(context);
  await pickWords(b, codes.words);
  await expect(a.getByTestId('status')).toHaveText('pairing', { timeout: 30_000 });

  const c = await tab(context);
  await joinSasRoom(c, codes.room);
  await expect(c.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  // The creator's room is the one other member there; picking it is answered busy, and C stays put.
  await c.locator('[data-testid^="lobby-connect-"]').first().click();
  await expect(c.getByTestId('lobby-busy')).toBeVisible({ timeout: 30_000 });
  await expect(c.getByTestId('status')).toHaveText('awaitingPeer');

  // The attempt through the invite was not disturbed by it.
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
});

test('Back from "These codes expired" goes home (a phone)', async ({ context }) => {
  const a = await tab(context, '&inviteTtlMs=3000&pointer=coarse');
  await openInvite(a);
  await expect(a.getByTestId('codes-expired')).toBeVisible({ timeout: 15_000 });
  await a.getByTestId('invite-back-btn').click();
  await expect(a.getByTestId('invite')).toHaveCount(0);
  await expect(a.getByTestId('invite-btn')).toBeVisible();
});

test('Back from "Lost the connection to the server" goes home (a phone)', async ({ context }) => {
  const a = await tab(context, '&pointer=coarse');
  await a.routeWebSocket(new RegExp(`:${process.env.E2E_SIGNALING_PORT ?? '8080'}(/|\\?|$)`), (ws) =>
    ws.close({ code: 1011, reason: 'test: no server' }),
  );
  await a.getByTestId('invite-btn').click();
  await expect(a.getByTestId('codes-lost')).toBeVisible({ timeout: 30_000 });
  await a.getByTestId('invite-back-btn').click();
  await expect(a.getByTestId('invite')).toHaveCount(0);
  await expect(a.getByTestId('invite-btn')).toBeVisible();
});

test('a link from the address bar while the codes are expired: no expired codes during the join or after it; back home, new ones are made', async ({
  context,
}) => {
  const a = await tab(context, '&inviteTtlMs=3000');
  await openInvite(a);
  await expect(a.getByTestId('codes-expired')).toBeVisible({ timeout: 15_000 });
  const dead = `#${randomBytes(16).toString('base64url')}.${randomBytes(16).toString('base64url')}`;
  await a.evaluate((frag) => {
    window.location.hash = frag;
  }, dead);
  await expect(a.getByTestId('codes-expired')).toHaveCount(0);
  await expect(a.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await a.getByTestId('reset-btn').click();
  // The desktop home: the session did not connect, so new codes are made at once.
  await expect(a.getByTestId('codes-expired')).toHaveCount(0);
  await expect(a.getByTestId('link-url')).toBeVisible({ timeout: 30_000 });
  await expect(a.getByTestId('status')).toHaveText('idle');
});

/**
 * A joiner whose 1:1 room its owner ends mid-pairing (here: the owner's tab closes, which destroys the
 * invite) reads "Couldn't connect" — by the words and by the link alike; an expiry or no room keeps its
 * own copy. A member of the 4-digit LOBBY whose room went keeps "Room not found or code expired".
 */
for (const by of ['words', 'link'] as const) {
  test(`the owner ends the room while a guest by the ${by} pairs: the guest reads "Couldn’t connect"`, async ({
    context,
    browserName,
  }) => {
    test.skip(
      by === 'link' && browserName === 'firefox',
      'Firefox can see the closed tab through ICE before the server closes the room, and then reads the direct failure',
    );
    const a = await tab(context, '&gateDelayMs=8000');
    const codes = await openInvite(a);
    const b = await tab(context);
    if (by === 'words') await pickWords(b, codes.words);
    else await joinByLinkField(b, codes.link, 'type');
    await expect(a.getByTestId('status')).toHaveText('pairing', { timeout: 30_000 });
    await a.close();
    await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
    await expect(b.getByTestId('failure')).toHaveAttribute('data-variant', 'generic');
    await expect(b.getByRole('heading', { level: 2 })).toHaveText('Couldn’t connect');
  });
}

test('a lobby member whose room went with the owner\'s 1:1 success reads "Room not found or code expired"', async ({
  context,
}) => {
  const a = await tab(context, '&gateDelayMs=6000');
  const codes = await openInvite(a);
  const b = await tab(context);
  await joinByLinkField(b, codes.link, 'type');
  await expect(a.getByTestId('status')).toHaveText('pairing', { timeout: 30_000 });
  const c = await tab(context);
  await joinSasRoom(c, codes.room);
  await expect(c.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByRole('heading', { level: 2 })).toHaveText('Room not found or code expired');
});

for (const [view, pointer] of VIEWS) {
  test(`somebody coming through the codes holds the creator's screen — with no Cancel of its own (${view})`, async ({
    context,
  }) => {
    // The creator holds its open channel back (DEV `gateDelayMs`) and keeps the held screen up.
    const a = await tab(context, `${pointer}&gateDelayMs=8000`);
    await a.evaluate(() => {
      (window as unknown as { __HUSHSEND_SCREEN_HOLD_MS__: number }).__HUSHSEND_SCREEN_HOLD_MS__ = 1e9;
    });
    const codes = await openInvite(a);
    const b = await tab(context);
    await joinByLinkField(b, codes.link, 'type');
    await expect(a.getByTestId('status')).toHaveText('pairing', { timeout: 30_000 });
    if (pointer === '&pointer=coarse') {
      await expect(a.locator('section[data-testid="invite"][inert]')).toBeAttached();
    } else {
      await expect(a.getByTestId('home')).toBeVisible(); // the home it started from, held
      for (const id of ['home-invite', 'room-sas-input', 'link-input', 'enter-words-btn', 'privacy-toggle']) {
        expect(await reachable(a, id), id).toBe(false);
      }
      await expect(a.getByTestId('link-cancel-btn')).toHaveCount(0);
      expect(await reachable(a, 'code-cancel-btn')).toBe(false);
    }
    await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  });

  test(`a guest gone silent after it came through the codes: Cancel on the Connecting screen, counted, the same codes (${view})`, async ({
    context,
  }) => {
    const a = await tab(context, pointer);
    const codes = await openInvite(a);
    const b = await context.newPage();
    await silent(b);
    await b.goto('/?forceBlob=1');
    await joinByLinkField(b, codes.link, 'type');
    await expect(a.getByTestId('status')).toHaveText('pairing', { timeout: 30_000 });
    await expect(a.getByTestId('connecting')).toBeVisible({ timeout: 10_000 });
    await a.getByTestId('connecting-cancel-btn').click();
    await expect(a.getByTestId('status')).toHaveText('idle');
    await expect(a.getByTestId('invite-attempts')).toHaveText('1 / 10 failed attempts');
    expect(await readInvite(a)).toEqual(codes);
  });
}

test('an entry of our own keeps the Connecting screen without a Cancel', async ({ context }) => {
  const a = await tab(context);
  const codes = await openInvite(a);
  const b = await context.newPage();
  await silent(b);
  await b.goto('/?forceBlob=1');
  await joinByLinkField(b, codes.link, 'type');
  // B's own entry: its Connecting screen (key agreement never ends — its frames go nowhere)
  await expect(b.getByTestId('connecting')).toBeVisible({ timeout: 30_000 });
  await expect(b.getByTestId('connecting-cancel-btn')).toHaveCount(0);
});
