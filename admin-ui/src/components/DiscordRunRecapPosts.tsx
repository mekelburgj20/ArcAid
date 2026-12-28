import Switch from './parts/Switch';
import { SettingSwitchRow } from './SettingRow';

/**
 * Room Settings -> Discord -> **Post run recaps to Discord** (B31.5).
 *
 * Edits the one key the server's `RunRecapPostService` reads (through
 * `src/utils/discordRunRecaps.ts`): `DISCORD_RUN_RECAPS_ENABLED` (absent = off).
 * Instant-save via `onSaveNow`, like DiscordScorePosts; `''` removes the row.
 */

export const DISCORD_RUN_RECAPS_ENABLED_KEY = 'DISCORD_RUN_RECAPS_ENABLED';

interface Props {
  settings: Record<string, string>;
  /** The page's instant-save (optimistic, reverts on failure). */
  onSaveNow: (patch: Record<string, string>) => void | Promise<void>;
}

export default function DiscordRunRecapPosts({ settings, onSaveNow }: Props) {
  const enabled = settings[DISCORD_RUN_RECAPS_ENABLED_KEY] === 'true';

  const toggle = () => {
    onSaveNow({ [DISCORD_RUN_RECAPS_ENABLED_KEY]: enabled ? '' : 'true' });
  };

  return (
    <SettingSwitchRow
      testId="discord-run-recaps"
      label="Post run recaps to Discord"
      help={<>
        When a run ends, the bot posts its Arcaid Recap.{' '}
        <span data-testid="run-recaps-where">
          Where they go: the Run recaps row under Announcement channels (same as Tournament posts
          unless set); a tournament can override it in its own Announcements setting.
        </span>
      </>}
    >
      <Switch checked={enabled} onChange={toggle} label="Post run recaps to Discord" data-testid="run-recaps-toggle" />
    </SettingSwitchRow>
  );
}
