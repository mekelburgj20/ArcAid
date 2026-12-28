import { useState, useEffect, useContext } from 'react';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';
import { SearchInput } from './parts/Field';
import { api } from '../lib/api';
import { RoomContext } from '../contexts/RoomContext';
import type { ImageApplyType } from './scoreboard/CardStyleEditor';
import { compareByRank } from '../lib/searchRank';
import { useDepsChanged } from '../hooks/useDepsChanged';

interface LeaderboardGame {
  gameId: string;
  gameName: string;
  tournamentName: string;
  gameStatus: string;
}

interface LibraryGame {
  gameName: string;
}

interface GamePickerModalProps {
  styleName: string;
  styleId: string;
  onClose: () => void;
  onApplied: () => void;
}

export default function GamePickerModal({ styleName, styleId, onClose, onApplied }: GamePickerModalProps) {
  const roomCtx = useContext(RoomContext);
  const roomId = roomCtx?.roomId;
  const [leaderboardGames, setLeaderboardGames] = useState<LeaderboardGame[]>([]);
  const [libraryGames, setLibraryGames] = useState<LibraryGame[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');
  const [selectedGame, setSelectedGame] = useState<LeaderboardGame | LibraryGame | null>(null);
  const [imageType, setImageType] = useState<ImageApplyType>('both');
  const [applyToActive, setApplyToActive] = useState(true);
  const [makeDefault, setMakeDefault] = useState(true);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');

  const isLeaderboardGame = (g: LeaderboardGame | LibraryGame): g is LeaderboardGame => 'gameId' in g;
  const getGameName = (g: LeaderboardGame | LibraryGame) => isLeaderboardGame(g) ? g.gameName : g.gameName;

  // Another room's games are loading from the render that names the room (X8.2).
  const roomChanged = useDepsChanged([roomId]);
  if (roomChanged && roomId) setLoading(true);

  useEffect(() => {
    if (!roomId) return;
    api.get<{ leaderboardGames: LeaderboardGame[]; libraryGames: LibraryGame[] }>(
      `/rooms/${roomId}/admin/games-for-picker`
    ).then(data => {
      setLeaderboardGames(data.leaderboardGames);
      setLibraryGames(data.libraryGames);
    }).catch(() => {
      setError('Failed to load games');
    }).finally(() => setLoading(false));
  }, [roomId]);

  const filterLower = filter.toLowerCase();
  const trimmedFilter = filter.trim();
  const filteredLB = leaderboardGames.filter(g => g.gameName.toLowerCase().includes(filterLower));
  const filteredLib = libraryGames.filter(g => g.gameName.toLowerCase().includes(filterLower));
  // Search-relevance work package (2026-08-13): nearest-exact-match first.
  if (trimmedFilter) {
    filteredLB.sort(compareByRank(trimmedFilter, g => g.gameName));
    filteredLib.sort(compareByRank(trimmedFilter, g => g.gameName));
  }

  const handleApply = async () => {
    if (!selectedGame || !roomId) return;
    setApplying(true);
    try {
      if (isLeaderboardGame(selectedGame)) {
        if (applyToActive) {
          if (imageType === 'both') {
            await api.put(`/rooms/${roomId}/admin/games/${selectedGame.gameId}/style`, {
              catalogueStyleId: styleId, headerDisabled: false,
            });
          } else {
            await api.put(`/rooms/${roomId}/admin/games/${selectedGame.gameId}/image`, {
              styleId, imageType,
            });
          }
        }
        if (makeDefault) {
          if (imageType === 'both') {
            await api.put(`/rooms/${roomId}/game_library/${encodeURIComponent(selectedGame.gameName)}/style`, {
              catalogueStyleId: styleId, headerDisabled: false,
            });
          } else {
            await api.put(`/rooms/${roomId}/game_library/${encodeURIComponent(selectedGame.gameName)}/image`, {
              styleId, imageType,
            });
          }
        }
      } else {
        // Library-only game — set as default
        if (imageType === 'both') {
          await api.put(`/rooms/${roomId}/game_library/${encodeURIComponent(selectedGame.gameName)}/style`, {
            catalogueStyleId: styleId, headerDisabled: false,
          });
        } else {
          await api.put(`/rooms/${roomId}/game_library/${encodeURIComponent(selectedGame.gameName)}/image`, {
            styleId, imageType,
          });
        }
      }
      onApplied();
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Failed to apply style');
    } finally {
      setApplying(false);
    }
  };

  const close = (next: boolean) => { if (!next) onClose(); };

  if (!roomId) {
    return (
      <Dialog
        open
        onOpenChange={close}
        label="Style"
        title="Apply to Game"
        description="Apply to Game is only available from a room admin context."
        footer={<Button variant="secondary" onClick={onClose}>Close</Button>}
      />
    );
  }

  return (
    <Dialog
      open
      onOpenChange={close}
      size="md"
      label="Style"
      title="Apply to Game"
      description={styleName}
      footer={selectedGame && (
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            onClick={handleApply}
            disabled={applying || (isLeaderboardGame(selectedGame) && !applyToActive && !makeDefault)}
          >
            {applying ? 'Applying...' : 'Apply'}
          </Button>
        </>
      )}
    >
      {/* Image type selector */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <span className="text-sm text-muted">Apply as:</span>
        <div className="inline-flex rounded border border-border overflow-hidden">
          {(['both', 'background', 'logo'] as const).map(t => (
            <button
              key={t}
              type="button"
              aria-pressed={imageType === t}
              onClick={() => setImageType(t)}
              className={`px-3 py-1 text-xs border-0 cursor-pointer transition-colors ${
                imageType === t ? 'bg-neon-cyan/20 text-neon-cyan' : 'bg-surface text-muted hover:text-primary'
              }`}
            >
              {t === 'both' ? 'Both' : t === 'background' ? 'Background' : 'Identifier'}
            </button>
          ))}
        </div>
      </div>

      <SearchInput
        id="style-game-filter"
        label="Filter games"
        value={filter}
        onChange={e => setFilter(e.target.value)}
        placeholder="Filter games..."
        className="mb-3"
      />

      {/* Game list: scrolls by itself, so the options for the picked game stay in view under it. */}
      <div className="max-h-[30vh] sm:max-h-[38vh] overflow-y-auto">
        {loading ? (
          <div className="text-center text-muted py-8">Loading games...</div>
        ) : error ? (
          <div className="text-center text-neon-coral py-8 text-sm">{error}</div>
        ) : (
          <>
            {/* Leaderboard games */}
            {filteredLB.length > 0 && (
              <div className="mb-3">
                <p className="text-xs text-faint uppercase tracking-wider mb-1.5">Current Games</p>
                {filteredLB.map(g => {
                  const isSelected = selectedGame && isLeaderboardGame(selectedGame) && selectedGame.gameId === g.gameId;
                  return (
                    <button
                      type="button"
                      aria-pressed={!!isSelected}
                      key={g.gameId}
                      onClick={() => { setSelectedGame(g); setApplyToActive(true); setMakeDefault(true); }}
                      className={`w-full text-left flex items-center justify-between gap-2 px-3 py-2 rounded cursor-pointer transition-colors mb-0.5 ${
                        isSelected ? 'bg-neon-cyan/10 border border-neon-cyan/30' : 'hover:bg-raised border border-transparent'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-sm text-primary break-words">{g.gameName}</div>
                        <div className="text-xs text-faint">{g.tournamentName}</div>
                      </div>
                      <span className={`text-xs px-1.5 py-0.5 rounded ${
                        g.gameStatus === 'ACTIVE' ? 'bg-neon-green/10 text-neon-green' : 'bg-neon-amber/10 text-neon-amber'
                      }`}>
                        {g.gameStatus === 'ACTIVE' ? 'Active' : 'Locked'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Library games */}
            {filteredLib.length > 0 && (
              <div>
                <p className="text-xs text-faint uppercase tracking-wider mb-1.5">Library Games</p>
                {filteredLib.map(g => {
                  const isSelected = selectedGame && !isLeaderboardGame(selectedGame) && getGameName(selectedGame) === g.gameName;
                  return (
                    <button
                      type="button"
                      aria-pressed={!!isSelected}
                      key={g.gameName}
                      onClick={() => { setSelectedGame(g); setMakeDefault(true); }}
                      className={`w-full text-left flex items-center px-3 py-2 rounded cursor-pointer transition-colors mb-0.5 ${
                        isSelected ? 'bg-neon-cyan/10 border border-neon-cyan/30' : 'hover:bg-raised border border-transparent'
                      }`}
                    >
                      <div className="text-sm text-primary break-words">{g.gameName}</div>
                    </button>
                  );
                })}
              </div>
            )}

            {filteredLB.length === 0 && filteredLib.length === 0 && (
              <div className="text-center text-muted py-8 text-sm">No games found.</div>
            )}
          </>
        )}
      </div>

      {/* Options for the picked game */}
      {selectedGame && (
        <div className="border-t border-border pt-3 mt-3">
          {isLeaderboardGame(selectedGame) ? (
            <div className="space-y-2 mb-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={applyToActive} onChange={e => setApplyToActive(e.target.checked)} className="accent-neon-cyan" />
                <span className="text-sm text-muted">Apply to active game</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={makeDefault} onChange={e => setMakeDefault(e.target.checked)} className="accent-neon-cyan" />
                <span className="text-sm text-muted">Set as default for future games</span>
              </label>
            </div>
          ) : (
            <p className="text-sm text-muted mb-3">
              This will set the default {imageType === 'logo' ? 'logo' : imageType === 'background' ? 'background' : 'style'} for future games of <strong className="text-primary">{getGameName(selectedGame)}</strong>.
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}
