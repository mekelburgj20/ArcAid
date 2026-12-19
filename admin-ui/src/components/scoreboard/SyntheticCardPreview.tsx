import { useEffect, useState, type ReactNode } from 'react';
import ScoreCardGrid from '../ScoreCardGrid';
import { buildSyntheticLeaderboard, type SyntheticCardSource } from './syntheticLeaderboard';
import { api } from '../../lib/api';
import { getPortal } from '../../lib/portal';
import { normalizeThemeId } from '../../lib/themeIds';
import { deriveScoreboardConfig, deriveCardProps, getCardWidth } from '../../lib/scoreboardConfig';
import type { CardStyleDraft } from './cardEditSession';

/**
 * v2.124.0 (C3) — ONE card, rendered exactly the way this room renders it, for
 * the pages that have no board to point at.
 *
 * The admin Leaderboard's card editor previews on the real card because the
 * real card is right there. GameLibrary and Tournaments edit art for games that
 * are not on screen, and `StylePicker` "solved" that with a 128px-tall strip
 * that shared neither the card's aspect ratio nor its style, theme or fill
 * setting — the structural reason "the framing doesn't look like the card
 * sizing" was unavoidable there.
 *
 * So this builds a MOCK row and hands it to `ScoreCardGrid`, the same one-card
 * path the public Scores tabs use. Everything that decides how the card looks
 * comes from the room: `GET /rooms/:roomId/scoreboard-config` is the same
 * allowlisted map the public board reads (Style, Theme, fill, spacing, scores
 * per card…), and the room's PUBLIC theme is scoped onto the subtree, because
 * `/:slug/admin/*` runs on the admin's personal theme and an otherwise-perfect
 * preview in the wrong colours is still a lie.
 *
 * Only the PLAYERS are fake. Six deterministic rows, no real names — a preview
 * that showed real people would invite an admin to read it as data.
 */

export interface SyntheticCardPreviewProps {
  roomId: string;
  source: SyntheticCardSource;
  /** The live edit session's overlay, merged before render. */
  overlay?: CardStyleDraft;
  /**
   * Skips the fetch. Tests pass it; so could a host that already holds the
   * room's config. `null` means "still loading".
   */
  config?: Record<string, string> | null;
  roomName?: string;
  slug?: string;
  /** Reports the room config once it lands — the editor needs
   *  `SCOREBOARD_CARD_BG_FILL` to be honest about framing. */
  onConfig?: (config: Record<string, string>) => void;
  /** The framing drag overlay, rendered as a sibling ON the card. */
  children?: ReactNode;
}

export default function SyntheticCardPreview({
  roomId,
  source,
  overlay,
  config: configProp,
  roomName,
  slug,
  onConfig,
  children,
}: SyntheticCardPreviewProps) {
  const [fetched, setFetched] = useState<Record<string, string> | null>(null);
  const [roomTheme, setRoomTheme] = useState<string | null>(null);

  useEffect(() => {
    if (configProp !== undefined) return;
    let cancelled = false;
    api.get<Record<string, string>>(`/rooms/${roomId}/scoreboard-config`)
      .then(c => { if (!cancelled) { setFetched(c); onConfig?.(c); } })
      .catch(() => { if (!cancelled) setFetched({}); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, configProp === undefined]);

  useEffect(() => {
    if (configProp) onConfig?.(configProp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configProp]);

  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    getPortal(slug)
      .then(p => { if (!cancelled) setRoomTheme(normalizeThemeId(p.public_theme || p.ui_theme) || 'dark'); })
      .catch(() => { if (!cancelled) setRoomTheme('dark'); });
    return () => { cancelled = true; };
  }, [slug]);

  const config = configProp !== undefined ? configProp : fetched;

  if (!config) {
    return (
      <div data-testid="synthetic-card-preview" className="flex justify-center py-10">
        <div className="w-8 h-8 border-2 border-neon-cyan/30 border-t-neon-cyan rounded-full animate-spin" />
      </div>
    );
  }

  const lb = buildSyntheticLeaderboard(source, overlay);
  // The wrapper is pinned to the card's own width so the drag overlay's
  // `inset-0` is the CARD, not the column it is centred in — `ScoreCardGrid`
  // centres a lone card inside whatever space it is given.
  const cardWidth = config.SCOREBOARD_STYLE
    ? getCardWidth(deriveScoreboardConfig(config, roomName).style)
    : deriveCardProps(config, roomName).cardWidth;

  // `sb-theme-scope` restates the default dark tokens so the preview stays dark
  // even when this admin's own UI theme is light (see index.css).
  const themeClass = `sb-theme-scope${roomTheme && roomTheme !== 'dark' ? ` theme-${roomTheme}` : ''}`;

  return (
    <div data-testid="synthetic-card-preview" className={themeClass}>
      <div className="relative mx-auto w-full" style={{ maxWidth: `${cardWidth}px` }}>
        <ScoreCardGrid
          cards={[lb]}
          slug={slug || 'preview'}
          roomId={roomId}
          config={config}
          roomName={roomName || ''}
          loading={false}
          emptyState={null}
          linkFor={() => '#'}
          onSubmit={() => {}}
          /* Swallows the title click: a card inside a modal must not navigate
             the page out from under the edit session. */
          onTitleClick={() => {}}
        />
        {children}
      </div>
      <p className="mt-2 text-[10px] text-faint text-center">
        Sample players — the art, style and theme are this room’s real settings.
      </p>
    </div>
  );
}
