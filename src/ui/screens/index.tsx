import { type ReactElement } from 'react';
import { useAppSelector } from '../../store/hooks';
import type { ConnectionMethod } from '../../store/connectionSlice';
import { codesBlockState } from '../../store/inviteSlice';
import { Screen, ScreenBusy, useDesktop } from '../ui';
import { HomeScreen } from './HomeScreen';
import { ReconnectWaitScreen } from './ReconnectWaitScreen';
import { RelayWaitScreen } from './RelayWaitScreen';
import { LobbyScreen } from './LobbyScreen';
import { InviteScreen } from './InviteScreen';
import { ConnectingScreen } from './ConnectingScreen';
import { SasScreen } from './SasScreen';
import { TransferScreen } from './TransferScreen';
import { FailedScreen } from './FailedScreen';
import type { Settled } from './pacing';
import type { PacedScreen } from './usePacedScreen';

/**
 * Screens are driven by connection.status (the FSM), NOT by a URL router — exactly as the
 * architecture requires — through the pacing in pacing.ts: a screen the FSM has just left is held
 * for a moment with its controls quiet, and the Connecting screen appears only when a pre-connection
 * stage outlasts that hold. `idle` is the home, or — on a phone or a tablet — the Invite screen while
 * the coordinator's codes are up (the invite slice's block is not `none`: being made, ready, expired
 * or lost); the desktop home shows the codes itself. Waiting for somebody leaves `connection` idle.
 * The `awaitingPeer` view branches on the method (the room lobby, the codeless reconnect wait;
 * `words` / `link` there is an attempt through the invite starting, so the screen it started from:
 * Invite, or the desktop home), after the relay-retry wait, which is the same for all of them. The
 * hard invariant holds structurally: only <TransferScreen> (status `connected`) renders the file UI, and
 * the pacing shows `connected` only while the status is `connected`, so no byte UI exists before
 * auth.
 *
 * The busy flag is provided around whatever is shown, in the same place every time, so holding a
 * screen never remounts it (its local state — typed words, a picked card — stays as it was).
 */
export function ScreenRouter({ paced }: { paced: PacedScreen }): ReactElement {
  const method = useAppSelector((s) => s.connection.method);
  const retrying = useAppSelector((s) => s.connection.relayRetry === 'active');
  // The desktop home carries the codes itself (README § UI): no Invite screen there.
  const desktop = useDesktop();
  const codes = useAppSelector((s) => codesBlockState(s.invite) !== 'none');
  const shown = paced.pace.shown;
  return (
    <ScreenBusy.Provider value={paced.busy}>
      {shown.kind === 'connecting' ? (
        <ConnectingScreen stage={shown.stage} />
      ) : shown.kind === 'blank' ? (
        <Screen>{null}</Screen>
      ) : (
        <SettledScreen
          status={shown.status}
          method={method}
          retrying={retrying}
          codes={codes}
          desktop={desktop}
        />
      )}
    </ScreenBusy.Provider>
  );
}

function SettledScreen({
  status,
  method,
  retrying,
  codes,
  desktop,
}: {
  status: Settled;
  method: ConnectionMethod | null;
  retrying: boolean;
  codes: boolean;
  desktop: boolean;
}): ReactElement {
  switch (status) {
    case 'idle':
      return codes && !desktop ? <InviteScreen /> : <HomeScreen />;
    case 'awaitingPeer':
      // "Retry with relay", tapped here first: every method waits the same way for the peer's tap.
      if (retrying) return <RelayWaitScreen />;
      switch (method) {
        case 'words':
        case 'link':
        case 'qr':
          // An attempt through the invite, on its way to `pairing` in the same breath: the screen it
          // started from — Invite, or the desktop home that holds the codes.
          return desktop ? <HomeScreen /> : <InviteScreen />;
        case 'reconnect':
          // Codeless: nothing to show but "waiting for the other device" (the rendezvous is derived).
          return <ReconnectWaitScreen />;
        default:
          return <LobbyScreen />;
      }
    case 'awaitingSas':
      return <SasScreen />;
    case 'connected':
      return <TransferScreen />;
    case 'failed':
      return <FailedScreen />;
  }
}
