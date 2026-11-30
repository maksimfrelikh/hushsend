import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { useSession } from '../SessionProvider';
import { useAppSelector } from '../../store/hooks';
import { codesBlockState, type InviteState } from '../../store/inviteSlice';
import { useT } from '../prefs';
import {
  Screen,
  Space,
  Pill,
  BackLink,
  CopyPill,
  SharePill,
  MessageLine,
  useMediaQuery,
} from '../ui';
import { linkToQrSvg } from '../qr';
import { NatNotice } from '../components/NatNotice';

/** The tablet layout from here — the app's one breakpoint below the desktop (README § UI). */
export const WIDE = '(min-width: 680px)';

/**
 * "Invite someone": every way in at once, from the coordinator's two waits (core/invite/
 * InviteCoordinator.ts, the `invite` slice) — the QR and the link and the five words of the invite,
 * and the 4-digit room. Whoever comes by any of them is the one this screen was for; while only
 * waiting, `connection` stays `idle` and this screen is what idle shows (screens/index.tsx).
 *
 * Phone: the QR with the room beside it (centred on the QR), the link with Copy link / Share, then the
 * words. From 680: the QR, link and buttons on the left; the words large on the right, the room under
 * them. Nothing about the time left is shown while the codes work.
 *
 * Every place is reserved: while a part is still being made it keeps its size (the QR box, the link's
 * line, five word rows, the number), so nothing jumps when the codes arrive; the network warning and
 * the failed-attempts counter sit in lines that are there, empty, at rest.
 *
 * The two parts end independently in the coordinator. As one block: `expired` when either part's time
 * is over (they share one deadline, and half a block of codes about to die would read as valid), then
 * "New codes"; `lost` when neither part is up, then "Try again". One part lost while the other is up:
 * the other stays usable and the lost one says so in its own place, with "Try again" (`retryServer`
 * makes only the lost part again).
 *
 * Back closes both waits (`cancelInvite`); the next "Invite someone" makes new codes.
 */
export function InviteScreen(): ReactElement {
  const session = useSession();
  const t = useT();
  const invite = useAppSelector((s) => s.invite);
  const wide = useMediaQuery(WIDE);
  const block = codesBlockState(invite);
  const expired = invite.pair.state === 'expired' || invite.room.state === 'expired';
  const over = expired || block === 'lost';

  return (
    <Screen testId="invite">
      <div className="hs-invite__head">
        <h1 className="hs-h1">{t('inviteTitle')}</h1>
        {!over && (
          <>
            <Space h={6} />
            <NatNotice nat={invite.nat} wide={wide} />
          </>
        )}
      </div>
      {over ? (
        <>
          <Space h={20} />
          {expired ? (
            <CodesBox
              testId="codes-expired"
              title={t('codesExpiredTitle')}
              desc={t('codesExpiredDesc')}
              action={t('newCodes')}
              actionTestId="new-codes-btn"
              onAction={() => session.newCodes()}
            />
          ) : (
            <CodesBox
              testId="codes-lost"
              title={t('serverLostTitle')}
              desc={t('codesLostDesc')}
              action={t('retryAgain')}
              actionTestId="retry-server-btn"
              onAction={() => session.retryServer()}
            />
          )}
        </>
      ) : (
        <>
          <Space h={14} />
          {wide ? <Wide invite={invite} /> : <Narrow invite={invite} />}
        </>
      )}
      <Space h={24} />
      <BackLink testId="invite-back-btn" onClick={() => session.cancelInvite()} />
    </Screen>
  );
}

export type Part = 'shown' | 'lost' | 'gone';
export const partOf = (state: InviteState['pair']['state']): Part =>
  state === 'ready' || state === 'creating' ? 'shown' : state === 'lost' ? 'lost' : 'gone';

/** Phone: QR + room in a row, then the link and its buttons, then the words. */
export function Narrow({ invite }: { invite: InviteState }): ReactElement {
  const t = useT();
  const session = useSession();
  const pair = partOf(invite.pair.state);
  const room = partOf(invite.room.state);
  const roomBlock = room !== 'gone' && <RoomColumn invite={invite} big={false} />;
  if (pair !== 'shown') {
    return (
      <>
        {pair === 'lost' && <PartLost onRetry={() => session.retryServer()} />}
        {pair === 'lost' && roomBlock && <Space h={20} />}
        {roomBlock}
      </>
    );
  }
  return (
    <div aria-busy={invite.pair.state === 'creating' || undefined}>
      <div className="hs-invite__row">
        <QrBox link={invite.pair.link} side />
        {roomBlock}
      </div>
      <Space h={12} />
      <LinkLine link={invite.pair.link} />
      <Space h={12} />
      <LinkActions link={invite.pair.link} />
      <Space h={24} />
      <h2 className="hs-invite__h4">{t('wcrTitle')}</h2>
      <Attempts invite={invite} />
      <Space h={4} />
      <Words words={invite.pair.words} grid />
    </div>
  );
}

/** From 680: QR, link and buttons on the left; the words large on the right, the room under them. */
export function Wide({ invite }: { invite: InviteState }): ReactElement {
  const t = useT();
  const session = useSession();
  const pair = partOf(invite.pair.state);
  const room = partOf(invite.room.state);
  return (
    <div className="hs-invite__cols" aria-busy={invite.pair.state === 'creating' || undefined}>
      <div className="hs-invite__share">
        {pair === 'shown' ? (
          <>
            <h2 className="hs-h3">{t('shareTitle')}</h2>
            <Space h={12} />
            <QrBox link={invite.pair.link} />
            <Space h={16} />
            <LinkLine link={invite.pair.link} />
            <Space h={16} />
            <LinkActions link={invite.pair.link} />
          </>
        ) : (
          pair === 'lost' && <PartLost onRetry={() => session.retryServer()} />
        )}
      </div>
      <div className="hs-invite__side">
        {pair === 'shown' && (
          <>
            <h2 className="hs-h3">{t('wcrTitle')}</h2>
            <Attempts invite={invite} />
            <Words words={invite.pair.words} />
          </>
        )}
        {pair === 'shown' && room !== 'gone' && (
          <>
            <Space h={32} />
            <div className="hs-rule" aria-hidden="true" />
            <Space h={28} />
          </>
        )}
        {room !== 'gone' && <RoomColumn invite={invite} big />}
      </div>
    </div>
  );
}

/** The QR of the link, drawn locally (nothing leaves the device); an empty box of the same size until
 *  the link and its SVG are there. */
export function QrBox({
  link,
  side,
  desk,
}: {
  link: string | null;
  side?: boolean;
  /** beside the words on the desktop home */
  desk?: boolean;
}): ReactElement {
  const t = useT();
  const [svg, setSvg] = useState<{ link: string; svg: string } | null>(null);
  useEffect(() => {
    if (!link) return;
    let alive = true;
    void linkToQrSvg(link).then((s) => {
      if (alive) setSvg({ link, svg: s });
    });
    return () => {
      alive = false;
    };
  }, [link]);
  const cls = `hs-qr${side ? ' hs-qr--side' : ''}${desk ? ' hs-qr--desk' : ''}`;
  if (!link || svg?.link !== link)
    return <div className={`${cls} hs-qr--loading`} aria-hidden="true" />;
  // The SVG is generated locally from our own link (only [A-Za-z0-9_-./#:] characters reach it, and
  // the QR draws rectangles, not markup) — no injection surface.
  return (
    <div
      className={cls}
      role="img"
      aria-label={t('qrAlt')}
      data-testid="qr-svg"
      dangerouslySetInnerHTML={{ __html: svg.svg }}
    />
  );
}

/** The link as text. Until it is there, a hidden line of the same length keeps its place. */
export function LinkLine({ link }: { link: string | null }): ReactElement {
  if (!link) {
    const shape = `${window.location.origin}/#${'x'.repeat(22)}.${'x'.repeat(22)}`;
    return (
      <p className="hs-link hs-placeholder" aria-hidden="true">
        {shape}
      </p>
    );
  }
  return (
    <p className="hs-link" data-testid="link-url">
      {link}
    </p>
  );
}

export function LinkActions({ link }: { link: string | null }): ReactElement {
  const t = useT();
  return (
    <div className="hs-pill-row">
      <CopyPill
        value={link ?? ''}
        label={t('copyLink')}
        variant="primary"
        testId="copy-link-btn"
        className="hs-pill--half"
        disabled={!link}
      />
      <SharePill value={link ?? ''} disabled={!link} />
    </div>
  );
}

/** "N / 10 failed attempts" in its reserved line — the invite's one counter, through either name. */
export function Attempts({ invite }: { invite: InviteState }): ReactElement {
  const t = useT();
  const { count, max } = invite.attempts;
  return (
    <MessageLine testId="invite-attempts">
      {count > 0 ? `${count} / ${max} ${t('attemptsSuffix')}` : ''}
    </MessageLine>
  );
}

/**
 * The five words, numbered — word 1 the public rendezvous, 2–5 the secret. NO copy button: they are
 * spoken, never pasted. A screen-reader (and test) mirror carries the plain phrase; the numbered list
 * is hidden from the tree so it is not read twice. Five rows of the same height until they arrive.
 */
export function Words({
  words,
  grid,
  desk,
}: {
  words: string[] | null;
  grid?: boolean;
  /** the desktop home: one column as wide as the longest word of the list, so nothing moves */
  desk?: boolean;
}): ReactElement {
  const rows = words ?? Array<string>(5).fill(' ');
  return (
    <>
      {words && (
        <p className="sr-only" data-testid="invite-words">
          {words.join(' ')}
        </p>
      )}
      <ol
        className={`hs-words${grid ? ' hs-words--grid' : ''}${desk ? ' hs-words--desk' : ''}`}
        aria-hidden="true"
      >
        {rows.map((word, i) => (
          <li key={i} className="hs-words__row">
            <span className="hs-words__num">{i + 1}</span>
            <span className="hs-words__word">{word}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

/** The 4-digit room: up to 8 devices, the lobby when somebody comes. Lost on its own: says so here. */
function RoomColumn({ invite, big }: { invite: InviteState; big: boolean }): ReactElement {
  const t = useT();
  const session = useSession();
  const { state, code } = invite.room;
  const lost = state === 'lost';
  return (
    <div
      className={big ? 'hs-room hs-room--big' : 'hs-room'}
      aria-busy={state === 'creating' || undefined}
    >
      <h2 className={big ? 'hs-h3' : 'hs-invite__h4'}>{t('roomTitle')}</h2>
      {big && <Space h={4} />}
      {/* beside the QR on the phone the column is narrow: the short words there */}
      <p className="hs-meta">
        {lost ? t(big ? 'serverLostTitle' : 'roomNoConnection') : t('roomCaption')}
      </p>
      <Space h={big ? 12 : 6} />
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
          <Space h={big ? 16 : 10} />
          <CopyPill
            value={code ?? ''}
            label={t('copyCode')}
            size={big ? 'md' : 'sm'}
            glyph={big}
            className={big ? undefined : 'hs-pill--tight'}
            testId="copy-code-btn"
            disabled={!code}
          />
        </>
      )}
    </div>
  );
}

/** One part lost (the other is up): it says so in its own place, and Try again remakes only it. */
export function PartLost({ onRetry }: { onRetry: () => void }): ReactElement {
  const t = useT();
  return (
    <CodesBox
      testId="codes-lost"
      title={t('serverLostTitle')}
      desc={t('codesLostDesc')}
      action={t('retryAgain')}
      actionTestId="retry-server-btn"
      onAction={onRetry}
    />
  );
}

export function CodesBox({
  testId,
  title,
  desc,
  action,
  actionTestId,
  onAction,
}: {
  testId: string;
  /** none for the quiet box of the desktop home after a session ("New codes") */
  title?: string;
  desc: ReactNode;
  action: string;
  actionTestId: string;
  onAction: () => void;
}): ReactElement {
  return (
    <div className="hs-codesbox" data-testid={testId}>
      {title && <h2 className="hs-h3">{title}</h2>}
      <p className="hs-meta">{desc}</p>
      <Pill variant="primary" testId={actionTestId} onClick={onAction}>
        {action}
      </Pill>
    </div>
  );
}
