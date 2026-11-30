import { type ReactElement } from 'react';
import { useSession } from '../SessionProvider';
import { useAppSelector } from '../../store/hooks';
import { useT } from '../prefs';
import { Screen, Space, MeetDots, Pill, TextLink } from '../ui';
import type { Stage } from './pacing';
import { NatWarning } from '../components/NatWarning';

/**
 * The transient pre-connection states: `creating`, `joining`, `pairing` (key agreement / DTLS) and
 * `confirming` (key-confirmation, or — room method — the peer's SAS confirm). The FSM advances on its
 * own; two dots meeting and one line, no waiting copy.
 *
 * The router shows this screen only when a stage outlasts the hold, and `stage` is the PACED one
 * (pacing.ts): each title stays up at least TITLE_MIN_MS, a stage too short to read never gets its
 * title, and the screen stays up until its title has had its time — so it never flashes and its
 * line never flickers through three titles in a second.
 *
 * One exception has a control: the SAS READER who confirmed before the picker answered waits here
 * ("Verifying…") — and must still be able to stop (README § A4b). The core accepts a reject after our
 * own approval right up to settle; this is the pill that sends it, with the reader screen's copy.
 * Once the FSM has moved past `confirming` the screen is held (inert), so the pill cannot send a
 * reject into a settled session.
 *
 * The other: somebody who came through this page's own codes (`invite.engaged`) can stall the attempt
 * by going silent, and the pairing's deadline is 120 s — ten such guests would hold the creator here
 * for twenty minutes. So the creator gets a quiet Cancel (`cancelAttempt`): the attempt ends as a
 * failed one, counted, and the page is back on its codes (or in the lobby, if the room has somebody).
 * An entry of our own keeps the screen as it was.
 *
 * Privacy mode (step 6d): Max-privacy is STRICT — it never relays, so a direct ICE failure during
 * `pairing` is terminal and routes straight to the Failed screen (with "Retry with relay"), NOT a
 * relay-escalation offer here. So this screen has no relay UI.
 */
export function ConnectingScreen({ stage }: { stage: Stage }): ReactElement {
  const session = useSession();
  const t = useT();
  const method = useAppSelector((s) => s.connection.method);
  const sasRole = useAppSelector((s) => s.connection.sasRole);
  const readerWaiting = stage === 'confirming' && method === 'room' && sasRole === 'reader';
  const guest = useAppSelector((s) => s.invite.engaged);
  const title =
    stage === 'creating'
      ? t('creatingTitle')
      : stage === 'joining'
        ? t('joiningTitle')
        : stage === 'pairing'
          ? t('pairingTitle')
          : t('confirmingTitle');

  return (
    <Screen center testId="connecting">
      <MeetDots />
      <Space h={28} />
      <h2 className="hs-h3">{title}</h2>
      {stage === 'pairing' && <NatWarning center />}
      {readerWaiting && (
        <>
          <Space h={36} />
          <div className="hs-connecting__actions">
            <Pill block testId="sas-waiting-abort" onClick={() => session.confirmSas(false)}>
              {t('sasReaderAbort')}
            </Pill>
          </div>
        </>
      )}
      {guest && !readerWaiting && (
        <>
          <Space h={36} />
          <div className="hs-connecting__actions">
            <TextLink testId="connecting-cancel-btn" onClick={() => session.cancelAttempt()}>
              {t('cancel')}
            </TextLink>
          </div>
        </>
      )}
    </Screen>
  );
}
