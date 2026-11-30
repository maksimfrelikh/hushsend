import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useStore } from 'react-redux';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import type { RootState } from '../store';
import { createInviteCoordinator } from '../core/invite/InviteCoordinator';
import { parseLink } from '../core/link/link';
import { SessionProvider, useSession } from './SessionProvider';
import { PrefsProvider, usePrefs } from './prefs';
import { ScreenRouter } from './screens';
import { NoWebRtcScreen } from './screens/FailedScreen';
import { usePacedScreen } from './screens/usePacedScreen';
import { webrtcAvailable } from '../core/webrtc/available';
import { TopBar, StatusBeacon, Device } from './ui';
import { deviceKind, type DeviceKind } from './platform';
import { codesDue } from '../store/inviteSlice';
import { Diagnostics } from './components/Diagnostics';
import { historyActions } from '../store/historySlice';
import { transferInFlight, transferWakeLock } from './wakeLock';

/**
 * The real, status-driven app. The core — the InviteCoordinator and the SessionControllers it holds —
 * lives outside render and is reached only through method calls; React reads serializable projections
 * from the store. Screens are chosen by the FSM status (ScreenRouter) — no URL router, no SSR. The
 * page's one-time work (identity, STUN cross-check, storage sweeps) runs once, from an effect: the
 * coordinator guards it, so StrictMode's second run does nothing.
 */
export function App(): ReactElement {
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const controller = useMemo(
    () => createInviteCoordinator(dispatch, store.getState),
    [dispatch, store],
  );
  useEffect(() => controller.boot(), [controller]);

  return (
    <PrefsProvider>
      <SessionProvider controller={controller}>
        <Shell />
      </SessionProvider>
    </PrefsProvider>
  );
}

/** Header + the single column. The reconnect key-changed hard stop inverts the WHOLE viewport
 *  (danger = inversion, never red): the shell carries that class so header and main both swap. It
 *  follows the SHOWN screen (screens/pacing.ts), so the viewport turns with the hard-stop screen
 *  itself, not up to half a second before it while the Connecting screen finishes. */
function Shell(): ReactElement {
  const paced = usePacedScreen();
  const shown = paced.pace.shown;
  const reconnectOutcome = useAppSelector((s) => s.dev.reconnect.outcome);
  // Asked once: without WebRTC no method can work, so the app is replaced by a page that says so
  // before anyone makes a link or joins one (docs/test-runs/2026-10-11.md).
  const [webrtc] = useState(webrtcAvailable);
  // Asked once too (README § UI): a phone or a tablet, or a computer — the home and where the codes
  // are made follow it for the life of the page.
  const [device] = useState<DeviceKind>(deviceKind);
  const inverted =
    shown.kind === 'screen' && shown.status === 'failed' && reconnectOutcome === 'key-changed';
  return (
    <Device.Provider value={device}>
      <div className={`hs-app${inverted ? ' hs-app--inverted' : ''}`} data-device={device}>
        <TopBar />
        <main className="hs-main wrap">
          {webrtc ? <ScreenRouter paced={paced} /> : <NoWebRtcScreen />}
        </main>
        <Diagnostics />
        <StatusBeacon />
        <HistorySync />
        <PrivacyModeSync />
        <LinkFragmentJoin canJoin={webrtc} />
        {webrtc && device === 'desktop' && <DesktopCodes />}
        <PageHideGoodbye />
        <WakeLockDuringTransfer />
      </div>
    </Device.Provider>
  );
}

/**
 * The desktop home makes its codes by itself (README § Invite → the desktop home): whenever the page
 * is idle with no code block — opened, or back home after a failure, a cancel or Back — the coordinator
 * opens both waits, as "Invite someone" does on a phone. Not after a session that connected
 * (`invite.wasConnected`, `codesDue`): new codes at that moment would tell the server when the session
 * ended, so the home offers "New codes" instead. Not while the page is hidden (a background or
 * prerendered tab makes them when shown). Not while a link opened with the page is about to be
 * joined (LinkFragmentJoin, above, takes it; this effect runs after its, and the fragment is read here
 * too in case the order ever changes). `startInvite` is itself a no-op while codes are open or a
 * session runs, so this never makes a second set. Renders nothing.
 */
function DesktopCodes(): null {
  const session = useSession();
  const due = useAppSelector((s) => codesDue(s.invite, s.connection.status));
  // Only a page somebody can see makes codes: a tab opened in the background or prerendered makes
  // them when it is first shown. Codes already made stay when it is hidden.
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const onChange = (): void => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  useEffect(() => {
    if (!due || !visible) return;
    if (parseLink(window.location.hash)) return;
    session.startInvite();
  }, [due, visible, session]);
  return null;
}

/**
 * Leaving the page ends the session, so let the other side hear it at once: close the transport on
 * `pagehide` (see SessionController.closeOnPageHide for the 16 s it saves). A `persisted` pagehide is
 * a trip into the back/forward cache, not an ending — the session is left alone then. Renders nothing.
 */
function PageHideGoodbye(): null {
  const session = useSession();
  useEffect(() => {
    const onHide = (e: PageTransitionEvent): void => {
      if (!e.persisted) session.closeOnPageHide();
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [session]);
  return null;
}

/**
 * Keeps the screen on while a transfer is in flight (an offer on the table or bytes crossing) — the
 * Screen Wake Lock of `ui/wakeLock.ts`. iOS Safari ends the connection the moment the screen locks
 * (README § F1, 2026-10-03), and a phone left alone while a file arrives locks by its own timer; this
 * is the one case the app can prevent. The lock is the shared `transferWakeLock()`: this effect says
 * WHEN it is wanted; the Accept / Send handlers in TransferScreen `poke()` it inside the user gesture,
 * which is what iOS Safari requires to grant it. The live sentinel stays inside the lock object, never
 * in the store. Renders nothing.
 */
function WakeLockDuringTransfer(): null {
  const phase = useAppSelector((s) => s.transfer.phase);
  useEffect(() => {
    transferWakeLock().set(transferInFlight(phase));
  }, [phase]);
  useEffect(() => () => transferWakeLock().set(false), []);
  return null;
}

/**
 * Records completed transfers into the SESSION-ONLY history (in-memory Redux, NOT persisted — file
 * names are a privacy trail, so the history is gone on reload). Recent paired devices are NOT here —
 * they are read from the keystore (recentDevices.ts), the single source of pins/keys. Renders nothing.
 */
function HistorySync(): null {
  const dispatch = useAppDispatch();
  const phase = useAppSelector((s) => s.transfer.phase);
  const direction = useAppSelector((s) => s.transfer.direction);
  const fileName = useAppSelector((s) => s.transfer.fileName);
  const totalBytes = useAppSelector((s) => s.transfer.totalBytes);

  useEffect(() => {
    if (phase === 'done' && fileName) {
      const at = Date.now();
      dispatch(
        historyActions.remembered({
          id: `${at}-${fileName}`,
          fileName,
          totalBytes,
          direction: direction ?? 'send',
          at,
        }),
      );
    }
  }, [dispatch, phase, fileName, totalBytes, direction]);

  return null;
}

/**
 * Pushes the persisted privacy-mode pref (prefs.tsx) into the SessionController so it can read it at
 * pairing start to assemble iceServers. Keeps the persisted pref as the single source of truth (the
 * core just mirrors the current value). A mid-session toggle updates the core immediately but only
 * affects the NEXT connection (iceServers are read at pairing start). Renders nothing.
 */
function PrivacyModeSync(): null {
  const session = useSession();
  const { privacyMode } = usePrefs();
  useEffect(() => {
    session.setPrivacyMode(privacyMode);
  }, [session, privacyMode]);
  return null;
}

/**
 * link method (step 5b) entry: when the page loads with a `#<token>.<S>` fragment, the joiner
 * reads it, SCRUBS it from the address bar/history immediately (history.replaceState — the secret
 * never lingers in the URL, history, or a reload), and joins. Only the rendezvous token reaches the
 * server; S stays local. Runs exactly once (a ref guard survives StrictMode's double-invoke), and the
 * scrub before any async work means a re-run sees an empty hash. A malformed/absent fragment is a
 * no-op (stay on the home screen); a valid-but-dead link surfaces as the "room not found" failure
 * the moment the joiner finds the token room empty (token rooms are join-or-create, so the server
 * itself no longer says 4009 — SessionController.onWelcome does).
 *
 * The same happens when a link is opened into a tab that ALREADY shows hushsend (pasted into the
 * address bar, or tapped while the app is the current tab — iPadOS Safari does exactly that): only
 * the fragment differs, so the browser does a same-document navigation and nothing reloads — it
 * used to do nothing at all. `hashchange` catches it. The fragment is scrubbed at once whatever the
 * state; the join runs from the home screen and from a finished (failed) session, but never tears
 * down a session in progress or a live channel — a link pasted there is dropped, not followed.
 *
 * In a browser without WebRTC (`canJoin` false) the fragment is still scrubbed, but nothing joins: the
 * page says the browser cannot send files, and the person opens the link they were sent elsewhere.
 */
function LinkFragmentJoin({ canJoin }: { canJoin: boolean }): null {
  const session = useSession();
  const status = useAppSelector((s) => s.connection.status);
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const handled = useRef(false);

  useEffect(() => {
    const take = (): void => {
      const parsed = parseLink(window.location.hash);
      if (!parsed) return;
      // Scrub the secret out of the URL/history BEFORE any await — keep only path + query.
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (!canJoin) return;
      const now = statusRef.current;
      if (now !== 'idle' && now !== 'failed') return;
      if (now === 'failed') session.dispose(); // back to idle: the failed session is over anyway
      void session.joinLinkSession(parsed.rendezvous, parsed.secret, 'link');
    };
    if (!handled.current) {
      handled.current = true;
      take();
    }
    window.addEventListener('hashchange', take);
    return () => window.removeEventListener('hashchange', take);
  }, [session, canJoin]);

  return null;
}
