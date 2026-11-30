import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  enrollViaSas,
  fragmentOf,
  isDesktop,
  joinByLinkField,
  joinSasRoom,
  openInvite,
  pickWords,
  readInvite,
  startReconnect,
} from './helpers';

/**
 * The desktop home (README § Invite → the desktop home, § UI): on a computer there is no "Invite
 * someone" and no Invite screen — the codes are made when the page opens and sit beside the join block.
 * They are made again whenever the home comes back without them after a failure, a cancel or Back, but
 * NOT after a session that connected: new codes at that moment would tell the server when the session
 * ended, so the home offers "New codes" and waits. A link opened with the page joins, and no codes are
 * made for it.
 *
 * The engine projects are computers (`pointer: fine`); a phone's home is mobile.spec.ts and the forced
 * `pointer=coarse` cases of home.spec / invite.spec.
 */

const SIGNALING_PORT = process.env.E2E_SIGNALING_PORT ?? '8080';
const SIGNALING = new RegExp(`:${SIGNALING_PORT}(/|\\?|$)`);

async function tab(context: BrowserContext, path = '/?forceBlob=1'): Promise<Page> {
  const page = await context.newPage();
  await page.goto(path);
  return page;
}

/** Every signaling socket the page opens from now on, by URL — before `goto`, to see the first ones.
 *  (Vite's own HMR socket is not one.) */
function socketsOf(page: Page): string[] {
  const urls: string[] = [];
  page.on('websocket', (ws) => {
    if (SIGNALING.test(ws.url())) urls.push(ws.url());
  });
  return urls;
}
const creates = (urls: string[]): string[] => urls.filter((u) => new URL(u).searchParams.get('create') === '1');

/** A closes the channel; B, whose channel it was too, is told so and goes home from there. */
async function closeBoth(a: Page, b: Page): Promise<void> {
  await a.getByTestId('close-channel-btn').click();
  await expect(a.getByTestId('status')).toHaveText('idle');
  await expect(b.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await b.getByTestId('reset-btn').click();
  await expect(b.getByTestId('status')).toHaveText('idle');
}

/** Whether the element can be reached at all — false inside an `inert` part. */
const reachable = (page: Page, testId: string): Promise<boolean> =>
  page.getByTestId(testId).evaluate((el) => !el.closest('[inert]'));

test('the codes are on the home when the page opens: no click, no Invite screen, the session idle', async ({
  context,
}) => {
  const page = await context.newPage();
  const sockets = socketsOf(page);
  await page.goto('/');
  expect(await isDesktop(page)).toBe(true);
  const codes = await readInvite(page);
  expect(codes.words).toHaveLength(5);
  await expect(page.getByTestId('invite-btn')).toHaveCount(0);
  await expect(page.getByTestId('invite')).toHaveCount(0);
  await expect(page.getByTestId('qr-svg')).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('idle');
  // One generation: the invite and the room, made once.
  expect(creates(sockets).map((u) => new URL(u).searchParams.get('codeType'))).toEqual(['invite', null]);
  // The join block is beside them, in its order.
  for (const id of ['room-sas-input', 'link-input', 'enter-words-btn', 'scan-qr-btn']) {
    await expect(page.getByTestId(id)).toBeVisible();
  }
});

test('a link in the address bar at load joins at once, and this page makes no codes', async ({ context }) => {
  const sender = await tab(context);
  const { link } = await openInvite(sender);

  const receiver = await context.newPage();
  const sockets = socketsOf(receiver);
  await receiver.goto(`/?forceBlob=1${fragmentOf(link)}`);
  await expect(receiver.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  expect(creates(sockets)).toEqual([]);
  expect(sockets.map((u) => new URL(u).searchParams.get('codeType'))).toEqual(
    sockets.map(() => 'token'),
  );
  // …and after the session, which connected: no codes by themselves either.
  await receiver.getByTestId('close-channel-btn').click();
  await expect(receiver.getByTestId('codes-again')).toBeVisible();
  await receiver.waitForTimeout(1_000);
  expect(creates(sockets)).toEqual([]);
});

test('after a session that connected and "Close channel": "New codes", nothing made until it is tapped', async ({
  context,
}) => {
  const a = await tab(context);
  const codes = await openInvite(a);
  const sockets = socketsOf(a);
  const b = await tab(context);
  await joinByLinkField(b, codes.link, 'type');
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });

  await a.getByTestId('close-channel-btn').click();
  await expect(a.getByTestId('status')).toHaveText('idle');
  await expect(a.getByTestId('codes-again')).toContainText('Get new codes to invite a device.');
  await expect(a.getByTestId('link-url')).toHaveCount(0);
  await expect(a.getByTestId('invite-room-code')).toHaveCount(0);
  await a.waitForTimeout(1_500);
  expect(creates(sockets)).toEqual([]);

  await a.getByTestId('new-codes-btn').click();
  const fresh = await readInvite(a);
  expect(fresh.link).not.toBe(codes.link);
  expect(creates(sockets)).toHaveLength(2);
});

test('after a session that connected and was lost: "Back home" still waits for "New codes"', async ({ context }) => {
  const a = await tab(context);
  const codes = await openInvite(a);
  const b = await tab(context);
  await pickWords(b, codes.words);
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  const sockets = socketsOf(a);
  await b.close(); // the channel goes: connection lost
  await expect(a.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await a.getByTestId('reset-btn').click(); // Back home
  await expect(a.getByTestId('codes-again')).toBeVisible();
  await a.waitForTimeout(1_500);
  expect(creates(sockets)).toEqual([]);
});

test('after an entry that failed, "Back home" makes new codes by itself', async ({ context }) => {
  const a = await tab(context);
  const first = await openInvite(a);
  // A room nobody made: the entry fails ("Room not found").
  await joinSasRoom(a, first.room === '0000' ? '0001' : '0000');
  await expect(a.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await a.getByTestId('reset-btn').click();
  const again = await readInvite(a);
  expect(again.link).not.toBe(first.link);
  await expect(a.getByTestId('codes-again')).toHaveCount(0);
});

test('a link arriving by hashchange while the codes wait: the join closes them (their room finds nothing)', async ({
  context,
}) => {
  const sender = await tab(context);
  const { link } = await openInvite(sender);
  const c = await tab(context);
  const own = await openInvite(c);
  await c.evaluate((frag) => {
    window.location.hash = frag;
  }, fragmentOf(link));
  await expect(c.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(sender.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  const d = await tab(context);
  await joinSasRoom(d, own.room);
  await expect(d.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(d.getByTestId('failure')).toContainText('Room not found or code expired');
});

test('the server lost for the codes: "Try again" in their place, the join block held until it works', async ({
  context,
}) => {
  const a = await context.newPage();
  let down = true;
  await a.routeWebSocket(SIGNALING, (ws) => {
    if (down) ws.close({ code: 1011, reason: 'test: no server' });
    else ws.connectToServer();
  });
  await a.goto('/');
  await expect(a.getByTestId('codes-lost')).toContainText('Lost the connection to the server');
  expect(await reachable(a, 'room-sas-input')).toBe(false);
  expect(await reachable(a, 'link-input')).toBe(false);
  expect(await reachable(a, 'privacy-toggle')).toBe(true);
  down = false;
  await a.getByTestId('retry-server-btn').click();
  await readInvite(a);
  expect(await reachable(a, 'room-sas-input')).toBe(true);
});

test('Reconnect with the codes up closes them: their words then find no room', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await a.goto('/');
  await b.goto('/');
  await enrollViaSas(a, b);
  await closeBoth(a, b);
  // Both connected before: no codes by themselves. A asks for them.
  await expect(a.getByTestId('codes-again')).toBeVisible();
  await a.getByTestId('new-codes-btn').click();
  const codes = await readInvite(a);

  await startReconnect(a, b);
  await expect(a.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(b.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  const c = await (await browser.newContext()).newPage();
  await c.goto('/');
  await pickWords(c, codes.words);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByTestId('failure')).toContainText('These words don’t work any more');
});

test('an entry from the join block holds the WHOLE home, its Cancel live; Cancel makes the codes again', async ({
  page,
}) => {
  await page.goto('/');
  const first = await readInvite(page);
  await page.evaluate(() => {
    (window as unknown as { __HUSHSEND_SCREEN_HOLD_MS__: number }).__HUSHSEND_SCREEN_HOLD_MS__ = 1e9;
  });
  const holder = await page.context().newPage();
  await holder.goto('/');
  const target = await readInvite(holder);
  // A server that never answers the entry: it stays `joining` for as long as the test needs.
  await page.routeWebSocket(SIGNALING, (ws) => {
    if (new URL(ws.url()).searchParams.get('create') === '1') ws.connectToServer();
  });
  await page.getByTestId('room-sas-input').fill(target.room);
  await page.getByTestId('join-room-sas-btn').click();
  await expect(page.getByTestId('status')).toHaveText('joining');
  await expect(page.getByTestId('code-cancel-btn')).toBeFocused();
  expect(await reachable(page, 'code-cancel-btn')).toBe(true);
  // Both columns held: the codes (closed by the entry — their places kept) and the join block.
  expect(await reachable(page, 'home-invite')).toBe(false);
  for (const id of ['link-input', 'enter-words-btn', 'scan-qr-btn', 'privacy-toggle']) {
    expect(await reachable(page, id), id).toBe(false);
  }
  await page.getByTestId('code-cancel-btn').click();
  await expect(page.getByTestId('status')).toHaveText('idle');
  // A cancel is not a session that connected: new codes, by themselves.
  const again = await readInvite(page);
  expect(again.link).not.toBe(first.link);
});

test('"New words" after the words ran out makes one new set of codes — not two', async ({ context }) => {
  const a = await tab(context, '/?forceBlob=1&maxAttempts=1');
  const codes = await openInvite(a);
  const b = await tab(context);
  await pickWords(b, [codes.words[0], codes.words[0], codes.words[0], codes.words[0], codes.words[0]]);
  await expect(a.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(a.getByTestId('new-words-btn')).toBeVisible();
  const sockets = socketsOf(a);
  await a.getByTestId('new-words-btn').click();
  const fresh = await readInvite(a);
  expect(fresh.words).not.toEqual(codes.words);
  await a.waitForTimeout(1_500);
  expect(creates(sockets)).toHaveLength(2); // the invite and the room, once
});

test('two columns from 960; below, one: Join, then the codes, then About', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('/');
  await readInvite(page);
  const box = async (id: string) => (await page.getByTestId(id).boundingBox())!;
  let invite = await box('home-invite');
  let join = await box('home-join');
  expect(invite.x + invite.width).toBeLessThanOrEqual(join.x); // side by side
  expect(Math.abs(invite.y - join.y)).toBeLessThan(2);

  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.locator('.hs-home__cols')).toHaveCount(0); // the layout has folded
  invite = await box('home-invite');
  join = await box('home-join');
  const about = await box('home-about');
  expect(join.y + join.height).toBeLessThanOrEqual(invite.y); // Join first
  expect(invite.y + invite.height).toBeLessThanOrEqual(about.y);
  expect(Math.abs(invite.x - join.x)).toBeLessThan(2);
  // No horizontal scroll in the folded layout, and the codes keep their testids.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
  await readInvite(page);
});

test('a dead link from the address bar at load fails; "Back home" then makes codes (that session never connected)', async ({
  context,
}) => {
  const dead = `#${randomBytes(16).toString('base64url')}.${randomBytes(16).toString('base64url')}`;
  const page = await context.newPage();
  const sockets = socketsOf(page);
  await page.goto(`/${dead}`);
  await expect(page.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  expect(creates(sockets)).toEqual([]);
  await page.getByTestId('reset-btn').click();
  await readInvite(page);
  expect(creates(sockets)).toHaveLength(2);
});

test('creates refused by the server (its create limit): "Try again" in their place, and a join by code still works', async ({
  context,
}) => {
  const other = await tab(context);
  const { room } = await openInvite(other);
  const a = await context.newPage();
  await a.routeWebSocket(SIGNALING, (ws) => {
    // as the server does: the socket opens, then the create is closed with its code
    if (new URL(ws.url()).searchParams.get('create') === '1')
      setTimeout(() => void ws.close({ code: 4011, reason: 'too many creates' }), 100);
    else ws.connectToServer();
  });
  await a.goto('/');
  await expect(a.getByTestId('codes-lost')).toBeVisible();
  // A refusal is not an unreachable server: the join block and its budget are not the creates'.
  expect(await reachable(a, 'room-sas-input')).toBe(true);
  await joinSasRoom(a, room);
  await expect(a.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 30_000 });
  await expect(a.getByTestId('lobby-roster')).toBeVisible();
});

test('a tab opened hidden makes no codes until it is shown; hiding it again keeps them', async ({ context }) => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const w = window as unknown as { __hidden: boolean };
    w.__hidden = true;
    Object.defineProperty(document, 'visibilityState', { get: () => (w.__hidden ? 'hidden' : 'visible') });
  });
  const sockets = socketsOf(page);
  await page.goto('/');
  await expect(page.getByTestId('home-invite')).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(creates(sockets)).toEqual([]);
  const show = (hidden: boolean): Promise<void> =>
    page.evaluate((h) => {
      (window as unknown as { __hidden: boolean }).__hidden = h;
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await show(false);
  const codes = await readInvite(page);
  expect(creates(sockets)).toHaveLength(2);
  await show(true);
  await page.waitForTimeout(1_000);
  expect(await readInvite(page)).toEqual(codes);
  expect(creates(sockets)).toHaveLength(2);
});

test('"Forget pinned devices" with the codes up closes them first; new ones come after the wipe', async ({
  browser,
}) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await a.goto('/');
  await b.goto('/');
  await enrollViaSas(a, b);
  await closeBoth(a, b);
  await a.getByTestId('new-codes-btn').click();
  const old = await readInvite(a);
  await a.getByTestId('reset-identity-btn').click();
  await a.getByTestId('forget-confirm-btn').click();
  await expect(a.getByTestId('reconnect-section')).toHaveCount(0);
  const fresh = await readInvite(a);
  expect(fresh.link).not.toBe(old.link);
  const c = await (await browser.newContext()).newPage();
  await c.goto('/');
  await joinSasRoom(c, old.room);
  await expect(c.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await expect(c.getByTestId('failure')).toContainText('Room not found or code expired');
});

test('a narrow window: the two join buttons one under the other below 480, side by side from 480', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/');
  const at = async (id: string) => (await page.getByTestId(id).boundingBox())!;
  let words = await at('enter-words-btn');
  let scan = await at('scan-qr-btn');
  expect(scan.y).toBeGreaterThanOrEqual(words.y + words.height);
  expect(words.height).toBeLessThan(60); // one line
  await page.setViewportSize({ width: 480, height: 800 });
  await expect.poll(async () => (await at('scan-qr-btn')).y).toBe((await at('enter-words-btn')).y);
  words = await at('enter-words-btn');
  scan = await at('scan-qr-btn');
  expect(words.height).toBeLessThan(60);
  expect(scan.height).toBeLessThan(60);
});

test('between the two boards the columns only grow with the window', async ({ page }) => {
  await page.goto('/');
  await readInvite(page);
  let last = 0;
  for (const width of [960, 1024, 1100, 1199, 1200, 1280, 1300, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const w = (await page.getByTestId('home-invite').boundingBox())!.width;
    expect(w, `${width}`).toBeGreaterThanOrEqual(last);
    last = w;
  }
  expect(Math.round(last)).toBe(520);
});
