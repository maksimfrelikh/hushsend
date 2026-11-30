import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  BASE,
  createLink,
  createSasRoom,
  joinByLinkField,
  joinSasRoom,
  lobbyConnect,
  codesView,
  openInvite,
  pickWords,
  readInvite,
  readSelfId,
} from './helpers';

/**
 * E2E for the one-fingerprint rule (src/core/webrtc/fingerprint.ts): a description that names more
 * than one certificate is refused before the engine sees it, and the pairing fails closed BEFORE any
 * channel opens.
 *
 * Where it matters is Firefox ↔ Firefox: Firefox accepts a certificate that matches ANY fingerprint
 * line it was given and keeps them all, so "the first line" need not be the certificate DTLS accepted
 * (docs/test-runs/2026-11-23.md). The file runs in every engine project, each pairing two tabs of
 * that engine.
 *
 * The untrusted server is played from inside one tab: every offer / answer that tab sends gets a
 * second fingerprint line on its way out, which is exactly what the other tab would receive from a
 * server that rewrote it. The honest certificate stays in the description, so nothing here fails for
 * want of a matching certificate — without the rule the Firefox pair simply connects.
 */

type Variant = 'honest-then-another' | 'another-then-honest' | 'another-at-session-level';

/** Runs in the page, before the app: rewrite outgoing descriptions as a server in the middle would. */
function rewriteOutgoingDescriptions(variant: Variant): void {
  const another =
    'a=fingerprint:sha-256 ' +
    Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (this: WebSocket, data: Parameters<WebSocket['send']>[0]): void {
    if (typeof data === 'string' && data.includes('a=fingerprint:')) {
      const frame = JSON.parse(data) as { data?: { description?: { sdp?: string } } };
      const d = frame.data?.description;
      const honest = d?.sdp ? /a=fingerprint:\S+ \S+/.exec(d.sdp)?.[0] : undefined;
      if (d?.sdp && honest) {
        if (variant === 'honest-then-another') d.sdp = d.sdp.replace(honest, `${honest}\r\n${another}`);
        else if (variant === 'another-then-honest') d.sdp = d.sdp.replace(honest, `${another}\r\n${honest}`);
        else {
          // The other line at session level; the honest one at media level, where it is in force.
          const lines = d.sdp.split('\r\n').filter((l) => l !== honest);
          const media = lines.findIndex((l) => l.startsWith('m='));
          let after = media + 1;
          while (/^[cbi]=/.test(lines[after] ?? '')) after++;
          lines.splice(after, 0, honest);
          lines.splice(media, 0, another);
          d.sdp = lines.join('\r\n');
        }
        (window as unknown as { __rewritten: number }).__rewritten =
          ((window as unknown as { __rewritten?: number }).__rewritten ?? 0) + 1;
        data = JSON.stringify(frame);
      }
    }
    send.call(this, data);
  };
}

/** Runs in the page, before the app: count every DataChannel that reaches `open`. */
function countOpenChannels(): void {
  const w = window as unknown as { __channelsOpened: number };
  w.__channelsOpened = 0;
  const watch = (channel: RTCDataChannel): void => channel.addEventListener('open', () => (w.__channelsOpened += 1));
  const create = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function (this: RTCPeerConnection, ...args) {
    const channel = create.apply(this, args);
    watch(channel);
    return channel;
  };
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget) as RTCPeerConnection;
      pc.addEventListener('datachannel', (e) => watch(e.channel));
      return pc;
    },
  });
}

const openContexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(openContexts.splice(0).map((c) => c.close().catch(() => {})));
});

async function openTab(browser: Browser, rewrite?: Variant, query = ''): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE });
  openContexts.push(context);
  const page = await context.newPage();
  await page.addInitScript(countOpenChannels);
  if (rewrite) await page.addInitScript(rewriteOutgoingDescriptions, rewrite);
  await page.goto(`${BASE}/${query}`);
  return page;
}

/** The side that RECEIVED the rewritten description: failed as compromised, no channel ever open. */
async function expectRefused(receiver: Page, sender: Page): Promise<void> {
  await expect(receiver.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(receiver.getByTestId('failure')).toHaveAttribute('data-variant', 'mismatch');
  await expect(receiver.getByTestId('failure')).toHaveAttribute('data-reason', /tampered with/);
  await expect(sender.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  for (const page of [receiver, sender]) {
    expect(await page.evaluate(() => (window as unknown as { __channelsOpened: number }).__channelsOpened)).toBe(0);
    await expect(page.getByTestId('auth-state')).toHaveCount(0);
  }
  // The rewrite did happen — this is not a pairing that failed for some other reason.
  expect(await sender.evaluate(() => (window as unknown as { __rewritten?: number }).__rewritten ?? 0)).toBeGreaterThan(0);
}

/**
 * The link through an invite, both directions (README § Invite — what ends an invite for good):
 *   - the INVITER's descriptions rewritten: the joiner refuses them and fails as compromised (it is a
 *     plain link session); the inviter sees a guest that left before any transport — one counted
 *     attempt, the same codes;
 *   - the JOINER's descriptions rewritten: the inviter refuses them — by the link only its holder and
 *     the server know the token — and its invite ends as compromised, both names destroyed; the joiner,
 *     whose room was ended under it, reads the plain "Couldn't connect". (By the word: below.)
 * In both, no channel ever opened on either side and neither authenticated.
 */
async function noChannelNoAuth(...pages: Page[]): Promise<void> {
  for (const page of pages) {
    expect(await page.evaluate(() => (window as unknown as { __channelsOpened: number }).__channelsOpened)).toBe(0);
    await expect(page.getByTestId('auth-state')).toHaveCount(0);
  }
}

for (const variant of ['honest-then-another', 'another-then-honest', 'another-at-session-level'] as const) {
  test(`link · the inviter's description with a second fingerprint (${variant}) is refused by the joiner before any channel opens`, async ({
    browser,
  }) => {
    const inviter = await openTab(browser, variant);
    const joiner = await openTab(browser);

    const link = await createLink(inviter, 'link');
    await joinByLinkField(joiner, link);

    await expect(joiner.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
    await expect(joiner.getByTestId('failure')).toHaveAttribute('data-variant', 'mismatch');
    await expect(joiner.getByTestId('failure')).toHaveAttribute('data-reason', /tampered with/);
    await expect(inviter.getByTestId('invite-attempts')).toHaveText('1 / 10 failed attempts', { timeout: 60_000 });
    await expect(inviter.getByTestId('status')).toHaveText('idle');
    await expect(inviter.getByTestId('link-url')).toHaveText(link);
    await noChannelNoAuth(joiner, inviter);
    expect(await inviter.evaluate(() => (window as unknown as { __rewritten?: number }).__rewritten ?? 0)).toBeGreaterThan(0);
  });
}

test('link · the joiner\'s description with a second fingerprint: the inviter ends its invite as compromised', async ({
  browser,
}) => {
  const inviter = await openTab(browser);
  const joiner = await openTab(browser, 'honest-then-another');

  const link = await createLink(inviter, 'link');
  await joinByLinkField(joiner, link);

  await expect(inviter.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(inviter.getByTestId('failure')).toHaveAttribute('data-variant', 'mismatch');
  await expect(inviter.getByTestId('failure')).toHaveAttribute('data-reason', /tampered with/);
  await expect(inviter.getByTestId('failure')).toContainText('This channel may be compromised');
  await expect(inviter.getByTestId('start-over-btn')).toBeVisible();

  await expect(joiner.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await expect(joiner.getByTestId('failure')).toHaveAttribute('data-variant', 'generic');
  await expect(joiner.getByRole('heading', { level: 2 })).toHaveText('Couldn’t connect');
  await noChannelNoAuth(joiner, inviter);
  expect(await joiner.evaluate(() => (window as unknown as { __rewritten?: number }).__rewritten ?? 0)).toBeGreaterThan(0);

  // The invite is gone: its link finds nothing now. The inviter's way on is a new invite.
  const late = await openTab(browser);
  await late.goto(`${BASE}/${link.slice(link.indexOf('#'))}`);
  await expect(late.getByTestId('status')).toHaveText('failed', { timeout: 30_000 });
  await inviter.getByTestId('start-over-btn').click();
  await expect(await codesView(inviter)).toBeVisible();
  await expect(inviter.getByTestId('link-url')).not.toHaveText(link, { timeout: 30_000 });
});

/**
 * By the WORD the same doctored description is one counted attempt, not the end of the invite: the
 * word is public, so anyone could otherwise destroy somebody else's invite with one try (README §
 * Invite). Here a stranger knows only the public word, guesses the secret ones, and its description
 * names a second certificate.
 */
for (const [view, query] of [['a phone', '?pointer=coarse'], ['a computer', '?pointer=fine']] as const) {
test(`words · a stranger with the public word, wrong secret words and a doctored description: one counted attempt, the same codes (${view})`, async ({
  browser,
}) => {
  const inviter = await openTab(browser, undefined, query);
  const stranger = await openTab(browser, 'honest-then-another');
  const codes = await openInvite(inviter);
  await pickWords(stranger, [codes.words[0], codes.words[0], codes.words[0], codes.words[0], codes.words[0]]);

  await expect(inviter.getByTestId('invite-attempts')).toHaveText('1 / 10 failed attempts', { timeout: 60_000 });
  await expect(inviter.getByTestId('status')).toHaveText('idle');
  expect(await readInvite(inviter)).toEqual(codes);
  await expect(stranger.getByTestId('status')).toHaveText('failed', { timeout: 60_000 });
  await noChannelNoAuth(stranger, inviter);
  expect(await stranger.evaluate(() => (window as unknown as { __rewritten?: number }).__rewritten ?? 0)).toBeGreaterThan(0);

  // The honest guest still gets in with the right words.
  const guest = await openTab(browser);
  await pickWords(guest, codes.words);
  await expect(inviter.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
  await expect(guest.getByTestId('status')).toHaveText('connected', { timeout: 60_000 });
});
}

test('room · a description with a second fingerprint is refused: no SAS is ever shown', async ({ browser }) => {
  const receiver = await openTab(browser);
  const sender = await openTab(browser, 'honest-then-another');

  const code = await createSasRoom(receiver);
  await joinSasRoom(sender, code);
  await expect(sender.getByTestId('status')).toHaveText('awaitingPeer', { timeout: 60_000 });
  await lobbyConnect(receiver, await readSelfId(sender));

  await expectRefused(receiver, sender);
  for (const page of [receiver, sender]) await expect(page.getByTestId('sas-words')).toHaveCount(0);
});
