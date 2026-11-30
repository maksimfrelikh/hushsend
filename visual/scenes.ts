import { expect, type Page } from '@playwright/test';

/* ============================================================
   Screen states for the visual and a11y gates.

   Both gates run against the Vite DEV server, where main.tsx
   exposes the store and the keystore on `window` (DEV-only, dead
   in the production bundle). A scene drives the FSM by dispatching
   the store's own actions, so every screen — including the ones
   that need a peer, a failed ICE path or a changed key — renders
   deterministically with no signaling server and no second tab.
   The e2e suite is where the real protocol is exercised; this is
   only about what each state LOOKS like and whether it is
   accessible.

   Which home a page has is decided once, at load, by its pointer
   (README § Invite → the desktop home): a context with touch is a
   phone or a tablet, one without is a computer. The home scenes
   name their device and run only at that device's widths; the
   screens after the home are the same on both and keep the widths
   they always had. The home scenes keep every signaling socket
   open and silent (`page.routeWebSocket`): the codes a desktop
   page makes at load stay `creating` and an entry stays held, so
   each scene sets the rest of its state itself.
   ============================================================ */

type Action = { type: string; payload?: unknown };
type Hooks = {
  __hsStore: {
    dispatch(action: Action): void;
    getState(): { invite: { pair: { state: string }; room: { state: string } } };
  };
  __hsKeystore: {
    putPin(
      pairingId: string,
      peerPublicKey: string,
      meta?: { label?: string; firstSeen?: number },
    ): Promise<unknown>;
  };
};

export type Theme = 'light' | 'dark';

export const THEMES: Theme[] = ['light', 'dark'];

export type Device = 'touch' | 'desktop';

export type Viewport = { name: string; width: number; height: number };

export const VIEWPORTS: Viewport[] = [
  { name: 'w375', width: 375, height: 812 }, // the base phone
  { name: 'w680', width: 680, height: 900 }, // top bar 64, gutter 34
  { name: 'w1440', width: 1440, height: 900 }, // gutter 72, single column max 520
];

export const TOUCH_VIEWPORTS: Viewport[] = [VIEWPORTS[0], VIEWPORTS[1]];

export const DESKTOP_VIEWPORTS: Viewport[] = [
  { name: 'w1440', width: 1440, height: 900 },
  { name: 'w1024', width: 1024, height: 768 },
  { name: 'w800', width: 800, height: 900 },
];

export function viewportsFor(device: Device | undefined): Viewport[] {
  return device === 'touch'
    ? TOUCH_VIEWPORTS
    : device === 'desktop'
      ? DESKTOP_VIEWPORTS
      : VIEWPORTS;
}

export function viewportsOf(scene: Scene): Viewport[] {
  const all = viewportsFor(scene.device);
  return scene.matrix === 'full' ? all : [all[0]];
}

export const LINK = 'https://hushsend.frelikh.dev/#k7Qm2vXa9LpR4nTdE0wYc3.Zx1vP0yWq9LmN8tRbK3cD7';
export const WORDS = ['bathrobe', 'gadget', 'spider', 'ladder', 'digit'];
const ROOM = '4827';
const PHRASE = 'bathrobe gadget spider';
const FILE = 'photos-2026-09.zip';
const SIZE = 48 * 1024 * 1024;
/** What SessionController fails with when an authenticated channel closes (CONNECTION_LOST_PREFIX + the
 *  signal); the FailedScreen keys its connection-lost variant off the prefix. */
const LOST = 'connection lost: data channel closed';

export async function dispatch(page: Page, ...actions: Action[]): Promise<void> {
  await page.evaluate((acts) => {
    const w = window as unknown as Hooks;
    for (const a of acts) w.__hsStore.dispatch(a);
  }, actions);
}

const conn = (type: string, payload?: unknown): Action => ({ type: `connection/${type}`, payload });
const tr = (type: string, payload?: unknown): Action => ({ type: `transfer/${type}`, payload });
const dev = (type: string, payload?: unknown): Action => ({ type: `dev/${type}`, payload });
const inv = (type: string, payload?: unknown): Action => ({ type: `invite/${type}`, payload });

/** idle → awaitingPeer for a method. */
const awaiting = (method: string, room: string, credential: string[] | null): Action[] => [
  conn('createStarted', { method }),
  conn('roomReady', { room, credential }),
];
/** … → connected (words method, a named peer). */
const connected: Action[] = [
  ...awaiting('words', 'bathrobe', WORDS),
  conn('pairingStarted', { peerId: 'brave-otter' }),
  conn('confirmStarted'),
  conn('connectionEstablished'),
];
const roomSas = (role: 'reader' | 'picker'): Action[] => [
  ...awaiting('room', '4827', null),
  conn('pairingStarted', { peerId: 'brave-otter' }),
  conn('sasRoleResolved', { role }),
  conn('sasReady', { sas: PHRASE }),
];
const failed = (method: string, reason: string, extra: Action[] = []): Action[] => [
  conn('createStarted', { method }),
  ...extra,
  conn('failed', { reason }),
];
const sending: Action[] = [
  ...connected,
  tr('offered', { direction: 'send', fileName: FILE, totalBytes: SIZE }),
  tr('accepted'),
  tr('progress', { transferredBytes: Math.round(SIZE * 0.26) }),
];

const creating: Action[] = [inv('pairCreating'), inv('roomCreating')];
const pairReady = inv('pairReady', { link: LINK, words: WORDS });
const roomReady = inv('roomReady', { code: ROOM });
const ready: Action[] = [...creating, pairReady, roomReady];
const lost = (by: 'network' | 'server'): Action[] => [
  inv('pairEnded', 'lost'),
  inv('roomEnded', 'lost'),
  inv('lostBy', { part: 'pair', by }),
  inv('lostBy', { part: 'room', by }),
];
const symmetric = inv('natChecked', { verdict: 'symmetric', ipv6: false });
const ownSession = inv('ownSession', true);
const NO_CODES = '/?pointer=coarse';

async function codesSettled(page: Page, device: Device): Promise<void> {
  if (device !== 'desktop') return;
  await page.waitForFunction(() => {
    const s = (window as unknown as Hooks).__hsStore.getState().invite;
    return s.pair.state === 'creating' && s.room.state === 'creating';
  });
}

async function codes(page: Page, device: Device, ...actions: Action[]): Promise<void> {
  await codesSettled(page, device);
  await dispatch(page, ...actions);
  if (device === 'touch') await expect(page.getByTestId('invite')).toBeVisible();
}

/** A held screen (screens/pacing.ts) lasts 400 ms — a race for a screenshot. The DEV-only knob keeps
 *  the hold up for the rest of the scene; set it before the dispatch that starts the hold. */
async function holdForever(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __HUSHSEND_SCREEN_HOLD_MS__: number }).__HUSHSEND_SCREEN_HOLD_MS__ =
      1e9;
  });
}

/** Pin two devices so the home shows its Reconnect section, then reload onto the seeded state. */
async function seedDevices(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const w = window as unknown as Hooks;
    await w.__hsKeystore.putPin('a'.repeat(32), '3b9f1c7e2a84d0f6'.padEnd(64, '9'), {
      label: 'Firefox · macOS',
      firstSeen: 200,
    });
    await w.__hsKeystore.putPin('b'.repeat(32), 'c81d0a4e5f27b93a'.padEnd(64, '7'), {
      label: 'Safari · iPhone',
      firstSeen: 100,
    });
  });
  await page.reload({ waitUntil: 'load' });
  await expect(page.getByTestId('reconnect-btn')).toBeVisible();
}

async function cameraPending(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = () => new Promise<MediaStream>(() => {});
  });
}

async function words(page: Page, values: string[], accept = true): Promise<void> {
  await page.getByTestId('enter-words-btn').click();
  for (let i = 0; i < values.length; i++) {
    const field = page.getByTestId(`word-input-${i}`);
    if (!values[i]) continue;
    await field.fill(values[i]);
    if (accept && i < values.length - 1) await field.press('Enter');
  }
}

async function heldByCode(page: Page): Promise<void> {
  await page.getByTestId('room-sas-input').fill(ROOM);
  await holdForever(page);
  await page.getByTestId('join-room-sas-btn').click();
  await page.mouse.move(0, 0);
  await expect(page.getByTestId('code-cancel-btn')).toBeFocused();
}

export type Scene = {
  name: string;
  /** whose home the scene is; absent for the screens after the home, the same on both */
  device?: Device;
  /** every width of its device, or the first only (state variants) */
  matrix: 'full' | 'base';
  setup: (page: Page) => Promise<void>;
  /** runs BEFORE the page loads (init scripts) */
  init?: (page: Page) => Promise<void>;
  /** where the page is opened (default `/`) */
  path?: string;
};

/**
 * The SAS picker draws two decoy phrases and their order from the CSPRNG, so its screenshot would
 * differ on every run (a long word wraps a card and moves everything under it). For THIS gate the
 * page's `crypto.getRandomValues` is replaced by a seeded xorshift before the bundle runs — the
 * scene then renders the same cards every time. Only the visual/a11y pages see this; nothing in the
 * app or its tests is touched.
 */
async function seedRandom(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let x = 0x9e3779b9;
    const next = (): number => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return x >>> 0;
    };
    crypto.getRandomValues = ((arr: ArrayBufferView) => {
      const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
      return arr;
    }) as typeof crypto.getRandomValues;
  });
}

/* ---------- the home on a phone or a tablet, and its Invite screen ---------- */

const TOUCH: Scene[] = [
  { name: 'touch-home', matrix: 'full', setup: async () => {} },
  { name: 'touch-home-paired', matrix: 'full', setup: seedDevices },
  {
    name: 'touch-home-forget-confirm',
    matrix: 'base',
    setup: async (page) => {
      await seedDevices(page);
      await page.getByTestId('reset-identity-btn').click();
      await expect(page.getByTestId('forget-confirm')).toBeVisible();
    },
  },
  {
    name: 'touch-home-reliable',
    matrix: 'base',
    setup: async (page) => {
      await page.getByTestId('privacy-reliable').click();
    },
  },
  {
    name: 'touch-home-code',
    matrix: 'base',
    setup: async (page) => {
      await page.getByTestId('room-sas-input').fill(ROOM);
      await page.getByTestId('room-sas-input').blur();
    },
  },
  {
    name: 'touch-home-link-invalid',
    matrix: 'base',
    setup: async (page) => {
      await page.getByTestId('link-input').fill('https://hushsend.frelikh.dev/room/4827');
      await page.getByTestId('link-input').press('Enter');
      await expect(page.getByTestId('link-clear-btn')).toBeVisible();
    },
  },
  {
    name: 'touch-home-words',
    matrix: 'full',
    setup: async (page) => {
      await words(page, ['bathrobe', 'ga']);
      await expect(page.getByTestId('word-suggest-1')).toBeVisible();
    },
  },
  {
    name: 'touch-home-words-error',
    matrix: 'base',
    setup: async (page) => {
      await words(page, ['bathrobe', 'gadget', 'spx']);
      await expect(page.getByTestId('words-error')).toHaveText(/Word 3/);
    },
  },
  {
    name: 'touch-home-words-errors',
    matrix: 'base',
    setup: async (page) => {
      await words(page, ['bathrobe', 'gxq', 'spider', 'zzq'], false);
      await expect(page.getByTestId('words-error')).toHaveText(/Words 2 and 4/);
    },
  },
  {
    name: 'touch-home-scan',
    matrix: 'base',
    init: cameraPending,
    setup: async (page) => {
      await page.getByTestId('scan-qr-btn').click();
      await expect(page.getByTestId('scan-viewfinder')).toBeVisible();
    },
  },
  {
    name: 'touch-home-scan-nocamera',
    matrix: 'base',
    setup: async (page) => {
      await page.getByTestId('scan-qr-btn').click();
      await expect(page.getByTestId('scan-camera-error')).toBeVisible();
    },
  },
  { name: 'touch-home-held', matrix: 'base', setup: heldByCode },
  {
    name: 'invite',
    matrix: 'full',
    setup: (page) => codes(page, 'touch', ...ready),
  },
  {
    name: 'invite-creating',
    matrix: 'full',
    setup: (page) => codes(page, 'touch', ...creating),
  },
  {
    name: 'invite-expired',
    matrix: 'base',
    setup: (page) =>
      codes(page, 'touch', ...ready, inv('pairEnded', 'expired'), inv('roomEnded', 'expired')),
  },
  {
    name: 'invite-lost',
    matrix: 'base',
    setup: (page) => codes(page, 'touch', ...creating, ...lost('network')),
  },
  {
    name: 'invite-pair-lost',
    matrix: 'base',
    setup: (page) =>
      codes(
        page,
        'touch',
        ...creating,
        inv('pairEnded', 'lost'),
        inv('lostBy', { part: 'pair', by: 'network' }),
        roomReady,
      ),
  },
  {
    name: 'invite-room-lost',
    matrix: 'base',
    setup: (page) =>
      codes(
        page,
        'touch',
        ...creating,
        pairReady,
        inv('roomEnded', 'lost'),
        inv('lostBy', { part: 'room', by: 'network' }),
      ),
  },
  {
    name: 'invite-attempts',
    matrix: 'base',
    setup: (page) => codes(page, 'touch', ...ready, inv('attemptsSet', { count: 3, max: 10 })),
  },
  {
    name: 'invite-nat',
    matrix: 'full',
    setup: (page) => codes(page, 'touch', ...ready, symmetric),
  },
  {
    name: 'invite-nat-open',
    matrix: 'full',
    setup: async (page) => {
      await codes(page, 'touch', ...ready, symmetric);
      await page.getByTestId('nat-info-btn').click();
      await expect(page.getByTestId('nat-popover')).toBeVisible();
    },
  },
].map((s) => ({ ...s, device: 'touch' as const }));

/* ---------- the home on a computer ---------- */

const DESKTOP: Scene[] = [
  { name: 'desk-home', matrix: 'full', setup: (page) => codes(page, 'desktop', ...ready) },
  {
    name: 'desk-home-paired',
    matrix: 'full',
    setup: async (page) => {
      await seedDevices(page);
      await codes(page, 'desktop', ...ready);
    },
  },
  { name: 'desk-home-creating', matrix: 'full', setup: (page) => codes(page, 'desktop') },
  {
    name: 'desk-home-expired',
    matrix: 'base',
    setup: (page) =>
      codes(page, 'desktop', ...ready, inv('pairEnded', 'expired'), inv('roomEnded', 'expired')),
  },
  {
    name: 'desk-home-lost',
    matrix: 'full',
    setup: async (page) => {
      await seedDevices(page);
      await codes(page, 'desktop', ...lost('network'));
    },
  },
  {
    name: 'desk-home-refused',
    matrix: 'base',
    setup: (page) => codes(page, 'desktop', ...lost('server')),
  },
  {
    name: 'desk-home-pair-lost',
    matrix: 'base',
    setup: (page) =>
      codes(
        page,
        'desktop',
        inv('pairEnded', 'lost'),
        inv('lostBy', { part: 'pair', by: 'network' }),
        roomReady,
      ),
  },
  {
    name: 'desk-home-again',
    matrix: 'base',
    setup: (page) =>
      codes(
        page,
        'desktop',
        inv('wasConnected', true),
        inv('pairEnded', 'none'),
        inv('roomEnded', 'none'),
      ),
  },
  {
    name: 'desk-home-attempts',
    matrix: 'base',
    setup: (page) => codes(page, 'desktop', ...ready, inv('attemptsSet', { count: 3, max: 10 })),
  },
  {
    name: 'desk-home-nat',
    matrix: 'base',
    setup: (page) => codes(page, 'desktop', ...ready, symmetric),
  },
  {
    name: 'desk-home-nat-open',
    matrix: 'full',
    setup: async (page) => {
      await codes(page, 'desktop', ...ready, symmetric);
      await page.getByTestId('nat-info-btn').click();
      await expect(page.getByTestId('nat-popover')).toBeVisible();
    },
  },
  {
    name: 'desk-home-words',
    matrix: 'full',
    setup: async (page) => {
      await codes(page, 'desktop', ...ready);
      await words(page, ['bathrobe', 'gadget', 'spi']);
    },
  },
  {
    name: 'desk-home-scan',
    matrix: 'base',
    init: cameraPending,
    setup: async (page) => {
      await codes(page, 'desktop', ...ready);
      await page.getByTestId('scan-qr-btn').click();
      await expect(page.getByTestId('scan-viewfinder')).toBeVisible();
    },
  },
  {
    name: 'desk-home-engaged',
    matrix: 'base',
    setup: async (page) => {
      await codes(page, 'desktop', ...ready);
      await holdForever(page);
      await dispatch(
        page,
        inv('engaged', true),
        ...awaiting('words', 'bathrobe', WORDS),
        conn('pairingStarted', { peerId: 'brave-otter' }),
      );
      await expect(page.locator('.hs-held[inert]').first()).toBeAttached();
    },
  },
  {
    name: 'desk-home-held',
    matrix: 'base',
    setup: async (page) => {
      await codes(page, 'desktop', ...ready);
      await heldByCode(page);
    },
  },
  {
    name: 'connecting-cancel',
    matrix: 'base',
    setup: async (page) => {
      await codes(page, 'desktop', ...ready);
      await dispatch(
        page,
        inv('engaged', true),
        ...awaiting('words', 'bathrobe', WORDS),
        conn('pairingStarted', { peerId: 'brave-otter' }),
      );
      await expect(page.getByTestId('connecting-cancel-btn')).toBeVisible();
    },
  },
].map((s) => ({ ...s, device: 'desktop' as const }));

/* ---------- the screens after the home: the same on a phone and on a computer ---------- */

const SESSION: Scene[] = [
  {
    name: 'lobby-empty',
    matrix: 'base',
    setup: (page) => dispatch(page, ...awaiting('room', '4827', null)),
  },
  {
    name: 'lobby',
    matrix: 'full',
    setup: (page) =>
      dispatch(
        page,
        ...awaiting('room', '4827', null),
        conn('rosterSet', [
          { id: 'brave-otter', joinedAt: 1790000000000 },
          { id: 'calm-lynx', joinedAt: 1790000060000 },
        ]),
      ),
  },
  {
    name: 'lobby-busy',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...awaiting('room', '4827', null),
        conn('rosterSet', [
          { id: 'brave-otter', joinedAt: 1790000000000 },
          { id: 'calm-lynx', joinedAt: 1790000060000 },
        ]),
        conn('lobbyNotice', { kind: 'busy', peerId: 'brave-otter' }),
      ),
  },
  {
    // The Connecting screen appears only once a stage outlasts the hold (screens/pacing.ts).
    name: 'connecting',
    matrix: 'base',
    setup: async (page) => {
      await dispatch(
        page,
        ...awaiting('words', 'bathrobe', WORDS),
        conn('pairingStarted', { peerId: 'brave-otter' }),
      );
      await expect(page.getByTestId('connecting')).toBeVisible();
    },
  },
  {
    // The joiner's only screen before a direct failure: the same warning, with the IPv6 sentence.
    name: 'connecting-nat',
    matrix: 'base',
    setup: async (page) => {
      await dispatch(
        page,
        ...awaiting('words', 'bathrobe', WORDS),
        conn('natChecked', { verdict: 'symmetric', ipv6: true }),
        conn('pairingStarted', { peerId: 'brave-otter' }),
      );
      await expect(page.getByTestId('connecting')).toBeVisible();
    },
  },
  {
    name: 'reconnect-wait',
    matrix: 'base',
    setup: (page) => dispatch(page, ...awaiting('reconnect', 'tok', null)),
  },
  { name: 'sas-reader', matrix: 'full', setup: (page) => dispatch(page, ...roomSas('reader')) },
  {
    // The reader confirmed before the picker answered: "Verifying…" with the Stop pill (A4b).
    name: 'sas-reader-waiting',
    matrix: 'base',
    setup: async (page) => {
      await dispatch(page, ...roomSas('reader'), conn('confirmStarted'));
      await expect(page.getByTestId('sas-waiting-abort')).toBeVisible();
    },
  },
  {
    // The picker picked and confirmed; the FSM is `confirming`, the screen held: the chosen card
    // keeps its inversion, every control goes quiet.
    name: 'sas-picker-held',
    matrix: 'base',
    init: seedRandom,
    path: NO_CODES,
    setup: async (page) => {
      await dispatch(page, ...roomSas('picker'));
      await page.getByTestId('sas-option-1').click();
      await holdForever(page);
      await dispatch(page, conn('confirmStarted'));
      await expect(page.locator('section.hs-screen[inert]')).toBeAttached();
    },
  },
  {
    name: 'sas-picker',
    matrix: 'full',
    init: seedRandom,
    path: NO_CODES,
    setup: (page) => dispatch(page, ...roomSas('picker')),
  },
  {
    name: 'sas-restart',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...awaiting('room', '4827', null),
        conn('pairingStarted', { peerId: 'x' }),
        conn('sasReady', { sas: PHRASE }),
      ),
  },
  { name: 'transfer-idle', matrix: 'full', setup: (page) => dispatch(page, ...connected) },
  {
    name: 'transfer-selected',
    matrix: 'base',
    setup: async (page) => {
      await dispatch(page, ...connected);
      await page.getByTestId('file-input').setInputFiles([
        { name: FILE, mimeType: 'application/zip', buffer: Buffer.alloc(4096) },
        { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(1024) },
      ]);
    },
  },
  { name: 'transfer-sending', matrix: 'full', setup: (page) => dispatch(page, ...sending) },
  {
    // Every declared byte sent, the padding tail / confirmation still running: "Finishing" + the line
    // that says why the full bar is not the end (2026-10-03).
    name: 'transfer-finishing',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, tr('progress', { transferredBytes: SIZE })),
  },
  {
    name: 'transfer-incoming',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...connected,
        tr('offered', { direction: 'receive', fileName: FILE, totalBytes: SIZE }),
      ),
  },
  {
    name: 'transfer-done',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, tr('completed')),
  },
  {
    // A receive finished on an iPhone: Safari asks before it saves, so the row says to answer it
    // (ui/platform.ts downloadPromptFor). The UA is the only thing that makes this an iPhone here.
    name: 'transfer-received-ios',
    matrix: 'base',
    init: (page) =>
      page.addInitScript(() => {
        Object.defineProperty(navigator, 'userAgent', {
          get: () =>
            'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1',
        });
      }),
    setup: (page) =>
      dispatch(
        page,
        ...connected,
        tr('offered', { direction: 'receive', fileName: FILE, totalBytes: SIZE }),
        tr('accepted'),
        tr('progress', { transferredBytes: SIZE }),
        tr('completed'),
      ),
  },
  {
    name: 'transfer-declined',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...connected,
        tr('offered', { direction: 'send', fileName: FILE, totalBytes: SIZE }),
        tr('rejected', { reason: 'declined by recipient' }),
      ),
  },
  {
    name: 'transfer-cancelled',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, tr('cancelled')),
  },
  {
    name: 'transfer-error',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, tr('failed', { reason: 'channel closed' })),
  },
  {
    name: 'transfer-interrupted',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, conn('interrupted', true)),
  },
  {
    name: 'transfer-path-relayed',
    matrix: 'base',
    setup: (page) => dispatch(page, ...connected, conn('pathSettled', { verdict: 'relayed' })),
  },
  {
    name: 'transfer-path-unknown',
    matrix: 'base',
    setup: (page) => dispatch(page, ...connected, conn('pathSettled', { verdict: 'unknown' })),
  },
  {
    name: 'transfer-path-mismatch',
    matrix: 'base',
    setup: async (page) => {
      await dispatch(page, ...connected, conn('pathSettled', { verdict: 'mismatch' }));
      await page.getByTestId('path-state').click(); // hint expanded
    },
  },
  {
    name: 'transfer-path-disagree',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...connected,
        conn('pathSettled', { verdict: 'mismatch' }),
        conn('stunDisagreement'),
      ),
  },
  {
    name: 'failed-direct',
    matrix: 'full',
    setup: (page) => dispatch(page, ...failed('words', "couldn't connect directly (Max privacy)")),
  },
  {
    // The same failure when the network check had named this side's NAT as the reason.
    name: 'failed-direct-nat',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('link', "couldn't connect directly (Max privacy)", [
          conn('natChecked', { verdict: 'symmetric', ipv6: false }),
        ]),
      ),
  },
  {
    // Reliable with a relay in hand and still no path: the Reliable side of a mixed pair.
    name: 'failed-no-relay-path',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('link', 'no path worked, even through the relay')),
  },
  {
    // "Retry with relay" offered: the pairing can continue once both users tap.
    name: 'failed-direct-retry',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('link', "couldn't connect directly (Max privacy)"),
        conn('relayRetryOffered'),
      ),
  },
  {
    // …and the peer has tapped already.
    name: 'failed-direct-peer-asks',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('link', "couldn't connect directly (Max privacy)"),
        conn('relayRetryOffered'),
        conn('peerAskedRelay'),
      ),
  },
  {
    // The Reliable side of a mixed pair while the pairing can continue: "Try again".
    name: 'failed-no-relay-path-retry',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('link', 'no path worked, even through the relay'),
        conn('relayRetryOffered'),
      ),
  },
  {
    // The retry itself found no path: both sides allowed the relay, so the copy names the network.
    name: 'failed-no-relay-path-after-retry',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        conn('relayRetryStarted'),
        conn('joinStarted', { method: 'link', room: '' }),
        conn('failed', { reason: 'no path worked, even through the relay' }),
      ),
  },
  {
    // This side tapped "Retry with relay" first and waits for the peer's tap.
    name: 'relay-wait',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        conn('relayRetryStarted'),
        conn('joinStarted', { method: 'link', room: '' }),
        conn('roomReady', { room: '', credential: null }),
      ),
  },
  {
    // …and the peer never came: "Start over" is the fallback.
    name: 'failed-retry-no-show',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        conn('relayRetryStarted'),
        conn('joinStarted', { method: 'link', room: '' }),
        conn('failed', { reason: 'the peer did not join the retry' }),
      ),
  },
  {
    // Reliable whose relay never came: its ICE failure is a plain close (filterRelay is off, so it is
    // never the Max-privacy "connect directly" reason), and the relay hint is the one explanation.
    name: 'failed-relay',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('link', 'channel closed during pairing', [conn('relayUnavailable')]),
      ),
  },
  {
    name: 'failed-compromised',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('room', 'key-confirmation mismatch: the channel may be compromised'),
      ),
  },
  {
    name: 'failed-room',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('room', 'room not found (4009)')),
  },
  {
    // The picker whose READER stopped first: the peer's reject, not a phrase this side confirmed.
    name: 'failed-sas-peer',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('room', 'peer reported a SAS mismatch')),
  },
  {
    // Our own words ran out while we waited (WAIT_EXPIRED_REASON), not the joiner's "not found".
    name: 'failed-words-expired',
    matrix: 'base',
    setup: (page) =>
      dispatch(page, ...failed('words', 'nobody joined before the code expired', [ownSession])),
  },
  {
    name: 'failed-link-expired',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('link', 'nobody joined before the code expired')),
  },
  {
    // The token room expired DURING a link pairing: no digits to check (until 2026-10-11 it said so).
    name: 'failed-link-gone',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('link', 'signaling closed (code 4010: expired)')),
  },
  {
    // A browser with WebRTC switched off gets this page instead of the app (core/webrtc/available.ts).
    name: 'no-webrtc',
    matrix: 'base',
    init: (page) =>
      page.addInitScript(() => {
        delete (window as { RTCPeerConnection?: unknown }).RTCPeerConnection;
      }),
    setup: async () => {},
  },
  {
    name: 'failed-noshow',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed(
          'reconnect',
          'the other device did not show up — open hushsend there and tap Reconnect on this device',
        ),
      ),
  },
  {
    // An authenticated channel died mid-send: the session ends, the file is named as not delivered.
    name: 'failed-lost',
    matrix: 'full',
    setup: (page) =>
      dispatch(
        page,
        ...sending,
        tr('failed', { reason: 'connection lost' }),
        conn('failed', { reason: LOST }),
      ),
  },
  {
    // ...and right after a delivery: the same screen, but the file made it.
    name: 'failed-lost-delivered',
    matrix: 'base',
    setup: (page) => dispatch(page, ...sending, tr('completed'), conn('failed', { reason: LOST })),
  },
  {
    // ...and before any file: title, signal, exit.
    name: 'failed-lost-idle',
    matrix: 'base',
    setup: (page) => dispatch(page, ...connected, conn('failed', { reason: LOST })),
  },
  {
    name: 'failed-generic',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('room', 'SAS confirmation timed out')),
  },
  {
    // A signaling drop that is not a room answer (the network or the server went away mid-pairing).
    name: 'failed-server',
    matrix: 'base',
    setup: (page) => dispatch(page, ...failed('link', 'signaling closed (code 1006)')),
  },
  {
    name: 'failed-words',
    matrix: 'base',
    setup: (page) =>
      dispatch(
        page,
        ...failed('words', 'too many failed attempts — the words were invalidated', [ownSession]),
      ),
  },
  {
    name: 'key-changed',
    matrix: 'full',
    setup: (page) =>
      dispatch(
        page,
        ...failed(
          'reconnect',
          'key changed — the peer under this pairingId presented a different identity key',
          [dev('setReconnect', { active: true, outcome: 'key-changed' })],
        ),
      ),
  },
];

export const SCENES: Scene[] = [...TOUCH, ...DESKTOP, ...SESSION];

export const scene = (name: string): Scene => {
  const s = SCENES.find((x) => x.name === name);
  if (!s) throw new Error(`no scene ${name}`);
  return s;
};

/** The three boards the owner checks at 200 % text zoom: every rem-based size doubles, the three
 *  display caps (room code, code words, phrase) hold. */
export const ZOOM_SCENES: Scene[] = [scene('invite'), scene('lobby'), scene('sas-reader')];

/** Pin the theme before first paint the way the app's own prefs do (localStorage → data-theme). */
export async function pinTheme(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem('hushsend.theme', t as string);
    } catch {
      /* private mode — the markup default (light) applies */
    }
  }, theme);
}

/** Everything that has to be true before a stable capture or an honest contrast scan. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

export async function silentSockets(page: Page): Promise<void> {
  await page.routeWebSocket(/.*/, () => {});
}

export async function open(page: Page, theme: Theme, scene: Scene): Promise<void> {
  await pinTheme(page, theme);
  // The DEV diagnostics strip (tree-shaken from the production bundle) is not part of any screen:
  // hide it before first paint so neither the screenshots nor the axe scans see it.
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '.hs-diag { display: none !important; }';
      document.head.append(style);
    });
  });
  if (scene.device) await silentSockets(page);
  await scene.init?.(page);
  await page.goto(scene.path ?? '/', { waitUntil: 'load' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  if (scene.device)
    await expect(page.locator('.hs-app')).toHaveAttribute('data-device', scene.device);
  await scene.setup(page);
  await settle(page);
}
