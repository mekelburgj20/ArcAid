import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, Home, Layers, Trophy } from 'lucide-react';
import ArcaidPage from '../components/parts/ArcaidPage';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import EmptyState from '../components/parts/EmptyState';
import { ListRows, ListRow } from '../components/parts/ListRow';
import { SkeletonRows } from '../components/parts/Skeleton';
import { RailTabs } from '../components/parts/Tabs';
import { tabPanelProps } from '../components/parts/tabPanel';
import ArcaidPointsExplainer from '../components/ArcaidPointsExplainer';
import BoardChips from '../components/BoardChips';
import { SmallBoardLabel } from '../components/BoardGroupNote';
import BoardViewControls from '../components/BoardViewControls';
import BoardViewEmpty from '../components/BoardViewEmpty';
import FollowButton from '../components/FollowButton';
import LoadFailedNotice from '../components/LoadFailedNotice';
import LoginButtons from '../components/LoginButtons';
import PlayerTile from '../components/PlayerTile';
import StandingsBreakdown from '../components/StandingsBreakdown';
import { useToast } from '../components/Toast';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { useStandingsView } from '../hooks/useBoardView';
import { useFollowing } from '../hooks/useFollowing';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { isShownOn, useStandingsProfile } from '../hooks/useStandingsProfile';
import { ARCAID_POINTS_TITLE } from '../lib/arcaidPointsText';
import { boardGroupLabel, boardGroupSlice } from '../lib/boardGroups';
import { groupOf, SCORES_CHOICES, STANDINGS_PROFILE_PATH, withStandingsView, type StandingsScores } from '../lib/boardView';
import { CARD_CATEGORY_ORDER, getCardCategoryLabel } from '../lib/scoreProvenance';
import { noMachineFor, tablesCounted, type StandingsPage, type StandingsRow } from '../lib/standings';

const PAGE_SIZE = 50;
const NONE: StandingsPage = { data: [], me: null, total: 0, hasMore: false };
const SCORES_TABS = SCORES_CHOICES.map(([id, label]) => ({ id, label }));
const CATEGORY_CHOICES: Array<readonly [string, string]> = [
  ['all', 'All'], ...CARD_CATEGORY_ORDER.map(id => [id, getCardCategoryLabel(id)!] as const),
];
const LINK = 'flex items-center gap-1.5 text-sm text-muted hover:text-neon-cyan transition-colors no-underline';

function Row({ row, follow, onOpen }: { row: StandingsRow; follow: boolean; onOpen: () => void }) {
  return (
    <ListRow
      lead={row.place}
      tile={<PlayerTile player={row} />}
      name={row.name}
      caption={`${row.is_me ? 'You · ' : ''}${tablesCounted(row)}`}
      value={<>{row.points.toLocaleString()} <span className="text-xs font-semibold text-muted">pts</span></>}
      trailing={follow && !row.is_me ? <FollowButton userId={row.user_id} name={row.name} quiet /> : undefined}
      onClick={onOpen}
    />
  );
}

/**
 * Global Standings (B32.2, ADR 0044): Arcaid Points across every table on the
 * Global Scoreboard. Which scores, whose, when and which type of table all live
 * in the URL (`useStandingsView`). A row opens the player's breakdown.
 */
export default function Standings() {
  const { discordUser, playerToken, loginWithDiscord, loginWithGoogle } = useViewerAuth();
  const { view, wantsSignIn, setSlice, setWindow, setScores, setCategory, showAll } = useStandingsView();
  const location = useLocation();
  const { toast } = useToast();
  const following = useFollowing();
  const query = withStandingsView('', view).toString();
  /** What is on screen answers for this, and nothing older is let in. */
  const asked = `${query}|${playerToken ?? ''}`;
  const [answer, setAnswer] = useState<{ asked: string; page: StandingsPage }>({ asked: '', page: NONE });
  const page = answer.asked === asked ? answer.page : NONE;
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<{ id: string; name: string } | null>(null);

  const read = (offset: number, limit = PAGE_SIZE) => fetch(
    `/api/global/standings?${query ? `${query}&` : ''}limit=${limit}&offset=${offset}`,
    playerToken ? { headers: { Authorization: `Bearer ${playerToken}` } } : undefined,
  );
  const { load, phase } = useRetryingLoad(
    () => read(0),
    async res => { const body: StandingsPage = await res.json(); setAnswer({ asked, page: body }); },
    asked,
  );
  useEffect(() => { load(); }, [load, asked]);

  // A Follow press changes who is on a Friends list (as on a table's board).
  const followVersion = following.version;
  const seenFollowVersion = useRef(followVersion);
  useEffect(() => {
    if (seenFollowVersion.current === followVersion) return;
    seenFollowVersion.current = followVersion;
    if (view.slice === 'friends') load();
  }, [followVersion, view.slice, load]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const res = await read(page.data.length);
      if (!res.ok) throw new Error(String(res.status));
      const more: StandingsPage = await res.json();
      setAnswer(prev => (prev.asked !== asked ? prev : {
        asked,
        // The list can move between two pages; a player shows once.
        page: { ...more, data: [...prev.page.data, ...more.data.filter(r => !prev.page.data.some(p => p.user_id === r.user_id))] },
      }));
    } catch {
      toast("Couldn't load more players. Try again.", 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  const login = {
    onDiscord: () => loginWithDiscord('__global__', location.pathname + location.search),
    onGoogle: () => loginWithGoogle('__global__', location.pathname + location.search),
  };
  const ready = phase === 'ready' && answer.asked === asked;
  const signedIn = Boolean(discordUser && playerToken);
  // On a country, state or decade board a missing place means the switch is off, or no points (B32.5).
  const group = groupOf(view);
  const { profile } = useStandingsProfile(group !== null);
  const ownBoard = group !== null && Boolean(profile?.boards.includes(boardGroupSlice(group)));
  const offBoard = group !== null && profile !== null && !(ownBoard && isShownOn(profile, boardGroupSlice(group)));
  const noMachine = noMachineFor(view.scores, view.category);
  const showAllScores = <Button size="sm" onClick={() => setScores('all')}>Show All scores</Button>;

  const empty = () => {
    const followsNoOne = following.ready && following.ids.size === 0;
    if (noMachine && !(view.slice === 'friends' && followsNoOne)) {
      return <EmptyState title={noMachine.title} action={showAllScores}>{noMachine.text}</EmptyState>;
    }
    if (view.slice === 'everyone' && view.window === 'all') {
      return view.scores === 'witness' ? (
        <EmptyState title="No machine-recorded scores here yet" action={showAllScores}>
          The first one Arcaid Witness records takes first place.
        </EmptyState>
      ) : (
        <EmptyState
          title={view.category === 'all' ? 'No scores yet' : 'No scores of this type yet'}
          action={view.category === 'all' ? undefined : <Button size="sm" onClick={() => setCategory('all')}>Show every type</Button>}
        >
          The first player with a score on the Global Scoreboard takes first place.
        </EmptyState>
      );
    }
    return (
      <BoardViewEmpty
        view={view}
        where="here"
        followsNoOne={followsNoOne}
        filtered={view.category !== 'all' || view.scores === 'witness'}
        onEveryone={() => setSlice('everyone')}
        onAllTime={view.slice === 'everyone' ? showAll : () => setWindow('all')}
        onFollowHere
      />
    );
  };

  return (
    <ArcaidPage
      title="Global Standings"
      actions={(
        <>
          <Link to="/scoreboard" className={LINK}><Trophy size={16} aria-hidden="true" />Scoreboard</Link>
          <Link to="/" className={LINK}><Home size={16} aria-hidden="true" />Home</Link>
        </>
      )}
    >
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-w-0 flex-col gap-5 lg:order-2">
          {!wantsSignIn && (ready || phase !== 'retrying') && (
            <Panel title="Your place" testId="standings-me">
              {!signedIn ? (
                <div className="flex flex-col items-start gap-3">
                  <p className="text-sm text-primary">Log in to see where you stand.</p>
                  <LoginButtons onDiscordLogin={login.onDiscord} onGoogleLogin={login.onGoogle} buttonClassName="min-h-11 px-3 [&>span]:inline" />
                </div>
              ) : !ready ? (
                <SkeletonRows count={1} label="Loading your place" />
              ) : page.me ? (
                <ListRows label="Your place">
                  <Row row={page.me} follow={false} onOpen={() => setOpen({ id: page.me!.user_id, name: page.me!.name })} />
                </ListRows>
              ) : offBoard ? (
                <p className="text-sm text-primary">
                  You are not on this board: {boardGroupLabel(group!)}.
                  {ownBoard && <> <Link to={STANDINGS_PROFILE_PATH} className="text-neon-cyan underline underline-offset-2">Turn it on in your settings</Link></>}
                </p>
              ) : (
                <div className="flex flex-col items-start gap-3">
                  <p className="text-sm text-primary">
                    {view.scores === 'witness'
                      ? 'You have no Witness only points here yet.'
                      : 'You have no points here yet. A score on any table on the Global Scoreboard earns the first ones.'}
                  </p>
                  {view.scores === 'witness' && (
                    <Button variant="secondary" size="sm" onClick={() => setOpen({ id: discordUser!.discordId, name: discordUser!.username })}>
                      See why
                    </Button>
                  )}
                </div>
              )}
            </Panel>
          )}
          <Panel title="Arcaid Points">
            {/* A phone gets to the list sooner; the panel says the same. */}
            <p className="mb-3 hidden text-sm leading-relaxed text-primary sm:block">
              Every table on the Global Scoreboard earns you up to 100 points. Your best 20 add up to your total.
            </p>
            <details className="group">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold text-neon-cyan [&::-webkit-details-marker]:hidden">
                <ChevronDown size={16} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-180" />
                {ARCAID_POINTS_TITLE}
              </summary>
              <ArcaidPointsExplainer className="mt-2" />
            </details>
          </Panel>
        </div>

        <Panel title={ready ? `${page.total.toLocaleString()} ${page.total === 1 ? 'player' : 'players'}` : 'Players'}>
          <RailTabs
            label="Which scores count"
            idPrefix="standings"
            tabs={SCORES_TABS}
            value={view.scores}
            onChange={id => setScores(id as StandingsScores)}
          />
          <div {...tabPanelProps('standings', view.scores)} className="mt-5">
            <div className="mb-5 flex flex-col gap-4">
              <BoardChips label="Type of table" icon={Layers} choices={CATEGORY_CHOICES} value={view.category} onChoose={setCategory} />
              <BoardViewControls
                look="kit"
                view={view}
                onSlice={setSlice}
                onWindow={setWindow}
                signIn={wantsSignIn ? login : null}
                placeShown
              />
            </div>
            {!ready ? (
              phase === 'retrying'
                ? <LoadFailedNotice what="the standings" onRetry={load} className="py-10" />
                : <SkeletonRows count={8} label="Loading the standings" />
            ) : page.data.length === 0 ? empty() : (
              <>
                <SmallBoardLabel group={group} players={page.total} />
                <ListRows label="Global Standings">
                  {page.data.map(row => (
                    <Row key={row.user_id} row={row} follow={signedIn} onOpen={() => setOpen({ id: row.user_id, name: row.name })} />
                  ))}
                </ListRows>
                {page.hasMore && (
                  <div className="mt-5 flex justify-center">
                    <Button variant="secondary" onClick={() => void loadMore()} disabled={loadingMore}>
                      {loadingMore ? 'Loading' : 'Show more players'}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </Panel>
      </div>

      {open && (
        <StandingsBreakdown
          key={open.id}
          playerId={open.id}
          name={open.name}
          view={view}
          playerToken={playerToken}
          onClose={() => setOpen(null)}
        />
      )}
    </ArcaidPage>
  );
}
