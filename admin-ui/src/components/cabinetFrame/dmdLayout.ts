import { CABINET_DMD_DOT_RECT } from '../../lib/cabinetFrameTypes';

/**
 * Where the DMD picture's parts sit on the 1920x1200 panel (W145).
 *
 * The cabinet's window does not show the whole panel. On the owner's 4KP
 * (HA9920, photo 2026-12-12, measured against the dot window's border) it
 * shows rows 68 to 1125 and columns 30 to 1920 from straight on, so about
 * 70 px are hidden at the top and 75 at the bottom. Everything a player has to
 * read stays inside DMD_VISIBLE with DMD_MARGIN to spare (a player's eyes are
 * above the screen, which hides a little more of the top).
 */
export const DMD_VISIBLE = { top: 68, bottom: 1125, left: 30, right: 1920 } as const;
export const DMD_MARGIN = 60;

const R = CABINET_DMD_DOT_RECT;

/** The dot window's border (cabinetFrame.css `.cf-dots`) reaches this far outside its rect. */
export const DMD_DOTS_RING = 11;

/** Top of the header (the label, then the title). */
export const DMD_HEAD_TOP = 140;
/** The title ends above this row: clear of the dot window's border. */
export const DMD_TITLE_BOTTOM = R.y - DMD_DOTS_RING - 5;
/** Top of the footer row (its chips carry the kit's own top margin). */
export const DMD_FOOT_TOP = R.y + R.h + 16;
