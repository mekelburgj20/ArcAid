import { Link } from 'react-router-dom';
import { Lock } from 'lucide-react';
import type { GameLeaderboard, RankedEntry } from '../ScoreboardComponents';
import { GameQRCode } from '../ScoreboardComponents';
import { TOURNAMENT_BADGE_COLORS, getTitleStyleClass } from '../../lib/scoreboardHelpers';
import { useMaintenanceCountdown } from '../../hooks/useMaintenanceCountdown';
import type { ShowcaseThemeConfig } from '../../lib/scoreboardThemes';
import ShowcasePodium from './ShowcasePodium';
import ScoreList from './ScoreList';
import GameInfoPopup from './GameInfoPopup';
import { useScoreExpand } from './useScoreExpand';
import { CircuitBoardBackground, GlowNodes, ScanlineOverlay, PodiumBackground } from './neonCircuitAssets';
import { qrEdgeMetrics, DEFAULT_QR_OFFSET_PX } from '../../lib/scoreboardConfig';
import { useCoverFraming } from './useCoverFraming';
import { tournamentChipLabel } from './tournamentChip';
import TournamentChipLink from './TournamentChipLink';
import CardEventLink from './CardEventLink';
import { cardTimerText } from './cardTimer';
import CardAttemptStart from './CardAttemptStart';
import CardPlayTable from './CardPlayTable';
import CardAtGamesJoin from './CardAtGamesJoin';
import CardAttemptsLeft from './CardAttemptsLeft';
import { CARD_TITLE, cardTitleMinHeight } from '../../hooks/useLevelCardTitles';

interface ShowcaseCardProps {
  lb: GameLeaderboard;
  slug: string;
  roomId?: string;
  theme: ShowcaseThemeConfig;
  maxScores: number;
  minScores?: number;
  showTimer?: boolean;
  viewerUsername?: string;
  viewerEntry?: RankedEntry | null;
  qrMode?: string;
  qrSize?: number;
  qrPosition?: 'top-center' | 'bottom-center';
  /** Signed distance from the anchored edge; negative overlaps into the card. */
  qrOffsetPx?: number;
  cardBgFill?: boolean;
  /** v2.115.0 — when false the floating identifier image is dropped (and the
   *  title area reclaims the space it reserved). */
  gameHeaderEnabled?: boolean;
  titleFontSize?: number;
  gameTitleStyle?: string;
  onSubmitScore?: (lb: GameLeaderboard) => void;
  /** v2.2.8 — title-click nav target. */
  titleLinkTo?: string;
  titleLinkOnClick?: (e: React.MouseEvent) => void;
  /** v2.238.0 (B24) — where the tournament chip leads; omitted = a plain chip. */
  chipLinkTo?: string;
  /** B35 — an ACTIVE event round's own page. */
  eventLinkTo?: string;
  /** v2.109.0 (score-gesture-photos) — opens the game quick popup. */
  onOpenQuickView?: () => void;
}

function resolveImages(lb: GameLeaderboard) {
  const effectiveBgId = (lb.bgStyleId && lb.bgHasBg !== 0) ? lb.bgStyleId
    : (lb.catalogueStyleId && lb.catHasBg !== 0) ? lb.catalogueStyleId : null;
  const effectiveLogoId = (lb.logoStyleId && lb.logoHasHeader !== 0) ? lb.logoStyleId
    : (lb.catalogueStyleId && lb.catHasHeader !== 0) ? lb.catalogueStyleId : null;
  // v2.0.3: fall back to catalogue image when no style_id is set. Previously
  // cards with no style mapping rendered blank; now they show the default
  // catalogue art, which admins can override via the style editor.
  const styleBgUrl = effectiveBgId ? `/api/styles/images/backgrounds/${effectiveBgId}.png` : null;
  const bgImage = styleBgUrl || lb.imageUrl || null;
  const styleHeaderUrl = effectiveLogoId && !lb.styleHeaderDisabled ? `/api/styles/images/headers/${effectiveLogoId}.png` : null;
  return { bgImage, styleHeaderUrl };
}

export default function ShowcaseCard({
  lb,
  slug,
  roomId,
  theme,
  maxScores,
  minScores = 20,
  showTimer = true,
  cardBgFill = false,
  gameHeaderEnabled = true,
  titleFontSize,
  gameTitleStyle = 'default',
  qrMode = 'disabled',
  qrSize = 30,
  qrPosition = 'top-center',
  qrOffsetPx = DEFAULT_QR_OFFSET_PX,
  titleLinkTo,
  titleLinkOnClick,
  chipLinkTo,
  eventLinkTo,
  onOpenQuickView,
}: ShowcaseCardProps) {
  const { bgImage, styleHeaderUrl } = resolveImages(lb);
  // v2.122.1 — the fill layer's framing (see useCoverFraming).
  const { ref: bgLayerRef, data: bgLayerData, style: bgLayerStyle } = useCoverFraming(cardBgFill ? bgImage : null, lb);
  // v2.131.1 — Showcase's own art-mode text already comes from the theme's
  // FIXED palette (that is why it never had the light-theme bug), but the same
  // root classes go on for consistency: any token-driven child inside an
  // art-filled card resolves dark, like Banner/Minimal/Arcade. See index.css.
  const artFilled = !!(cardBgFill && bgImage);
  const displayName = lb.displayName || lb.gameName;
  const { expandedPlayer, playerHistory, historyLoading, togglePlayer, hasMultiple } = useScoreExpand(roomId, lb.gameId, lb.gameName, lb.rankings.length);

  const countdown = useMaintenanceCountdown(lb.nextMaintenanceAt);
  // v2.238.0 (B24): a finished card shows when it ended in the timer slot.
  const timerText = cardTimerText(lb, countdown);

  const podiumEntries = lb.rankings.slice(0, 3);
  const listEntries = lb.rankings.slice(3, maxScores);
  const isChipPodium = theme.podiumVariant === 'chip';
  const isHoloPodium = theme.podiumVariant === 'holo-steps';

  // D1 (v2.34.0) — reserve two title lines (a longer title wraps on, never
  // cut short) so one that wraps once
  // doesn't push the meta row / podium down vs sibling cards in the same
  // row. Uses the SAME default the title's fontSize style falls back to.
  const effectiveTitleFontSize = titleFontSize || 18;
  const titleBoxMinHeight = effectiveTitleFontSize * 1.2 * 2;

  // Minimum height: podium (~180px) + remaining score rows (~32px each)
  const minListRows = Math.max(0, minScores - 3);
  const contentMinHeight = 180 + minListRows * 32;

  // Uniform top padding — all Showcase cards reserve space for identifier images
  // so card frames align even when some cards have identifiers and others don't
  // v2.115.0: art off means no identifier to float, so the title area also
  // drops the 90px it reserves for one.
  const hasFloatImage = !!styleHeaderUrl && gameHeaderEnabled;
  const floatPadTop = 42;

  const qrMetrics = qrEdgeMetrics(qrSize, qrMode !== 'disabled', qrPosition, qrOffsetPx);

  /** A top QR code sits in room of its own above the card, as on the other styles. */
  const qrTop = qrPosition === 'top-center' ? qrMetrics.outside : 0;

  return (
    <div style={{ position: 'relative', paddingTop: floatPadTop + qrTop, maxWidth: '100%' }}>
      {/* Google Fonts */}
      <link rel="stylesheet" href={theme.googleFontsUrl} />

      {/* Floating identifier image */}
      {hasFloatImage && (
        <div style={{
          position: 'absolute',
          top: qrTop,
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 10,
          filter: 'drop-shadow(0 6px 20px rgba(0,0,0,0.7))',
        }}>
          <img
            src={styleHeaderUrl!}
            alt=""
            decoding="async"
            style={{ display: 'block', objectFit: 'contain', maxWidth: 180, maxHeight: 130 }}
          />
        </div>
      )}

      {/* Card shell. S21 — scoreboard-card-slot: forces width:100% at <=640px
          (see BannerCard.tsx for the full rationale). */}
      <div className={`scoreboard-card-slot${artFilled ? ' sb-theme-scope sb-on-art' : ''}`} style={{
        width: 380,
        maxWidth: '100%',
        position: 'relative',
        overflow: 'hidden',
        borderRadius: theme.cardBorderRadius,
        border: theme.cardBorder,
        background: theme.cardBg,
        boxShadow: theme.cardShadow,
        backdropFilter: theme.backdropFilter,
        fontFamily: theme.fontFamily,
        minHeight: contentMinHeight,
        display: 'flex',
        flexDirection: 'column',
      }}>
        {/* Card background fill — v2.0.3: accepts catalogue image fallback too. */}
        {cardBgFill && bgImage && (
          <>
            <div
              ref={bgLayerRef}
              {...bgLayerData}
              style={{
                position: 'absolute', inset: 0, zIndex: 0,
                backgroundImage: `url(${bgImage})`,
                ...bgLayerStyle,
              }}
            />
            <div style={{ position: 'absolute', inset: 0, zIndex: 0, background: 'rgba(0,0,0,0.55)' }} />
          </>
        )}
        {/* W82 — the viewer's attempts left, flush in the top-left corner (the
            shell clips it to its radius), above the content layer (zIndex 4)
            and clear of the centred title, which starts 20px down. */}
        <CardAttemptsLeft lb={lb} className="absolute left-0 top-0 z-[5]" />

        {/* Background decoration (circuit board for neon-circuit) */}
        {theme.BackgroundDecoration ? <theme.BackgroundDecoration /> : null}
        {isChipPodium && <CircuitBoardBackground />}

        {/* Scanline overlay */}
        {theme.hasScanlines && <ScanlineOverlay />}

        {/* Glow nodes */}
        {theme.GlowNodes ? <theme.GlowNodes /> : null}
        {isChipPodium && <GlowNodes />}

        {/* Accent bar */}
        {theme.accentBar && (
          <div style={{
            height: 2,
            position: 'relative',
            zIndex: 3,
            background: theme.accentBar,
            boxShadow: theme.accentBarShadow,
          }} />
        )}

        {/* Content area */}
        <div style={{ position: 'relative', zIndex: 4, display: 'flex', flexDirection: 'column', flex: 1, ...(cardBgFill ? { textShadow: '0 1px 6px rgba(0,0,0,0.9), 0 0 2px rgba(0,0,0,0.7)' } : {}) }}>
          {/* Title area. v2.2.8: title is a Link to Room Game Detail. */}
          <div
            style={{
              textAlign: 'center',
              padding: hasFloatImage ? '90px 24px 4px' : '20px 24px 4px',
              position: 'relative',
            }}
          >
            {titleLinkTo ? (
              <Link
                to={titleLinkTo}
                onClick={titleLinkOnClick}
                data-tour="game-card-title"
                {...CARD_TITLE}
                className={getTitleStyleClass(gameTitleStyle)}
                style={{
                  fontSize: titleFontSize || 18,
                  fontWeight: 700 as const,
                  ...(gameTitleStyle === 'default' ? { color: theme.titleColor, textShadow: theme.titleTextShadow } : {}),
                  lineHeight: 1.2,
                  marginBottom: 6,
                  fontFamily: theme.fontFamily,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  overflowWrap: 'break-word',
                  wordBreak: 'break-word',
                  textAlign: 'center',
                  textDecoration: 'none',
                  minHeight: cardTitleMinHeight(titleBoxMinHeight),
                }}
              >
                <span>{displayName}</span>
                <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
              </Link>
            ) : (
              <h2 {...CARD_TITLE} className={getTitleStyleClass(gameTitleStyle)} style={{
                fontSize: titleFontSize || 18,
                fontWeight: 700 as const,
                ...(gameTitleStyle === 'default' ? { color: theme.titleColor, textShadow: theme.titleTextShadow } : {}),
                lineHeight: 1.2,
                marginBottom: 6,
                fontFamily: theme.fontFamily,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                overflowWrap: 'break-word',
                wordBreak: 'break-word',
                minHeight: cardTitleMinHeight(titleBoxMinHeight),
                textAlign: 'center',
              }}>
                <span>{displayName}</span>
                <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
              </h2>
            )}

            {/* Meta: badge + timer */}
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', columnGap: 12, rowGap: 6 }}>
              {(() => {
                // v2.4.0: pinned games get a "Pinned" chip in place of the
                // tournament badge. Rendering preserves theme colors.
                if (lb.isPinned) {
                  return (
                    <span className="sb-fs-12" style={{
                      padding: '4px 12px',
                      borderRadius: theme.badgeBorder ? 4 : 6,
                      background: cardBgFill ? 'rgba(0,0,0,0.6)' : theme.badgeBg,
                      border: theme.badgeBorder || 'none',
                      color: theme.badgeColor,
                      fontSize: 12,
                      letterSpacing: 2,
                      textTransform: 'uppercase' as const,
                      fontWeight: 600,
                      textShadow: cardBgFill ? '0 1px 4px rgba(0,0,0,0.8)' : undefined,
                    }}>Pinned</span>
                  );
                }
                const tBadge = lb.tournamentType ? TOURNAMENT_BADGE_COLORS[lb.tournamentType.toUpperCase()] : null;
                const label = tournamentChipLabel(lb);
                // v2.0.1: hide the tournament badge when label is empty (catalogue
                // / community rows have no tournament context to surface).
                if (!label) return null;
                return (
              <TournamentChipLink to={chipLinkTo} lb={lb} onDark>
              <span className="sb-fs-12" style={{
                padding: '4px 12px',
                borderRadius: tBadge ? 4 : (theme.badgeBorder ? 4 : 6),
                background: cardBgFill
                  ? (tBadge ? `linear-gradient(${tBadge.bg}, ${tBadge.bg}), rgba(0,0,0,0.7)` : 'rgba(0,0,0,0.6)')
                  : (tBadge?.bg ?? theme.badgeBg),
                border: tBadge ? `1px solid ${tBadge.border}` : (theme.badgeBorder || 'none'),
                color: tBadge?.onDark ?? theme.badgeColor,
                fontSize: 12,
                letterSpacing: 2,
                textTransform: 'uppercase' as const,
                fontWeight: 600,
                textShadow: cardBgFill ? '0 1px 4px rgba(0,0,0,0.8)' : undefined,
              }}>
                {label}
              </span>
              </TournamentChipLink>
                );
              })()}
              {lb.gameStatus === 'COMPLETED' && (
                // RTX demo feedback (2026-08-09): was theme.badgeColor, a
                // per-theme decorative accent (green/purple/etc, not
                // contrast-tuned for warning semantics) — too subtle on
                // several themes. `--color-neon-amber` is the app-wide
                // warning/lock idiom (see ScoreboardComponents.tsx /
                // BannerCard.tsx / MinimalCard.tsx) and is per-theme
                // contrast-tuned, unlike a raw hex.
                <Lock size={15} strokeWidth={2.5} style={{ color: 'var(--color-neon-amber)', flexShrink: 0 }} />
              )}
              {showTimer && timerText && (
                <span className="sb-fs-12" style={{
                  fontSize: 12,
                  color: cardBgFill ? 'rgba(255,255,255,0.7)' : theme.timerColor,
                  fontFamily: theme.monoFontFamily,
                  letterSpacing: 1,
                }}>
                  {timerText}
                </span>
              )}
            </div>
          </div>

          {/* Divider */}
          <div style={{
            height: 1,
            margin: '14px 20px',
            background: theme.dividerBg,
          }} />

          {/* Podium (top 3) — always rendered, blank slots when no entries */}
          {isChipPodium ? (
            <div style={{ position: 'relative' }}>
              <PodiumBackground />
              <ShowcasePodium entries={podiumEntries} theme={theme} slug={slug} hasMultiple={hasMultiple} expandedPlayer={expandedPlayer} playerHistory={playerHistory} historyLoading={historyLoading} onTogglePlayer={togglePlayer} onOpenQuickView={onOpenQuickView} />
            </div>
          ) : isHoloPodium ? (
            /* holo-steps gets slug (linked usernames); the pyramid branch below
               deliberately stays slug-less — its no-link rendering predates
               this variant and is not this change's to alter. */
            <ShowcasePodium entries={podiumEntries} theme={theme} slug={slug} hasMultiple={hasMultiple} expandedPlayer={expandedPlayer} playerHistory={playerHistory} historyLoading={historyLoading} onTogglePlayer={togglePlayer} onOpenQuickView={onOpenQuickView} />
          ) : (
            <ShowcasePodium entries={podiumEntries} theme={theme} hasMultiple={hasMultiple} expandedPlayer={expandedPlayer} playerHistory={playerHistory} historyLoading={historyLoading} onTogglePlayer={togglePlayer} onOpenQuickView={onOpenQuickView} />
          )}

          {/* Divider before list */}
          {listEntries.length > 0 && (
            <div style={{
              height: 1,
              margin: '14px 20px',
              background: theme.dividerBg,
            }} />
          )}

          {/* Score list (ranks 4+) */}
          <ScoreList
            entries={listEntries}
            slug={slug}
            fontFamily={theme.fontFamily}
            monoFontFamily={theme.monoFontFamily}
            zebraStripe={theme.rowZebraStripe}
            hoverBorder={theme.rowHoverBorder}
            rankColor={isHoloPodium ? 'rgba(255,255,255,0.45)' : theme.rankColor}
            nameColor={isHoloPodium ? 'rgba(255,255,255,0.95)' : theme.nameColor}
            scoreColor={isHoloPodium ? 'rgba(255,255,255,0.85)' : theme.scoreColor}
            glassRows={isHoloPodium}
            hasMultiple={hasMultiple}
            expandedPlayer={expandedPlayer}
            playerHistory={playerHistory}
            historyLoading={historyLoading}
            onTogglePlayer={togglePlayer}
            onOpenQuickView={onOpenQuickView}
          />

          {/* Spacer pushes footer to card bottom */}
          <div style={{ flex: 1 }} />

          {/* A51.5 — the table the pick chose, above the action strips. */}
          <CardPlayTable
            lb={lb}
            className="px-6"
            style={{
              borderTopColor: cardBgFill ? 'rgba(255,255,255,0.15)' : theme.footerBorder,
              ...(cardBgFill ? { background: 'rgba(0,0,0,0.3)' } : {}),
            }}
          />
          {/* W56 — Start attempts, directly above the footer (the card's action strip). */}
          <CardAttemptStart
            lb={lb}
            className="px-6"
            style={{
              borderTopColor: cardBgFill ? 'rgba(255,255,255,0.15)' : theme.footerBorder,
              ...(cardBgFill ? { background: 'rgba(0,0,0,0.3)' } : {}),
            }}
          />
          {/* v2.234.0 (A36) — Join on AtGames, same strip. */}
          <CardAtGamesJoin
            lb={lb}
            className="px-6"
            style={{
              borderTopColor: cardBgFill ? 'rgba(255,255,255,0.15)' : theme.footerBorder,
              ...(cardBgFill ? { background: 'rgba(0,0,0,0.3)' } : {}),
            }}
          />

          {/* Footer */}
          <div style={{
            borderTop: `1px solid ${cardBgFill ? 'rgba(255,255,255,0.15)' : theme.footerBorder}`,
            padding: `10px 24px ${10 + qrMetrics.footerExtra}px 24px`,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            // G22: the player count drops under the link when both no longer fit at 12px.
            flexWrap: 'wrap',
            columnGap: 8,
            rowGap: 4,
            ...(cardBgFill ? { background: 'rgba(0,0,0,0.3)' } : {}),
          }}>
            <CardEventLink
              to={eventLinkTo}
              lb={lb}
              className="sb-hit sb-hit--foot active:opacity-70"
              style={{
                fontSize: 12,
                color: cardBgFill ? 'rgba(255,255,255,0.7)' : theme.linkColor,
                fontWeight: 500,
                textDecoration: 'none',
                letterSpacing: theme.linkLetterSpacing ? parseFloat(theme.linkLetterSpacing) : undefined,
                textTransform: 'uppercase' as const,
                whiteSpace: 'nowrap',
              }}
            >
              <a
                href={`/${slug}/games/${encodeURIComponent(lb.gameName)}`}
                className="sb-hit sb-hit--foot active:opacity-70"
                style={{
                  fontSize: 12,
                  color: cardBgFill ? 'rgba(255,255,255,0.7)' : theme.linkColor,
                  fontWeight: 500,
                  textDecoration: 'none',
                  letterSpacing: theme.linkLetterSpacing ? parseFloat(theme.linkLetterSpacing) : undefined,
                  textTransform: 'uppercase' as const,
                  whiteSpace: 'nowrap',
                }}
              >
                Full Leaderboard &rarr;
              </a>
            </CardEventLink>
            <span className="sb-fs-12" style={{ fontSize: 12, flexShrink: 0, marginLeft: 'auto', color: cardBgFill ? 'rgba(255,255,255,0.55)' : theme.metaColor }}>
              {lb.rankings.length} player{lb.rankings.length !== 1 ? 's' : ''}
            </span>
          </div>
        </div>

      </div>

      {/* QR code — outside the card shell, anchored to the top or bottom edge
          and horizontally centred. Showcase keeps its absolute positioning
          (its shell owns the card's height), so the sign convention is applied
          to the edge offset directly: `outside` is how far past the edge the
          QR sits, which a negative `qrOffsetPx` shrinks into an overlap. */}
      {qrMode !== 'disabled' && (
        qrPosition === 'bottom-center' ? (
          <div style={{ position: 'absolute', bottom: -qrMetrics.outside, left: '50%', transform: 'translateX(-50%)', zIndex: 15 }}>
            <GameQRCode slug={slug} gameId={lb.gameId} size={qrSize} />
          </div>
        ) : (
          <div style={{ position: 'absolute', top: 0, left: '50%', transform: 'translateX(-50%)', zIndex: 15 }}>
            <GameQRCode slug={slug} gameId={lb.gameId} size={qrSize} />
          </div>
        )
      )}
    </div>
  );
}
