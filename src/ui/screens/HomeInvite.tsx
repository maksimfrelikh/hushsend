import { type ReactElement } from 'react';
import { useSession } from '../SessionProvider';
import { useAppSelector } from '../../store/hooks';
import { codesBlockState, type InviteState } from '../../store/inviteSlice';
import { usePrefs, useT } from '../prefs';
import { CopyPill, Pill, Space, useMediaQuery } from '../ui';
import { NatNotice } from '../components/NatNotice';
import {
  Attempts,
  CodesBox,
  LinkLine,
  Narrow,
  PartLost,
  QrBox,
  WIDE,
  Wide,
  Words,
  partOf,
} from './InviteScreen';

/**
 * The Invite column of the desktop home (README § UI): the codes of the coordinator's two waits
 * (core/invite/InviteCoordinator.ts), made when the page opens and whenever the home comes back
 * without them — the Invite screen of a phone, set beside the join block.
 *
 * Two columns (`folded` false, board HomeV2Desktop): the QR with the five words beside it (the
 * failed-attempts line under their title), the link and Copy link under them, then behind a rule the
 * room — its title and caption, the number, Copy code. Folded into one column in a narrow window, the
 * codes take the Invite screen's own compact layouts: the phone's below 680, the tablet's above.
 *
 * Every place is reserved while the codes are being made, and also while there is no block at all and
 * one is due (the first frame, or an entry held on this home after it closed the codes) — the column
 * keeps its size, so nothing jumps when the codes arrive or go. The states of the block: `expired` →
 * "These codes expired" and "New codes"; `lost` → "Lost the connection to the server" and "Try
 * again"; one part lost while the other is up → that part says so in its own place. After a session
 * that connected nothing is made by itself (`invite.wasConnected`): a quiet box with "New codes".
 *
 * The network check's warning is the line under the title, in Max privacy only: the mode is read when
 * a connection starts, so a switch to Reliable makes it moot without remaking anything.
 */
export function HomeInvite({ folded }: { folded: boolean }): ReactElement {
  const t = useT();
  const session = useSession();
  const { privacyMode } = usePrefs();
  const invite = useAppSelector((s) => s.invite);
  const wide = useMediaQuery(WIDE);
  const block = codesBlockState(invite);
  const expired = invite.pair.state === 'expired' || invite.room.state === 'expired';
  const again = block === 'none' && invite.wasConnected;
  const over = expired || block === 'lost' || again;

  let body: ReactElement;
  if (expired) {
    body = (
      <CodesBox
        testId="codes-expired"
        title={t('codesExpiredTitle')}
        desc={t('codesExpiredDesc')}
        action={t('newCodes')}
        actionTestId="new-codes-btn"
        onAction={() => session.newCodes()}
      />
    );
  } else if (block === 'lost') {
    body = (
      <CodesBox
        testId="codes-lost"
        title={t('serverLostTitle')}
        desc={t('codesLostDesc')}
        action={t('retryAgain')}
        actionTestId="retry-server-btn"
        onAction={() => session.retryServer()}
      />
    );
  } else if (again) {
    body = (
      <CodesBox
        testId="codes-again"
        desc={t('codesAgainDesc')}
        action={t('newCodes')}
        actionTestId="new-codes-btn"
        onAction={() => session.newCodes()}
      />
    );
  } else {
    // `none` here is codes about to be made: the places of `creating`.
    const shown: InviteState =
      block === 'none'
        ? {
            ...invite,
            pair: { ...invite.pair, state: 'creating' },
            room: { ...invite.room, state: 'creating' },
          }
        : invite;
    body = folded ? (
      wide ? (
        <Wide invite={shown} />
      ) : (
        <Narrow invite={shown} />
      )
    ) : (
      <Columns invite={shown} />
    );
  }

  return (
    <div className="hs-home__invite" data-testid="home-invite">
      <div className="hs-invite__head">
        <h2 className="hs-h3">{t('inviteTitle')}</h2>
        <Space h={6} />
        <NatNotice
          nat={!over && privacyMode === 'max' ? invite.nat : null}
          wide={!folded || wide}
        />
      </div>
      <Space h={14} />
      {body}
    </div>
  );
}

/** Two columns: QR + words, the link + Copy link, a rule, the room. */
function Columns({ invite }: { invite: InviteState }): ReactElement {
  const t = useT();
  const session = useSession();
  const pair = partOf(invite.pair.state);
  const room = partOf(invite.room.state);
  return (
    <div aria-busy={invite.pair.state === 'creating' || undefined}>
      {pair === 'shown' && (
        <>
          <div className="hs-dinvite__top">
            <QrBox link={invite.pair.link} desk />
            <div className="hs-dinvite__words">
              <h3 className="hs-invite__h4">{t('wcrTitle')}</h3>
              <Attempts invite={invite} />
              <Words words={invite.pair.words} desk />
            </div>
          </div>
          <Space h={16} />
          <div className="hs-dinvite__link">
            <LinkLine link={invite.pair.link} />
            <CopyPill
              value={invite.pair.link ?? ''}
              label={t('copyLink')}
              variant="primary"
              testId="copy-link-btn"
              disabled={!invite.pair.link}
            />
          </div>
        </>
      )}
      {pair === 'lost' && <PartLost onRetry={() => session.retryServer()} />}
      {pair !== 'gone' && room !== 'gone' && (
        <>
          <Space h={20} />
          <div className="hs-rule" aria-hidden="true" />
          <Space h={20} />
        </>
      )}
      {room !== 'gone' && <RoomRow invite={invite} />}
    </div>
  );
}

/** The 4-digit room in one row: its title and caption, the number, Copy code. Lost on its own: the
 *  caption says so and Try again takes the number's place. */
function RoomRow({ invite }: { invite: InviteState }): ReactElement {
  const t = useT();
  const session = useSession();
  const { state, code } = invite.room;
  const lost = state === 'lost';
  return (
    <div className="hs-droom" aria-busy={state === 'creating' || undefined}>
      <div className="hs-droom__label">
        <h3 className="hs-invite__h4">{t('roomTitle')}</h3>
        <p className="hs-meta">{lost ? t('serverLostTitle') : t('roomCaption')}</p>
      </div>
      {lost ? (
        <Pill size="sm" testId="retry-server-btn" onClick={() => session.retryServer()}>
          {t('retryAgain')}
        </Pill>
      ) : (
        <>
          {code ? (
            <span
              className="hs-room__code"
              role="img"
              aria-label={`${t('roomCodeLabel')} ${code}`}
              data-testid="invite-room-code"
            >
              {code}
            </span>
          ) : (
            <span className="hs-room__code hs-placeholder" aria-hidden="true">
              0000
            </span>
          )}
          <CopyPill
            value={code ?? ''}
            label={t('copyCode')}
            size="sm"
            testId="copy-code-btn"
            disabled={!code}
          />
        </>
      )}
    </div>
  );
}
