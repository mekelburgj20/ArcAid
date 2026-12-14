import { createContext } from 'react';

/**
 * Whether the theme this subtree is drawn in is light or dark. `ThemeProvider`
 * sets it for the page; `ScoreboardSurface` sets it again when `themeClass`
 * draws the board in another theme (the admin's preview of the room).
 */
export const ThemePolarityContext = createContext<'light' | 'dark'>('dark');
