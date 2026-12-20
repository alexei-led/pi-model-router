import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import { profileNames } from './config';
import { ROUTER_COMMANDS as VERBS } from './constants';
import {
  isRouterMode,
  isRouterPinValue,
  isThinkingLevel,
  parseCanonicalModelRef,
  ROUTER_PIN_VALUES,
  THINKING_LEVELS,
} from './domain';
import { modeBypassFor, modeBypassLabel, modeForProfile } from './modes';
import { effortAdjustments, preservesRouteCoverage } from './routing';
import type {
  EffortDirection,
  RouterConfig,
  RouterMode,
  RouterPinByProfile,
  RouterRuntimeActions,
  RouterRuntimeObservations,
  RouterThinkingByProfile,
  RouterUIView,
  RoutingDecision,
  RoutingEngine,
} from './types';
import { ROUTER_MODES, ROUTER_TIERS, ROUTING_ENGINES } from './types';
import {
  formatClassifierStats,
  formatDecision,
  formatPinSummary,
  formatThinkingSummary,
} from './ui';
import { diagnosticLines, engineLine, runtimeView } from './ui/diagnostics';
import { clock, count, decisionLabel, tierMeter, usd } from './ui/format';
import { decisionReason, thinkingSet, thinkingUnchanged } from './ui/notices';
import { ROUTER_OUTPUT_ENTRY } from './ui/output';
import { reportLines } from './ui/report';

/** Removed verbs answer with the replacement instead of acting. */
const RETIRED_VERBS: Record<string, string> = {
  disable: '/router off',
  fix: '/router pin <tier>',
  debug: '/router log',
  '?': '/router help',
};

const LOG_ACTIONS = ['on', 'off', 'clear'] as const;
const ENGINE_VALUES = [...ROUTING_ENGINES, 'default'] as const;
const EFFORT_VALUES = ['up', 'down', 'cancel'] as const;
const MODE_VALUES = [...ROUTER_MODES, 'default'] as const;
const THINKING_VALUES = ['auto', ...THINKING_LEVELS] as const;

const USAGE_ROWS = [
  { line: '/router', desc: 'Overview (text outside TUI)' },
  ...VERBS.map((verb) => ({
    line: `/router ${verb.name}${verb.args ? ` ${verb.args}` : ''}`,
    desc: verb.desc,
  })),
];
/** Descriptions align at this column; a longer command keeps two spaces before its text. */
const USAGE_COLUMN = 32;
const USAGE = USAGE_ROWS.map(
  (row) =>
    `${row.line.padEnd(Math.max(USAGE_COLUMN, row.line.length + 2))}${row.desc}`,
).join('\n');

export const registerCommands = (
  pi: ExtensionAPI,
  state: RouterRuntimeObservations & {
    readonly engineOverride: RoutingEngine | undefined;
    readonly queuedEffort: EffortDirection | undefined;
    readonly currentConfig: RouterConfig;
    routerEnabled: boolean;
    selectedProfile: string | undefined;
    readonly pinnedTierByProfile: RouterPinByProfile;
    readonly thinkingByProfile: RouterThinkingByProfile;
    modeOverride: RouterMode | undefined;
    readonly lastDecision: RoutingDecision | undefined;
    lastNonRouterModel: string | undefined;
    readonly accumulatedCost: number;
    debugEnabled: boolean;
    widgetEnabled: boolean;
    readonly debugHistory: RoutingDecision[];
    readonly lastConfigWarnings: string[];
  },
  actions: {
    isCurrentContext: (ctx: ExtensionContext) => boolean;
    runtimeActions: (ctx: ExtensionContext) => RouterRuntimeActions;
    exportReplay: (ctx: ExtensionContext, path: string) => number;
    persistState: () => boolean;
    updateStatus: (ctx: ExtensionContext) => void;
    clearDebugHistory: (ctx: ExtensionContext) => boolean;
    reloadConfig: (
      ctx?: ExtensionContext,
      options?: { manual?: boolean; deferStatus?: boolean },
    ) => boolean;
    ensureValidActiveRouterProfile: (ctx: ExtensionContext) => Promise<void>;
    switchToRouterProfile: (
      profileName: string,
      ctx: ExtensionContext,
      strict?: boolean,
    ) => Promise<boolean>;
    syncPiThinkingLevel: (level: ThinkingLevel) => void;
  },
  openUI?: (ctx: ExtensionContext, tab: RouterUIView) => Promise<void>,
) => {
  const notice = (
    ctx: ExtensionContext,
    text: string,
    level: 'info' | 'error',
  ) => {
    if (ctx.mode === 'print') process.stderr.write(`${text}\n`);
    else if (ctx.mode === 'json')
      process.stderr.write(`${JSON.stringify({ level, text })}\n`);
    else ctx.ui.notify(text, level);
  };
  const usage = (ctx: ExtensionContext, line: string) =>
    notice(ctx, `Usage: ${line}`, 'error');

  const activeProfile = (ctx: ExtensionContext): string | undefined => {
    if (!state.selectedProfile)
      ctx.ui.notify(
        'No router profile is active. Run /router profile <name> first.',
        'error',
      );
    return state.selectedProfile;
  };

  const modeLine = (): string => {
    const profile = state.selectedProfile;
    const { mode, source } = modeForProfile(
      state.currentConfig,
      profile,
      state.modeOverride,
    );
    const bypass = profile
      ? modeBypassFor(
          Object.hasOwn(state.pinnedTierByProfile, profile),
          state.thinkingByProfile[profile],
        )
      : undefined;
    return `Mode: ${mode} (${source})${modeBypassLabel(bypass)}`;
  };

  /**
   * Multi-line output: a transcript entry in the TUI (kept in the session, out of
   * model context), stderr in print mode, a custom message in json mode.
   * Transient diagnostics must not use sendMessage: Pi retains even non-triggering messages.
   */
  const showOutput = (
    ctx: ExtensionContext,
    title: string,
    lines: readonly string[],
    transient = false,
  ) => {
    const text = [title, ...lines].join('\n');
    if (ctx.mode === 'print') process.stderr.write(`${text}\n`);
    else if (ctx.mode === 'json' && transient)
      process.stderr.write(`${JSON.stringify({ title, lines })}\n`);
    else if (ctx.mode === 'json')
      pi.sendMessage(
        {
          customType: 'router-status',
          content: text,
          display: true,
          details: undefined,
        },
        { triggerTurn: false },
      );
    else if (ctx.mode === 'tui' && !transient)
      pi.appendEntry(ROUTER_OUTPUT_ENTRY, { title, lines });
    else ctx.ui.notify(text, 'info');
  };

  const showStatus = (ctx: ExtensionContext) => {
    const profile = state.selectedProfile;
    const config = state.currentConfig;
    const configured = profile ? config.profiles[profile] : undefined;
    const preset =
      configured?.activityPreset === 'off'
        ? 'off'
        : (configured?.activityPresetFamily ?? 'none (unrecognized routes)');
    const last =
      state.lastDecision?.profile === profile ? state.lastDecision : undefined;
    const budget = config.maxSessionBudget
      ? ` · soft budget ${usd(config.maxSessionBudget)}`
      : '';
    showOutput(ctx, `Router ${state.routerEnabled ? 'on' : 'off'}`, [
      `Profile ${profile ?? 'none'} · available: ${profileNames(config).join(', ')}`,
      ...(last && state.routerEnabled
        ? [
            `${tierMeter(last.tier)} ${decisionLabel(last)}${last.activity ? `  ${last.activity}` : ''}  ${decisionReason(last)}`,
          ]
        : []),
      `${modeLine()} · activity routing: ${config.activityRouting ?? 'on'} · preset ${preset} · ${engineLine(runtimeView(state))}`,
      `Pin: ${formatPinSummary(state.pinnedTierByProfile)} · effort: ${formatThinkingSummary(state.thinkingByProfile)}`,
      `Cost ${usd(state.accumulatedCost)} catalog, advice excluded${budget}`,
      'Details: /router routes · /router classifier · /router usage · /router settings',
      ...state.lastConfigWarnings,
    ]);
    actions.updateStatus(ctx);
  };

  const handleProfile = async (name: string, ctx: ExtensionContext) => {
    if (await actions.switchToRouterProfile(name, ctx))
      ctx.ui.notify(`Router profile: ${state.selectedProfile}`, 'info');
  };

  const handleOff = async (ctx: ExtensionContext) => {
    if (!state.lastNonRouterModel) {
      ctx.ui.notify(
        'No previous non-router model recorded. Use /model to pick one.',
        'warning',
      );
      return;
    }
    const { provider, modelId } = parseCanonicalModelRef(
      state.lastNonRouterModel,
    );
    const target = ctx.modelRegistry.find(provider, modelId);
    if (!target) {
      ctx.ui.notify(
        `Previous model is unavailable: ${state.lastNonRouterModel}`,
        'error',
      );
      return;
    }
    if (!(await pi.setModel(target))) {
      ctx.ui.notify(`Failed to switch to ${state.lastNonRouterModel}`, 'error');
      return;
    }
    state.routerEnabled = false;
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(`Router off. Restored ${state.lastNonRouterModel}`, 'info');
  };

  const saveControl = <T>(
    values: Record<string, T | undefined>,
    profile: string,
    value: T | undefined,
    ctx: ExtensionContext,
  ) => {
    const previous = values[profile];
    if (value === undefined) delete values[profile];
    else values[profile] = value;
    if (actions.persistState()) return true;
    if (previous === undefined) delete values[profile];
    else values[profile] = previous;
    notice(ctx, 'Could not save router controls. No change applied.', 'error');
    return false;
  };

  const handlePin = (args: string[], ctx: ExtensionContext) => {
    const profile = activeProfile(ctx);
    if (!profile) return;
    const value = args[0]?.toLowerCase();
    if (args.length === 0) {
      const pin = Object.hasOwn(state.pinnedTierByProfile, profile)
        ? state.pinnedTierByProfile[profile]
        : undefined;
      ctx.ui.notify(`Pin: ${pin ?? 'auto'} (profile ${profile})`, 'info');
      return;
    }
    if (args.length > 1 || !isRouterPinValue(value)) {
      usage(ctx, `/router pin <${ROUTER_PIN_VALUES.join('|')}>`);
      return;
    }
    if (
      !saveControl(
        state.pinnedTierByProfile,
        profile,
        value === 'auto' ? undefined : value,
        ctx,
      )
    )
      return;
    actions.updateStatus(ctx);
    ctx.ui.notify(
      value === 'auto'
        ? 'Router pin cleared · applies from the next request'
        : `Router pinned to ${value}`,
      'info',
    );
  };

  const handleThinking = (args: string[], ctx: ExtensionContext) => {
    const profile = activeProfile(ctx);
    if (!profile) return;
    const value = args[0]?.toLowerCase();
    if (args.length === 0) {
      ctx.ui.notify(
        `Thinking override: ${formatThinkingSummary(state.thinkingByProfile)}`,
        'info',
      );
      return;
    }
    if (
      args.length > 1 ||
      !value ||
      !THINKING_VALUES.some((level) => level === value)
    ) {
      usage(ctx, `/router thinking <${THINKING_VALUES.join('|')}>`);
      return;
    }
    const level = isThinkingLevel(value) ? value : undefined;
    const config = state.currentConfig.profiles[profile];
    if (
      level &&
      config &&
      preservesRouteCoverage(
        config,
        (provider, id) => ctx.modelRegistry.find(provider, id),
        Object.fromEntries(ROUTER_TIERS.map((tier) => [tier, level])),
        state.currentConfig.activityRouting !== 'off',
      ) === false
    ) {
      ctx.ui.notify(thinkingUnchanged(level), 'warning');
      return;
    }
    const overrides = level
      ? Object.fromEntries(ROUTER_TIERS.map((tier) => [tier, level]))
      : undefined;
    if (!saveControl(state.thinkingByProfile, profile, overrides, ctx)) return;
    actions.updateStatus(ctx);
    if (level) actions.syncPiThinkingLevel(level);
    else if (state.lastDecision)
      actions.syncPiThinkingLevel(state.lastDecision.thinking);
    const adjusted =
      level && config
        ? effortAdjustments(
            config,
            (provider, id) => ctx.modelRegistry.find(provider, id),
            level,
            state.currentConfig.activityRouting !== 'off',
          )
        : [];
    ctx.ui.notify(
      level ? thinkingSet(level, adjusted) : 'Router thinking override cleared',
      'info',
    );
  };

  const handleMode = (args: string[], ctx: ExtensionContext) => {
    const value = args[0]?.toLowerCase();
    if (args.length === 0) {
      ctx.ui.notify(modeLine(), 'info');
      return;
    }
    if (args.length > 1 || !MODE_VALUES.some((mode) => mode === value)) {
      usage(ctx, `/router mode [${MODE_VALUES.join('|')}]`);
      return;
    }
    state.modeOverride = isRouterMode(value) ? value : undefined;
    actions.persistState();
    actions.updateStatus(ctx);
    // The next request routes through the normal fence; a pin forces a route now.
    ctx.ui.notify(`${modeLine()} · applies from the next request`, 'info');
  };

  const unavailable = (ctx: ExtensionContext) =>
    notice(
      ctx,
      'Router action unavailable. Check the active session and router profile.',
      'error',
    );

  const handleEngine = (args: string[], ctx: ExtensionContext) => {
    const value = ENGINE_VALUES.find((item) => item === args[0]?.toLowerCase());
    if (args.length) {
      if (!value || args.length !== 1)
        return usage(ctx, `/router engine [${ENGINE_VALUES.join('|')}]`);
      if (
        !actions
          .runtimeActions(ctx)
          .setEngine(value === 'default' ? undefined : value)
      )
        return unavailable(ctx);
    }
    notice(ctx, engineLine(runtimeView(state)), 'info');
  };

  const handleEffort = (args: string[], ctx: ExtensionContext) => {
    if (!args.length)
      return notice(
        ctx,
        `Queued effort: ${state.queuedEffort ?? 'none'}`,
        'info',
      );
    const value = EFFORT_VALUES.find((item) => item === args[0]?.toLowerCase());
    if (!value || args.length !== 1)
      return usage(ctx, `/router effort [${EFFORT_VALUES.join('|')}]`);
    if (!actions.runtimeActions(ctx).setEffort(value)) return unavailable(ctx);
    notice(
      ctx,
      value === 'cancel'
        ? 'Queued effort cleared.'
        : `Effort ${value} queued for the next user turn.`,
      'info',
    );
  };

  const handleReplay = (args: string[], ctx: ExtensionContext) => {
    const [action, path] = args;
    if (
      action !== 'export' ||
      args.length !== 2 ||
      !path ||
      path.includes('\0')
    )
      return usage(ctx, '/router replay export <path>');
    try {
      const exported = actions.runtimeActions(ctx).exportReplay(path);
      notice(
        ctx,
        `Exported ${count(exported, 'router replay capture')}.`,
        'info',
      );
    } catch {
      notice(
        ctx,
        'Router replay export failed. Enable /router log on, collect a successful request and choose a new writable file.',
        'error',
      );
    }
  };

  const showDiagnostic = (
    topic: Parameters<typeof diagnosticLines>[0],
    ctx: ExtensionContext,
  ) => {
    const lines = diagnosticLines(
      topic,
      runtimeView(state),
      state.debugHistory,
    );
    if (ctx.mode === 'tui' && lines.length > 8) {
      const view = {
        candidates: '/router → Candidates',
        decisions: '/router usage → Decisions',
        cache: '/router usage → Cache',
        evidence: '/router routes → Evidence',
        holds: '/router settings',
      }[topic];
      lines.splice(
        7,
        lines.length,
        `… ${lines.length - 7} more lines · see ${view}`,
      );
    }
    showOutput(ctx, `Router ${topic}`, lines, true);
  };

  const handleLog = (args: string[], ctx: ExtensionContext) => {
    const action = args[0]?.toLowerCase();
    if (args.length > 1 || (action && !LOG_ACTIONS.some((a) => a === action))) {
      usage(ctx, `/router log [${LOG_ACTIONS.join('|')}]`);
      return;
    }
    if (action === 'on' || action === 'off') {
      state.debugEnabled = action === 'on';
      actions.persistState();
      ctx.ui.notify(`Router log ${action}`, 'info');
      return;
    }
    if (action === 'clear') {
      if (!actions.clearDebugHistory(ctx)) {
        notice(
          ctx,
          'Could not clear router history. No change applied.',
          'error',
        );
        return;
      }
      ctx.ui.notify('Router log cleared', 'info');
      return;
    }
    const history = state.debugHistory.map(
      (decision) =>
        `[${clock(decision.timestamp)}] ${formatDecision(decision)}`,
    );
    showOutput(
      ctx,
      state.debugEnabled
        ? 'Router log: on'
        : 'Router log: off; /router log on collects new decisions',
      [
        ...formatClassifierStats(state.debugHistory),
        ...(history.length > 0
          ? ['Recent decisions:', ...history]
          : ['No recent routing decisions.']),
      ],
    );
  };

  const handleWidget = (ctx: ExtensionContext) => {
    state.widgetEnabled = !state.widgetEnabled;
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router widget ${state.widgetEnabled ? 'on' : 'off'}`,
      'info',
    );
  };

  const handleReload = async (ctx: ExtensionContext) => {
    if (!actions.reloadConfig(ctx, { manual: true, deferStatus: true })) {
      actions.updateStatus(ctx);
      notice(
        ctx,
        'Router config not reloaded; keeping the current settings.',
        'error',
      );
      return;
    }
    await actions.ensureValidActiveRouterProfile(ctx);
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router config reloaded. Profiles: ${profileNames(state.currentConfig).join(', ')}`,
      'info',
    );
  };

  const items = (
    values: readonly string[],
    token: string,
    describe: (value: string) => string,
    prefix = '',
  ): AutocompleteItem[] | null => {
    const matches = values
      .filter((value) => value.startsWith(token))
      .map((value) => ({
        value: `${prefix}${value}`,
        label: value,
        description: describe(value),
      }));
    return matches.length > 0 ? matches : null;
  };

  pi.registerCommand('router', {
    description: 'Router: overview, usage, settings, profile and pin',
    getArgumentCompletions: (prefix) => {
      const text = prefix.trimStart();
      const parts = text.length > 0 ? text.split(/\s+/) : [];
      const trailing = /\s$/.test(prefix);
      if (parts.length === 0 || (parts.length === 1 && !trailing)) {
        const token = parts[0] ?? '';
        const verbs = items(
          VERBS.map((verb) => verb.name),
          token,
          (name) => VERBS.find((verb) => verb.name === name)?.desc ?? name,
        );
        const all = verbs ?? [];
        return all.length > 0 ? all : null;
      }
      const [verb, ...rest] = parts;
      const token = trailing && rest.length === 0 ? '' : (rest[0] ?? '');
      if (rest.length > 1) return null;
      switch (verb) {
        case 'profile':
          return items(
            profileNames(state.currentConfig),
            token,
            (name) => `Switch to profile ${name}`,
            'profile ',
          );
        case 'pin':
          return items(
            ROUTER_PIN_VALUES,
            token,
            (value) =>
              value === 'auto'
                ? 'Clear the pin for the active profile'
                : `Pin the active profile to ${value}`,
            'pin ',
          );
        case 'thinking':
          return items(
            THINKING_VALUES,
            token,
            (value) =>
              value === 'auto'
                ? 'Clear the thinking override'
                : `Set thinking to ${value} for every tier`,
            'thinking ',
          );
        case 'mode':
          return items(
            MODE_VALUES,
            token,
            (value) =>
              value === 'default'
                ? 'Clear the session mode override'
                : `Use ${value} mode for this session`,
            'mode ',
          );
        case 'engine':
          return items(
            ENGINE_VALUES,
            token,
            (value) =>
              value === 'default'
                ? 'Clear the session engine override'
                : `Use ${value} for this session`,
            'engine ',
          );
        case 'effort':
          return items(
            EFFORT_VALUES,
            token,
            (value) =>
              value === 'cancel'
                ? 'Clear queued effort'
                : `Step effort ${value} on the next user turn`,
            'effort ',
          );
        case 'cache':
          return items(
            ['reset'],
            token,
            () => 'Reset local learning, reviews and replay',
            'cache ',
          );
        case 'replay':
          return items(
            ['export'],
            token,
            () => 'Export to a new file',
            'replay ',
          );
        case 'log':
          return items(
            LOG_ACTIONS,
            token,
            (value) =>
              ({
                on: 'Collect decisions',
                off: 'Stop collecting decisions',
                clear: 'Forget collected decisions',
              })[value] ?? value,
            'log ',
          );
        default:
          return null;
      }
    },
    handler: async (args, ctx) => {
      if (!actions.isCurrentContext(ctx)) return unavailable(ctx);
      const parts = args?.trim().split(/\s+/).filter(Boolean) ?? [];
      const [verb, ...rest] = parts;
      if (!verb) {
        if (openUI) await openUI(ctx, 'now');
        else showStatus(ctx);
        return;
      }
      const noArgs = (line: string) => {
        if (rest.length > 0) {
          usage(ctx, line);
          return false;
        }
        return true;
      };
      switch (verb) {
        case 'report':
          if (noArgs('/router report')) {
            const lines = reportLines(state.debugHistory, state.debugEnabled);
            if (ctx.mode === 'json')
              process.stderr.write(
                `${JSON.stringify({ title: 'Router report', lines })}\n`,
              );
            else showOutput(ctx, 'Router report', lines);
          }
          return;
        case 'status':
          if (noArgs('/router status')) showStatus(ctx);
          return;
        case 'routes':
        case 'classifier':
        case 'usage':
        case 'settings':
          if (noArgs(`/router ${verb}`)) {
            if (openUI) await openUI(ctx, verb);
            else showStatus(ctx);
          }
          return;
        case 'profile':
          if (rest.length !== 1) usage(ctx, '/router profile <name>');
          else await handleProfile(rest[0] ?? '', ctx);
          return;
        case 'pin':
          handlePin(rest, ctx);
          return;
        case 'thinking':
          handleThinking(rest, ctx);
          return;
        case 'mode':
          handleMode(rest, ctx);
          return;
        case 'engine':
          return handleEngine(rest, ctx);
        case 'effort':
          return handleEffort(rest, ctx);
        case 'replay':
          return handleReplay(rest, ctx);
        case 'cache':
          if (!rest.length) return showDiagnostic(verb, ctx);
          if (rest.length !== 1 || rest[0] !== 'reset')
            return usage(ctx, '/router cache [reset]');
          if (!actions.runtimeActions(ctx).resetCache())
            return unavailable(ctx);
          notice(
            ctx,
            'Reset local learning, reviews and replay. Provider caches, retained history and holds are unchanged.',
            'info',
          );
          return;
        case 'decisions':
        case 'candidates':
        case 'holds':
        case 'evidence':
          if (noArgs(`/router ${verb}`)) showDiagnostic(verb, ctx);
          return;
        case 'log':
          handleLog(rest, ctx);
          return;
        case 'widget':
          if (noArgs('/router widget')) handleWidget(ctx);
          return;
        case 'off':
          if (noArgs('/router off')) await handleOff(ctx);
          return;
        case 'reload':
          if (noArgs('/router reload')) await handleReload(ctx);
          return;
        case 'help':
          if (noArgs('/router help')) ctx.ui.notify(USAGE, 'info');
          return;
        default:
          break;
      }
      if (Object.hasOwn(state.currentConfig.profiles, verb)) {
        ctx.ui.notify(
          `Use /router profile ${verb} to select this profile.`,
          'error',
        );
        return;
      }
      const replacement = Object.hasOwn(RETIRED_VERBS, verb)
        ? RETIRED_VERBS[verb]
        : undefined;
      ctx.ui.notify(
        replacement
          ? `/router ${verb} was removed; use ${replacement}`
          : `Unknown router command: ${verb}. Try /router help`,
        'error',
      );
    },
  });
};
