import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import Switch from './parts/Switch';
import { api } from '../lib/api';

/**
 * Room Settings -> Discord -> **Slash commands** (v2.217.0, E7).
 *
 * Edits the one `DISCORD_COMMAND_POLICY` key that the bot's
 * `commandPolicyBlockReason` gate reads: which Arcaid slash commands the bot
 * answers in this room's Discord server, and which channels / roles each one
 * is limited to. Rules (mirrors `src/utils/discordCommandPolicy.ts`):
 *   - a command not in `commands` is enabled and uses the defaults;
 *   - a command's channel (or role) list, when non-empty, replaces the default
 *     list; an empty list everywhere means "any";
 *   - holding ANY listed role passes the role test;
 *   - two role tiers (v2.224.0, E15): `roleIds` may use the command with a
 *     private reply, `publicRoleIds` may use it with the reply visible to
 *     everyone. Allowed = either tier (or both empty); visible = the
 *     command's "Visible to everyone" switch OR a `publicRoleIds` role.
 *
 * Like ChatResponsesSettings, EVERY CONTROL HERE COMMITS ON INTERACTION via
 * `onSaveNow` (optimistic, rolled back by the page on failure) - never the
 * Save bar. A command that reads "off" here while the bot still answers it
 * would be worse than no switch at all.
 *
 * The command list comes from the LIVE bot (`/admin/discord/commands`) so no
 * name is hardcoded here. Ids are never shown to the admin: a stored id the
 * server no longer lists renders as "Unknown channel" / "Unknown role".
 */

export const DISCORD_COMMAND_POLICY_KEY = 'DISCORD_COMMAND_POLICY';

const SNOWFLAKE_RE = /^\d{5,25}$/;

interface Rule {
  enabled: boolean;
  channelIds: string[];
  roleIds: string[];
  /** v2.218.0 (E9): absent = true; replies are private to whoever ran the command. */
  ephemeral: boolean;
  /** v2.224.0 (E15): roles whose reply is visible to everyone; empty = use the defaults. */
  publicRoleIds: string[];
}

const DEFAULT_RULE: Rule = { enabled: true, channelIds: [], roleIds: [], ephemeral: true, publicRoleIds: [] };

interface Policy {
  version: 1;
  defaults: { channelIds: string[]; roleIds: string[]; publicRoleIds: string[] };
  commands: Record<string, Rule>;
}

/** `adminOnly` (v2.224.0, E14): the command carries Discord default member permissions. */
interface BotCommand { name: string; description: string; adminOnly?: boolean }
interface GuildChannel { id: string; name: string; parent: string | null }
interface GuildRole { id: string; name: string; position: number; managed: boolean }

function ids(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return Array.from(new Set(v.map(x => String(x)).filter(x => SNOWFLAKE_RE.test(x))));
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tolerant read; anything unparseable is the allow-everything policy. */
function parsePolicy(raw: string | undefined): Policy {
  const policy: Policy = { version: 1, defaults: { channelIds: [], roleIds: [], publicRoleIds: [] }, commands: {} };
  if (!raw) return policy;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return policy; }
  if (!isObj(parsed)) return policy;
  if (isObj(parsed.defaults)) {
    policy.defaults = {
      channelIds: ids(parsed.defaults.channelIds),
      roleIds: ids(parsed.defaults.roleIds),
      publicRoleIds: ids(parsed.defaults.publicRoleIds),
    };
  }
  if (isObj(parsed.commands)) {
    for (const [name, rule] of Object.entries(parsed.commands)) {
      if (!isObj(rule)) continue;
      policy.commands[name] = {
        enabled: rule.enabled !== false,
        channelIds: ids(rule.channelIds),
        roleIds: ids(rule.roleIds),
        ephemeral: rule.ephemeral !== false,
        publicRoleIds: ids(rule.publicRoleIds),
      };
    }
  }
  return policy;
}

/** '' (row removed) when nothing is restricted or made visible; drops no-op command rows. */
function serializePolicy(policy: Policy): string {
  const commands: Record<string, Rule> = {};
  for (const [name, rule] of Object.entries(policy.commands)) {
    if (!rule.enabled || !rule.ephemeral || rule.channelIds.length > 0 || rule.roleIds.length > 0
      || rule.publicRoleIds.length > 0) commands[name] = rule;
  }
  const empty = policy.defaults.channelIds.length === 0 && policy.defaults.roleIds.length === 0
    && policy.defaults.publicRoleIds.length === 0 && Object.keys(commands).length === 0;
  if (empty) return '';
  return JSON.stringify({ version: 1, defaults: policy.defaults, commands });
}

interface Props {
  roomId: string;
  settings: Record<string, string>;
  /** The page's instant-save (optimistic, reverts on failure). */
  onSaveNow: (patch: Record<string, string>) => void | Promise<void>;
}

interface Option { id: string; label: string; hint?: string | null }

function MultiPick({
  label, emptyText, options, selected, unknownLabel, unavailable, onChange, testId,
}: {
  label: string;
  emptyText: string;
  options: Option[];
  selected: string[];
  unknownLabel: string;
  unavailable: string | null;
  onChange: (next: string[]) => void;
  testId: string;
}) {
  const nameOf = (id: string) => options.find(o => o.id === id)?.label ?? unknownLabel;
  const summary = selected.length === 0 ? emptyText : selected.map(nameOf).join(', ');
  const unknown = selected.filter(id => !options.some(o => o.id === id));
  const toggle = (id: string) =>
    onChange(selected.includes(id) ? selected.filter(v => v !== id) : [...selected, id]);
  return (
    <details className="group/pick min-w-0 flex-1" data-testid={testId}>
      <summary className="cursor-pointer text-xs text-muted hover:text-primary min-h-[44px] flex items-center gap-1">
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 group-open/pick:rotate-90" />
        <span className="text-faint shrink-0">{label}:</span>
        <span className={selected.length === 0 ? 'text-faint' : 'text-neon-cyan'}>{summary}</span>
      </summary>
      <div className="mt-1 max-h-48 overflow-y-auto rounded border border-border bg-raised p-2 space-y-1">
        {options.length === 0 && unknown.length === 0 && (
          <p className="text-xs text-muted">{unavailable ?? 'Nothing to choose from.'}</p>
        )}
        {options.map(o => (
          <label key={o.id} className="flex items-center gap-2 text-sm text-primary cursor-pointer">
            <input type="checkbox" checked={selected.includes(o.id)} onChange={() => toggle(o.id)} />
            <span>{o.label}</span>
            {o.hint && <span className="text-xs text-faint">{o.hint}</span>}
          </label>
        ))}
        {unknown.map(id => (
          <label key={id} className="flex items-center gap-2 text-sm text-muted cursor-pointer">
            <input type="checkbox" checked onChange={() => toggle(id)} />
            <span>{unknownLabel} (no longer in the server)</span>
          </label>
        ))}
        {selected.length > 0 && (
          <button
            type="button"
            onClick={() => onChange([])}
            className="text-xs text-faint hover:text-neon-magenta cursor-pointer bg-transparent border-none px-0 min-h-[32px]"
          >
            Clear
          </button>
        )}
      </div>
    </details>
  );
}

export default function DiscordCommandPolicy({ roomId, settings, onSaveNow }: Props) {
  const policy = parsePolicy(settings[DISCORD_COMMAND_POLICY_KEY]);

  const [commands, setCommands] = useState<BotCommand[] | null>(null);
  const [commandsMessage, setCommandsMessage] = useState<string | null>(null);
  const [channels, setChannels] = useState<GuildChannel[]>([]);
  const [channelsMessage, setChannelsMessage] = useState<string | null>(null);
  const [roles, setRoles] = useState<GuildRole[]>([]);
  const [rolesMessage, setRolesMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.get<{ commands?: BotCommand[]; message?: string }>(`/rooms/${roomId}/admin/discord/commands`)
      .then(data => {
        if (cancelled) return;
        setCommands(Array.isArray(data?.commands) ? data.commands : []);
        setCommandsMessage(data?.message ?? null);
      })
      .catch(err => {
        if (cancelled) return;
        setCommands([]);
        setCommandsMessage((err as Error)?.message || 'Could not load the command list.');
      });
    api.get<{ channels?: GuildChannel[] }>(`/rooms/${roomId}/admin/discord/channels`)
      .then(data => { if (!cancelled) setChannels(Array.isArray(data?.channels) ? data.channels : []); })
      .catch(err => { if (!cancelled) setChannelsMessage((err as Error)?.message || 'Could not load channels.'); });
    api.get<{ roles?: GuildRole[]; message?: string }>(`/rooms/${roomId}/admin/discord/roles`)
      .then(data => {
        if (cancelled) return;
        setRoles(Array.isArray(data?.roles) ? data.roles : []);
        setRolesMessage(data?.message ?? null);
      })
      .catch(err => { if (!cancelled) setRolesMessage((err as Error)?.message || 'Could not load the server roles.'); });
    return () => { cancelled = true; };
  }, [roomId]);

  const save = (next: Policy) => {
    const value = serializePolicy(next);
    if (value === (settings[DISCORD_COMMAND_POLICY_KEY] ?? '')) return;
    onSaveNow({ [DISCORD_COMMAND_POLICY_KEY]: value });
  };

  const ruleFor = (name: string): Rule => policy.commands[name] ?? DEFAULT_RULE;

  const updateRule = (name: string, patch: Partial<Rule>) =>
    save({ ...policy, commands: { ...policy.commands, [name]: { ...ruleFor(name), ...patch } } });

  const channelOptions: Option[] = channels.map(c => ({ id: c.id, label: `#${c.name}`, hint: c.parent }));
  const roleOptions: Option[] = roles.map(r => ({ id: r.id, label: r.name, hint: r.managed ? '(bot role)' : null }));

  // E14 (v2.224.0): default roles gate PLAYER commands too. Warn when the
  // defaults carry a role and an enabled player command (`adminOnly === false`
  // from the live bot) has no roles of its own, so it inherits that gate.
  const defaultGateRoleIds = Array.from(new Set([...policy.defaults.roleIds, ...policy.defaults.publicRoleIds]));
  const gatedPlayerCommands = defaultGateRoleIds.length === 0 || !commands ? [] : commands
    .filter(c => c.adminOnly === false)
    .filter(c => {
      const rule = ruleFor(c.name);
      return rule.enabled && rule.roleIds.length === 0 && rule.publicRoleIds.length === 0;
    })
    .map(c => `/${c.name}`);
  const defaultGateRoleNames = defaultGateRoleIds
    .map(id => roleOptions.find(o => o.id === id)?.label ?? 'Unknown role')
    .join(' or ');

  return (
    <div className="space-y-4" data-testid="discord-command-policy">
      <p className="text-[13px] leading-snug text-muted">
        Choose which Arcaid commands the bot answers in your server, and limit them to roles or channels. Leave a list empty to allow any.
        Replies are private to the person who ran the command unless you turn on &ldquo;Visible to everyone&rdquo; for it,
        or the person holds one of its &ldquo;Roles whose reply is visible to everyone&rdquo; (those roles may also use it).
      </p>

      <div className="rounded bg-raised/50 px-3 py-2">
        <p className="text-sm font-semibold text-primary">Defaults for every command</p>
        <p className="text-xs text-muted" data-testid="command-policy-defaults-caption">
          Applies to every command, player ones included. To lock admin commands only, set roles on those commands and leave this empty.
        </p>
        <div className="flex flex-col sm:flex-row sm:gap-3">
          <MultiPick
            label="Channels"
            emptyText="Any channel"
            options={channelOptions}
            selected={policy.defaults.channelIds}
            unknownLabel="Unknown channel"
            unavailable={channelsMessage}
            onChange={next => save({ ...policy, defaults: { ...policy.defaults, channelIds: next } })}
            testId="command-policy-default-channels"
          />
          <MultiPick
            label="Roles"
            emptyText="Any role"
            options={roleOptions}
            selected={policy.defaults.roleIds}
            unknownLabel="Unknown role"
            unavailable={rolesMessage}
            onChange={next => save({ ...policy, defaults: { ...policy.defaults, roleIds: next } })}
            testId="command-policy-default-roles"
          />
        </div>
        <MultiPick
          label="Roles whose reply is visible to everyone"
          emptyText="None"
          options={roleOptions}
          selected={policy.defaults.publicRoleIds}
          unknownLabel="Unknown role"
          unavailable={rolesMessage}
          onChange={next => save({ ...policy, defaults: { ...policy.defaults, publicRoleIds: next } })}
          testId="command-policy-default-public-roles"
        />
        {gatedPlayerCommands.length > 0 && (
          <p role="alert" className="mt-1 text-[13px] ink-danger" data-testid="command-policy-defaults-warning">
            Default roles are gating player commands: {gatedPlayerCommands.join(', ')}. Players without {defaultGateRoleNames} cannot use them.
          </p>
        )}
      </div>

      {commands === null ? (
        <p className="text-xs text-faint">Loading commands...</p>
      ) : commands.length === 0 ? (
        <p className="text-xs text-muted">{commandsMessage ?? 'The bot reported no commands.'}</p>
      ) : (
        <div className="divide-y divide-border/40">
          {commands.map(cmd => {
            const rule = ruleFor(cmd.name);
            const ownRules = !rule.ephemeral || rule.channelIds.length > 0 || rule.roleIds.length > 0 || rule.publicRoleIds.length > 0;
            return (
              <div key={cmd.name} className="py-2" data-testid={`command-policy-row-${cmd.name}`}>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-mono text-primary">/{cmd.name}</p>
                    {cmd.description && <p className="text-xs text-muted">{cmd.description}</p>}
                  </div>
                  <Switch
                    checked={rule.enabled}
                    onChange={on => updateRule(cmd.name, { enabled: on })}
                    label={`Answer /${cmd.name}`}
                  />
                </div>
                {/* Closed by default (G22): with every command's lists open to
                    view, this was the longest part of the page on a phone. */}
                <details className="group/cmd" data-testid={`command-policy-options-${cmd.name}`}>
                <summary className="w-fit cursor-pointer min-h-[44px] flex items-center gap-1 text-xs text-muted hover:text-primary">
                  <ChevronRight size={14} aria-hidden="true" className="shrink-0 group-open/cmd:rotate-90" />
                  Who, where and replies:
                  <span className={ownRules ? 'text-neon-cyan' : 'text-faint'}>{ownRules ? 'changed for this command' : 'using defaults'}</span>
                </summary>
                <div className={`flex flex-col sm:flex-row sm:gap-3 ${rule.enabled ? '' : 'opacity-50 pointer-events-none'}`} aria-disabled={!rule.enabled}>
                  <label className="flex items-center gap-2 text-xs text-muted cursor-pointer min-h-[44px] shrink-0">
                    <input
                      type="checkbox"
                      checked={!rule.ephemeral}
                      onChange={() => updateRule(cmd.name, { ephemeral: !rule.ephemeral })}
                      aria-label={`Show /${cmd.name} replies to everyone`}
                      data-testid={`command-policy-visible-${cmd.name}`}
                    />
                    <span>Visible to everyone</span>
                  </label>
                  <MultiPick
                    label="Channels"
                    emptyText="Using defaults"
                    options={channelOptions}
                    selected={rule.channelIds}
                    unknownLabel="Unknown channel"
                    unavailable={channelsMessage}
                    onChange={next => updateRule(cmd.name, { channelIds: next })}
                    testId={`command-policy-channels-${cmd.name}`}
                  />
                  <MultiPick
                    label="Roles"
                    emptyText="Using defaults"
                    options={roleOptions}
                    selected={rule.roleIds}
                    unknownLabel="Unknown role"
                    unavailable={rolesMessage}
                    onChange={next => updateRule(cmd.name, { roleIds: next })}
                    testId={`command-policy-roles-${cmd.name}`}
                  />
                </div>
                <div
                  className={`${rule.enabled ? '' : 'opacity-50 pointer-events-none'} ${rule.ephemeral ? '' : 'opacity-50'}`}
                  aria-disabled={!rule.enabled}
                >
                  <MultiPick
                    label="Roles whose reply is visible to everyone"
                    emptyText="Using defaults"
                    options={roleOptions}
                    selected={rule.publicRoleIds}
                    unknownLabel="Unknown role"
                    unavailable={rolesMessage}
                    onChange={next => updateRule(cmd.name, { publicRoleIds: next })}
                    testId={`command-policy-public-roles-${cmd.name}`}
                  />
                  {!rule.ephemeral && (
                    <p className="text-xs text-faint" data-testid={`command-policy-public-caption-${cmd.name}`}>
                      Every allowed role already posts publicly.
                    </p>
                  )}
                </div>
                </details>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
