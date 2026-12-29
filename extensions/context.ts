import {
  type AssistantMessage,
  type Context,
  isContextOverflow,
  isRetryableAssistantError,
  type Message,
  type UserMessage,
} from '@earendil-works/pi-ai';
import {
  convertToLlm,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { DEFAULT_CLASSIFIER_CONTEXT } from './constants';
import { isObjectRecord } from './domain';
import {
  maskClassifierParts,
  maskClassifierText,
} from './privacy/classifier-text';
import type {
  ClassifierContextConfig,
  ClassifierContextMetrics,
  ClassifierContextState,
  ClassifierTextExcerpt,
} from './types';

export const responseModelDiffers = (message: AssistantMessage) =>
  message.responseModel !== undefined &&
  message.responseModel !== message.model;

export const extractTextFromContent = (
  content: string | Message['content'],
): string => {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'thinking') return part.thinking;
      if (part.type === 'toolCall') {
        return `${part.name} ${JSON.stringify(part.arguments)}`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
};

const textOnly = (message: Message, boundary: { open: boolean }): string =>
  typeof message.content === 'string'
    ? maskClassifierText(message.content, boundary)
    : maskClassifierParts(
        message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text),
        boundary,
      );

export const userMessageKey = (
  timestamp: number,
  content: UserMessage['content'],
): string =>
  JSON.stringify([
    timestamp,
    typeof content === 'string' ? [{ type: 'text', text: content }] : content,
  ]);

export interface OmittedAttempt {
  id: string;
  message: AssistantMessage;
  count: number;
  compaction?: { editId: string; id: string };
}

/** Match the native suffix in order, never search history for a displaced prompt.
 * Pi persists custom entries with a new timestamp, but preserves the user's. */
export const promptControlUser = (
  context: Context,
  branch: readonly SessionEntry[],
  notificationIndices: readonly number[] = [],
):
  | {
      user: UserMessage;
      entryId?: string;
      tailId?: string;
      omitted?: OmittedAttempt;
    }
  | undefined => {
  let index = context.messages.length - 1;
  const edits = new Map<string, boolean>();
  let omitted: OmittedAttempt | undefined;
  let tailId: string | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === 'context_edit') {
      // Pi projects only the latest edit per target. Walk just the native suffix.
      if (!edits.has(entry.targetId))
        edits.set(entry.targetId, entry.replacement === null);
      continue;
    }
    if (entry?.type !== 'message' && entry?.type !== 'custom_message') continue;
    if (edits.has(entry.id)) {
      if (
        !edits.get(entry.id) ||
        index !== context.messages.length - 1 ||
        entry.type !== 'message' ||
        entry.message?.role !== 'assistant' ||
        entry.message.provider !== 'router' ||
        entry.message.content.length
      )
        return;
      const overflow = isContextOverflow(entry.message);
      if (!overflow && !isRetryableAssistantError(entry.message)) return;
      if (!omitted) {
        omitted = { id: entry.id, message: entry.message, count: 0 };
        const suffix = branch
          .slice(i + 1)
          .filter(
            (item) =>
              item.type === 'context_edit' || item.type === 'compaction',
          );
        if (overflow) {
          const [edit, compact, extra] = suffix;
          if (
            edit?.type !== 'context_edit' ||
            edit.targetId !== entry.id ||
            compact?.type !== 'compaction' ||
            extra
          )
            return;
          omitted.compaction = { editId: edit.id, id: compact.id };
        } else if (suffix.some((item) => item.type === 'compaction')) return;
      }
      omitted.count++;
      continue;
    }
    tailId ??= entry.id;
    const user = context.messages[index];
    if (user?.role !== 'user') return;
    if (entry.type === 'custom_message') {
      if (userMessageKey(0, user.content) !== userMessageKey(0, entry.content))
        return;
      index--;
      continue;
    }
    if (!entry.message) break;
    if (
      entry.message.role !== 'user' ||
      !(user.timestamp > 0) ||
      notificationIndices.includes(index) ||
      userMessageKey(user.timestamp, user.content) !==
        userMessageKey(entry.message.timestamp, entry.message.content)
    )
      return;
    return { user, entryId: entry.id, tailId, ...(omitted ? { omitted } : {}) };
  }
  if (omitted) return;
  // SDKs without native message records can authorize only the raw tail.
  const tail = context.messages.at(-1);
  return index === context.messages.length - 1 &&
    tail?.role === 'user' &&
    !notificationIndices.includes(index)
    ? { user: tail }
    : undefined;
};

const declaredRouterIntent = (
  entry: Extract<SessionEntry, { type: 'custom_message' }>,
) => {
  const details: unknown = entry.details;
  return isObjectRecord(details) &&
    isObjectRecord(details.router) &&
    'intent' in details.router
    ? details.router
    : undefined;
};

const isNotification = (
  entry: Extract<SessionEntry, { type: 'custom_message' }>,
  notificationTypes: readonly string[],
): boolean => {
  const declared = declaredRouterIntent(entry);
  if (declared) return declared.intent === 'notification';
  // Exact completion types resume the parent's task; unknown custom types remain steering.
  return (
    entry.customType === 'subagent-notify' ||
    entry.customType === 'subagent-incremental-child-notify' ||
    notificationTypes.includes(entry.customType)
  );
};

/** Native ancestry supplies provenance lost when Pi converts custom messages to user messages. */
export const notificationMessageIndices = (
  context: Context,
  branch: readonly SessionEntry[],
  notificationTypes: readonly string[] = [],
): number[] => {
  const provenance = new Map<string, boolean>();
  for (const entry of branch) {
    const user =
      entry.type === 'custom_message'
        ? { timestamp: Date.parse(entry.timestamp), content: entry.content }
        : entry.type === 'message' && entry.message?.role === 'user'
          ? entry.message
          : undefined;
    if (!user) continue;
    const key = userMessageKey(user.timestamp, user.content);
    const notification =
      entry.type === 'custom_message' &&
      isNotification(entry, notificationTypes);
    // Ambiguous same-timestamp/content matches must not hide a real user or untyped steering message.
    provenance.set(key, notification && provenance.get(key) !== false);
  }
  return context.messages.flatMap((message, index) =>
    message.role === 'user' &&
    provenance.get(userMessageKey(message.timestamp, message.content)) === true
      ? [index]
      : [],
  );
};

/** Only an exact, unambiguous native intercom entry can use the cache gate. */
export const unmarkedIntercomTurn = (
  context: Context,
  branch: readonly SessionEntry[],
  ignored: ReadonlySet<number>,
): boolean => {
  const index = context.messages.findLastIndex(
    (message, position) => message.role === 'user' && !ignored.has(position),
  );
  const tail = context.messages[index];
  if (tail?.role !== 'user') return false;
  const key = userMessageKey(tail.timestamp, tail.content);
  let match = false;
  for (const entry of branch) {
    const native =
      entry.type === 'custom_message'
        ? { timestamp: Date.parse(entry.timestamp), content: entry.content }
        : entry.type === 'message' && entry.message?.role === 'user'
          ? entry.message
          : undefined;
    if (
      native?.timestamp !== tail.timestamp ||
      userMessageKey(native.timestamp, native.content) !== key
    )
      continue;
    if (
      match ||
      entry.type !== 'custom_message' ||
      entry.customType !== 'intercom_message' ||
      declaredRouterIntent(entry)
    )
      return false;
    match = true;
  }
  return match;
};

/** Local commands produce native entries but Pi projects them as user text. */
export const localOutputMessageIndices = (
  context: Context,
  branch: readonly SessionEntry[],
): number[] => {
  const keys = new Set<string>();
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message?.role === 'bashExecution') {
      const [projected] = convertToLlm([entry.message]);
      if (projected?.role === 'user')
        keys.add(userMessageKey(projected.timestamp, projected.content));
    } else if (
      entry.type === 'custom_message' &&
      (entry.customType === 'router-status' ||
        entry.customType === 'router-inspector')
    ) {
      keys.add(userMessageKey(Date.parse(entry.timestamp), entry.content));
    }
  }
  if (!keys.size) return [];
  return context.messages.flatMap((message, index) =>
    message.role === 'user' &&
    keys.has(userMessageKey(message.timestamp, message.content))
      ? [index]
      : [],
  );
};

export const classifierEvidence = (
  context: Context,
  notifications: readonly number[],
  localOutput: ReadonlySet<number>,
) => {
  if (!localOutput.size) return undefined;
  const messages: Message[] = [];
  const indices: number[] = [];
  const retained = new Set(notifications);
  for (const [index, message] of context.messages.entries()) {
    if (localOutput.has(index)) continue;
    if (retained.has(index)) indices.push(messages.length);
    messages.push(message);
  }
  return { context: { ...context, messages }, notificationIndices: indices };
};

const utf8 = new TextEncoder();

/** Conservative text preflight estimate, not a provider tokenizer or exact context guarantee. */
export const estimateClassifierTextTokens = (text: string): number => {
  let ascii = 0;
  let nonAsciiBytes = 0;
  for (const character of text) {
    if ((character.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAsciiBytes += utf8.encode(character).length;
  }
  return Math.ceil((ascii / 4 + nonAsciiBytes / 2) * 1.1);
};

/**
 * Includes fixed headroom for the structured four-choice request envelope. Live
 * `usage.input_tokens` exceeded the text estimate by 110-135 tokens on ten
 * structured requests, so the headroom is set well above that gap.
 */
export const estimateClassifierRequestTokens = (
  serializedRequest: string,
): number => 400 + estimateClassifierTextTokens(serializedRequest);

const safePrefix = (text: string, units: number): string =>
  text.slice(0, units).replace(/[\uD800-\uDBFF]$/u, '');
const safeSuffix = (text: string, units: number): string =>
  units <= 0 ? '' : text.slice(-units).replace(/^[\uDC00-\uDFFF]/u, '');

const largestFitting = (
  text: string,
  tokenLimit: number,
  render: (units: number) => string,
): string => {
  let low = 0;
  let high = text.length;
  let selected = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = render(middle);
    if (estimateClassifierTextTokens(candidate) <= tokenLimit) {
      selected = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  return selected;
};

const excerpt = (text: string, tokenLimit: number): ClassifierTextExcerpt => {
  if (estimateClassifierTextTokens(text) <= tokenLimit)
    return { text, truncated: false };
  if (tokenLimit < estimateClassifierTextTokens('…'))
    return {
      text: largestFitting(text, tokenLimit, (units) =>
        safePrefix(text, units),
      ),
      truncated: true,
    };
  return {
    text: largestFitting(text, tokenLimit, (units) => {
      const content = Math.max(0, units - 1);
      const head = Math.ceil(content / 2);
      return `${safePrefix(text, head)}…${safeSuffix(text, content - head)}`;
    }),
    truncated: true,
  };
};

const permitsTool = (
  mode: ClassifierContextConfig['toolResults'],
  isError: boolean,
) =>
  mode === 'recent' ||
  mode === 'last' ||
  (mode === 'last-error' && isError === true);

// Select by structure first. Mask in transcript order before allocating any
// tokens, including when only the current request will become a goal anchor.
const selectRequestText = (
  context: Context,
  options: ClassifierContextConfig,
  notifications: ReadonlySet<number>,
) => {
  const latest = context.messages.findLastIndex(
    (message, index) => message.role === 'user' && !notifications.has(index),
  );
  const loopMessages = context.messages.slice(latest + 1);
  const turns: Message[][] = [];
  let end = latest;
  for (
    let index = latest - 1;
    index >= 0 && turns.length < Math.max(1, options.previousTurns);
    index--
  ) {
    if (context.messages[index]?.role !== 'user' || notifications.has(index))
      continue;
    turns.push(context.messages.slice(index, end));
    end = index;
  }
  const boundary = { open: false };
  const dialogue: {
    role: 'user' | 'assistant';
    text: string;
    turn: number;
    scope: 'current' | 'previous' | 'notification';
  }[] = [];
  const toolCandidates: {
    text: string;
    isError: boolean;
    scope: 'current' | 'previous';
  }[] = [];
  for (const [turn, messages] of turns.reverse().entries()) {
    const answer =
      options.previousTurns > 0
        ? messages.findLastIndex(
            (message) =>
              message.role === 'assistant' &&
              message.content.some(
                (part) => part.type === 'text' && part.text.trim(),
              ),
          )
        : -1;
    const tool =
      turn === turns.length - 1 &&
      !loopMessages.some((message) => message.role === 'toolResult')
        ? messages.findLastIndex((message) => message.role === 'toolResult')
        : -1;
    for (const [index, message] of messages.entries()) {
      if (message.role === 'toolResult') {
        if (index === tool && permitsTool(options.toolResults, message.isError))
          toolCandidates.push({
            text: textOnly(message, boundary).trim(),
            isError: message.isError === true,
            scope: 'previous',
          });
      } else if (
        options.previousTurns > 0 &&
        ((index === 0 && message.role === 'user') ||
          (index === answer && message.role === 'assistant'))
      ) {
        const text = textOnly(message, boundary);
        if (text.trim())
          dialogue.push({ role: message.role, text, turn, scope: 'previous' });
      }
    }
  }
  const current = context.messages[latest];
  const request = current ? textOnly(current, boundary) : '';
  return { request, boundary, dialogue, toolCandidates, loopMessages };
};

/** A bounded runtime-only task anchor, not a persisted transcript. */
export const currentGoalExcerpt = (
  context: Context,
  maxTokens: number,
  notificationIndices: readonly number[] = [],
  options: ClassifierContextConfig = DEFAULT_CLASSIFIER_CONTEXT,
): ClassifierTextExcerpt =>
  excerpt(
    selectRequestText(context, options, new Set(notificationIndices)).request,
    Math.max(0, Math.floor(maxTokens)),
  );

/** Fixed structural selection, not intent scoring. Only selected text reaches the configured classifier. */
export const buildClassifierContext = (
  context: Context,
  maxTokens: number,
  options: ClassifierContextConfig = DEFAULT_CLASSIFIER_CONTEXT,
  notificationIndices: readonly number[] = [],
): { state: ClassifierContextState; metrics: ClassifierContextMetrics } => {
  const budget = Number.isFinite(maxTokens)
    ? Math.max(0, Math.floor(maxTokens))
    : 0;
  const notifications = new Set(notificationIndices);
  const { request, boundary, dialogue, toolCandidates, loopMessages } =
    selectRequestText(context, options, notifications);
  const currentLoop =
    options.currentLoopMessages > 0
      ? loopMessages.slice(-options.currentLoopMessages)
      : [];
  const lastTool = currentLoop.findLastIndex(
    (message) => message.role === 'toolResult',
  );
  for (const [index, message] of currentLoop.entries()) {
    if (message.role === 'toolResult') {
      if (
        (index !== lastTool && options.toolResults !== 'recent') ||
        !permitsTool(options.toolResults, message.isError)
      )
        continue;
      const text = textOnly(message, boundary).trim();
      if (text)
        toolCandidates.push({
          text,
          isError: message.isError === true,
          scope: 'current',
        });
    } else if (message.role === 'user' || message.role === 'assistant') {
      const text = textOnly(message, boundary).trim();
      if (text)
        dialogue.push({
          role: message.role,
          text,
          turn: -1,
          scope: notifications.has(
            context.messages.length - currentLoop.length + index,
          )
            ? 'notification'
            : 'current',
        });
    }
  }
  const goalBudget = currentLoop.length ? Math.floor(budget / 2) : budget;
  const state: ClassifierContextState = {
    currentRequest: excerpt(request, goalBudget),
    recentDialogue: [],
    recentToolEvidence: [],
  };
  let remaining =
    budget - estimateClassifierTextTokens(state.currentRequest.text);
  // Current task progress receives the history budget before older completed turns.
  dialogue.reverse();
  let historyBudget = Math.min(remaining, options.maxHistoryTokens);
  const includedTurns = new Set<number>();
  for (const [index, entry] of dialogue.entries()) {
    const limit = Math.floor(historyBudget / (dialogue.length - index));
    if (limit < 1) break;
    const selected = excerpt(entry.text, limit);
    state.recentDialogue.unshift({
      role: entry.role,
      scope: entry.scope,
      ...selected,
    });
    if (entry.turn >= 0) includedTurns.add(entry.turn);
    const selectedTokens = estimateClassifierTextTokens(selected.text);
    historyBudget -= selectedTokens;
    remaining -= selectedTokens;
  }
  let toolBudget = Math.min(remaining, options.maxToolTokens);
  const newestTools = [...toolCandidates].reverse();
  for (const [index, entry] of newestTools.entries()) {
    const limit = Math.floor(toolBudget / (newestTools.length - index));
    if (limit < 1) break;
    const selected = excerpt(entry.text, limit);
    state.recentToolEvidence.unshift({
      ...selected,
      isError: entry.isError,
      scope: entry.scope,
    });
    const selectedTokens = estimateClassifierTextTokens(selected.text);
    toolBudget -= selectedTokens;
    remaining -= selectedTokens;
  }
  const all = [
    state.currentRequest,
    ...state.recentDialogue,
    ...state.recentToolEvidence,
  ];
  return {
    state,
    metrics: {
      currentRequestTokens: estimateClassifierTextTokens(
        state.currentRequest.text,
      ),
      historyTokens: state.recentDialogue.reduce(
        (sum, entry) => sum + estimateClassifierTextTokens(entry.text),
        0,
      ),
      toolTokens: state.recentToolEvidence.reduce(
        (sum, entry) => sum + estimateClassifierTextTokens(entry.text),
        0,
      ),
      historyTurns: includedTurns.size,
      toolResults: state.recentToolEvidence.length,
      truncatedBlocks: all.filter((entry) => entry.truncated).length,
    },
  };
};

export const hasImageAttachment = (context: Context): boolean =>
  context.messages.some(
    (message) =>
      message &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === 'image'),
  );
