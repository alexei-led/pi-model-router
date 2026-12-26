import type { Api, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { isObjectRecord } from './domain';
import { canonicalModelIdentity } from './model-metadata';
import type { RouterConfig, RouterHold } from './types';

const MINUTE = 60_000;
const MAX_HOLDS = 128;

type Failure =
  | { kind: 'request' | 'unknown' }
  | {
      kind: 'capacity' | 'quota' | 'billing';
      retryAt?: number | undefined;
      shared?: boolean;
      modelRetryAt?: number | undefined;
    };

interface Evidence {
  status: number;
  retryAt: number | undefined;
  planRejected: boolean;
  sharedWindow: boolean;
  modelReset: number | undefined;
  planReset: number | undefined;
}

const future = (time: number, now: number): number | undefined =>
  Number.isSafeInteger(time) &&
  time > now &&
  time <= now + 366 * 24 * 60 * MINUTE
    ? time
    : undefined;

const retryAfter = (value: string | null, now: number) => {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return future(now + Number(value) * 1000, now);
  const time = Date.parse(value);
  return new Date(time).toUTCString() === value ? future(time, now) : undefined;
};

const anthropicReset = (value: string | null, now: number) =>
  value && /^\d{10}$/.test(value)
    ? future(Number(value) * 1000, now)
    : undefined;

const capture = (
  api: Api,
  status: number,
  get: (name: string) => string | null,
  now: number,
): Evidence => {
  const retryAt = retryAfter(get('retry-after'), now);
  const prefix = 'anthropic-ratelimit-unified-';
  const planRejected =
    api === 'anthropic-messages' &&
    status === 429 &&
    get(`${prefix}status`) === 'rejected' &&
    get(`${prefix}overage-status`) !== 'allowed';
  if (!planRejected)
    return {
      status,
      retryAt,
      planRejected,
      sharedWindow: false,
      modelReset: undefined,
      planReset: undefined,
    };

  const claim = get(`${prefix}representative-claim`);
  const sharedClaim = claim === 'five_hour' || claim === 'seven_day';
  const windows = ['5h', '7d'].filter(
    (window) => get(`${prefix}${window}-status`) === 'rejected',
  );
  const resets = windows.flatMap(
    (window) => anthropicReset(get(`${prefix}${window}-reset`), now) ?? [],
  );
  const sharedWindow = sharedClaim || windows.length > 0;
  const reset = anthropicReset(get(`${prefix}reset`), now);
  if ((sharedClaim || !sharedWindow) && reset !== undefined) resets.push(reset);
  return {
    status,
    retryAt,
    planRejected,
    sharedWindow,
    modelReset:
      sharedWindow && claim?.startsWith('seven_day_')
        ? (reset ?? retryAt)
        : undefined,
    planReset: Math.max(0, ...resets) || undefined,
  };
};

const fetchCapable = (api: Api) =>
  api === 'anthropic-messages' ||
  api === 'openai-responses' ||
  api === 'openai-completions' ||
  api === 'openai-codex-responses';

// The Codex adapter synthesizes the same plan/reset sentence for other 429s.
// Inspect a bounded copy of the error body; keep only the quota signal.
const confirmedCodexQuota = async (response: Response): Promise<boolean> => {
  try {
    const reader = response.clone().body?.getReader();
    if (!reader) return false;
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 4096) return false;
        text += decoder.decode(value, { stream: true });
      }
      const body: unknown = JSON.parse(text + decoder.decode());
      if (!isObjectRecord(body) || !isObjectRecord(body.error)) return false;
      return (body.error.code || body.error.type) === 'usage_limit_reached';
    } finally {
      // Cancelling a tee branch can wait for the adapter to read its branch.
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return false;
  }
};

const anthropicExtraUsage = (message: string) => {
  // The Anthropic SDK prefixes the JSON body with the HTTP status.
  try {
    const body: unknown = JSON.parse(message.replace(/^400\s+/, ''));
    if (!isObjectRecord(body) || !isObjectRecord(body.error)) return false;
    const { error } = body;
    return (
      error.type === 'invalid_request_error' &&
      typeof error.message === 'string' &&
      /^You're out of extra usage(?:[.!]|$)/i.test(error.message)
    );
  } catch {
    return false;
  }
};

const subscriptionLimit = (
  api: Api,
  status: number,
  message: string,
  now: () => number,
  retryAt: number | undefined,
  codexQuota: boolean,
): Failure | undefined => {
  if (
    api === 'anthropic-messages' &&
    status === 400 &&
    anthropicExtraUsage(message)
  )
    return { kind: 'quota', shared: true, retryAt };
  if (
    api !== 'openai-codex-responses' ||
    (status !== 429 && !Number.isNaN(status))
  )
    return undefined;
  if (/^Codex error: The usage limit has been reached(?:\.|$)/i.test(message))
    return { kind: 'quota', shared: true, retryAt };
  if (!codexQuota) return undefined;
  const minutes =
    /^You have hit your ChatGPT usage limit(?: \([^\r\n]+ plan\))?\. Try again in ~(\d+) min\.$/i.exec(
      message,
    )?.[1];
  const time = now();
  return {
    kind: 'quota',
    shared: true,
    retryAt: future(time + Number(minutes) * MINUTE, time) ?? retryAt,
  };
};

const classify = (
  evidence: Evidence | undefined,
  error: unknown,
  api: Api,
  now: () => number,
  codexQuota: boolean,
): Failure => {
  const message = (
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : ''
  ).slice(0, 2048);
  const textStatus = /^(?:[\w -]+ API error\s+\()?([45]\d\d)(?:[): ]|$)/i.exec(
    message,
  )?.[1];
  const status =
    evidence && evidence.status >= 400 ? evidence.status : Number(textStatus);
  const retryAt =
    evidence && evidence.status >= 400 ? evidence.retryAt : undefined;
  const subscription = subscriptionLimit(
    api,
    status,
    message,
    now,
    retryAt,
    codexQuota,
  );
  if (subscription) return subscription;
  if (
    status === 401 ||
    status === 403 ||
    status === 400 ||
    status === 422 ||
    /"type"\s*:\s*"(?:authentication_error|permission_error|invalid_request_error)"/.test(
      message,
    )
  )
    return { kind: 'request' };
  if (
    (status === 429 || status === 402) &&
    /"(?:code|type)"\s*:\s*"(?:billing_hard_limit_reached|credit_balance_too_low)"/.test(
      message,
    )
  )
    return { kind: 'billing', shared: true, retryAt };
  if (evidence?.planRejected) {
    const { planReset, modelReset, sharedWindow } = evidence;
    return {
      kind: 'quota',
      shared: sharedWindow,
      retryAt:
        Math.max(planReset ?? 0, modelReset ? 0 : (retryAt ?? 0)) || undefined,
      // Keep the longer model-specific deadline without extending the group hold.
      ...(modelReset
        ? { modelRetryAt: Math.max(modelReset, retryAt ?? 0) }
        : {}),
    };
  }
  if (
    status === 429 &&
    /"(?:code|type)"\s*:\s*"(?:subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded)"/.test(
      message,
    )
  )
    return { kind: 'quota', retryAt, shared: true };
  if (
    status === 429 ||
    (status >= 500 && status <= 599) ||
    /"type"\s*:\s*"(?:rate_limit_error|overloaded_error|api_error)"/.test(
      message,
    )
  )
    return { kind: 'capacity', retryAt };
  return { kind: 'unknown' };
};

export const observeDelegateFailure = (
  api: Api,
  options: SimpleStreamOptions,
  now = Date.now,
) => {
  let evidence: Evidence | undefined;
  let codexQuota = false;
  return {
    options: {
      ...options,
      onResponse: (response, model) => {
        evidence = capture(
          api,
          response.status,
          (name) =>
            Object.entries(response.headers).find(
              ([header]) => header.toLowerCase() === name,
            )?.[1] ?? null,
          now(),
        );
        return options.onResponse?.(response, model);
      },
      // Some SDK adapters throw on HTTP errors before invoking onResponse.
      ...(fetchCapable(api)
        ? {
            fetch: async (resource, init) => {
              evidence = undefined;
              codexQuota = false;
              const response = await (options.fetch ?? globalThis.fetch)(
                resource,
                init,
              );
              evidence = capture(
                api,
                response.status,
                (name) => response.headers.get(name),
                now(),
              );
              if (api === 'openai-codex-responses' && response.status === 429)
                codexQuota = await confirmedCodexQuota(response);
              return response;
            },
          }
        : {}),
    } satisfies SimpleStreamOptions,
    classify: (error: unknown) =>
      classify(evidence, error, api, now, codexQuota),
  };
};

const quotaGroupsFor = (config: RouterConfig, model: string) => {
  const groups = new Set(
    Object.values(config.models ?? {}).flatMap((entry) =>
      entry.model === model && entry.quotaGroup ? [entry.quotaGroup] : [],
    ),
  );
  return [...groups].sort((a, b) => a.localeCompare(b));
};

export const describeHold = (hold: RouterHold): string => {
  if (hold.kind === 'billing')
    return hold.resetKnown
      ? `billing blocked until ${new Date(hold.until).toISOString()}`
      : 'billing blocked; reload after resolving it';
  const time = new Date(hold.until).toISOString();
  if (hold.kind === 'capacity') return `cooling down until ${time}`;
  return hold.resetKnown
    ? `plan limit until ${time}`
    : `reset unknown; recheck after ${time}`;
};

const modelKey = (ref: string) => `model:${ref}`;
const groupKey = (group: string) => `quota:${group}`;
const later = (
  first: RouterHold | undefined,
  second: RouterHold | undefined,
) => (first && (!second || first.until >= second.until) ? first : second);

export const createProviderHolds = (now = Date.now) => {
  const holds = new Map<string, RouterHold>();
  const active = (key: string) => {
    const hold = holds.get(key);
    return hold && hold.until > now() ? hold : undefined;
  };
  const write = (key: string, hold: RouterHold, time: number) => {
    const running = holds.get(key);
    if (running && running.until > time && running.until >= hold.until)
      return running;
    holds.delete(key);
    holds.set(key, hold);
    const oldest = holds.keys().next().value;
    if (holds.size > MAX_HOLDS && oldest !== undefined) holds.delete(oldest);
    return hold;
  };
  return {
    now,
    clear: () => holds.clear(),
    activeHolds: () => {
      const time = now();
      return [...holds.values()]
        .filter((hold) => hold.until > time)
        .map((hold) => ({ ...hold }));
    },
    lookup: (config: RouterConfig, ref: string) => {
      const model = canonicalModelIdentity(config, ref);
      let hold = active(modelKey(model));
      for (const group of quotaGroupsFor(config, model))
        hold = later(hold, active(groupKey(group)));
      return hold;
    },
    success: (ref: string, startedAt: number, config?: RouterConfig) => {
      const model = config ? canonicalModelIdentity(config, ref) : ref;
      const groups = config ? quotaGroupsFor(config, model) : [];
      for (const key of [modelKey(model), ...groups.map(groupKey)]) {
        const hold = holds.get(key);
        if (hold && hold.until <= startedAt) holds.delete(key);
      }
    },
    record: (config: RouterConfig, ref: string, failure: Failure) => {
      const { kind } = failure;
      if (kind === 'request' || kind === 'unknown') return undefined;
      const model = canonicalModelIdentity(config, ref);
      const groups =
        kind !== 'capacity' && 'shared' in failure && failure.shared
          ? quotaGroupsFor(config, model)
          : [];
      const time = now();
      const retryAt =
        'retryAt' in failure && failure.retryAt !== undefined
          ? future(failure.retryAt, time)
          : undefined;
      // Keep private group names in the map keys, never in diagnostics or errors.
      const scope = groups.length
        ? ({ scopeType: 'shared', scope: 'Shared quota' } as const)
        : ({ scopeType: 'model', scope: model } as const);
      let hold: RouterHold | undefined;
      for (const key of groups.length
        ? groups.map(groupKey)
        : [modelKey(model)]) {
        const running = holds.get(key);
        const streak =
          kind !== 'billing' && running?.kind === kind
            ? Math.min(running.streak + Number(running.until <= time), 5)
            : 1;
        const delay =
          kind === 'capacity'
            ? Math.min(15_000 * 2 ** (streak - 1), 3 * MINUTE)
            : Math.min(15 * MINUTE * 2 ** (streak - 1), 120 * MINUTE);
        const until = retryAt ?? (kind === 'billing' ? Infinity : time + delay);
        hold = later(
          hold,
          write(
            key,
            {
              ...scope,
              kind,
              until,
              resetKnown: retryAt !== undefined,
              streak,
            },
            time,
          ),
        );
      }
      const modelRetryAt =
        'modelRetryAt' in failure && failure.modelRetryAt !== undefined
          ? future(failure.modelRetryAt, time)
          : undefined;
      if (modelRetryAt !== undefined)
        write(
          modelKey(model),
          {
            scopeType: 'model',
            scope: model,
            kind,
            until: modelRetryAt,
            resetKnown: true,
            streak: hold?.streak ?? 1,
          },
          time,
        );
      return hold;
    },
  };
};

export type ProviderHolds = ReturnType<typeof createProviderHolds>;
