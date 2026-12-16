import { normalizeModelsMap } from '../../../extensions/config';
import {
  isObjectRecord,
  isThinkingLevel,
  THINKING_LEVELS,
} from '../../../extensions/domain';
import {
  capabilityCoverage,
  resolveCapability,
} from '../../../extensions/evidence/capability';
import { ROUTER_ACTIVITIES } from '../../../extensions/types';

const invalid = (): never => {
  throw new Error('Invalid evidence input');
};

const checkedModels = (raw: unknown) => {
  if (!isObjectRecord(raw)) return invalid();
  const size = Object.keys(raw).length;
  if (!size || size > 256) return invalid();
  const warnings: string[] = [];
  const models = normalizeModelsMap(raw, warnings);
  if (warnings.length || Object.keys(models).length !== size) return invalid();
  return models;
};

/** One curated observation per exact effort. Never merge provenance or infer a score. */
export const convertEvidence = (rows: unknown, nowMs = Date.now()) => {
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 256 ||
    !Number.isFinite(nowMs)
  )
    return invalid();
  const grouped = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!isObjectRecord(row)) return invalid();
    const { model, thinking, ...observation } = row;
    if (
      typeof model !== 'string' ||
      model.length > 512 ||
      !/^(?!router\/)[\w.-]+(?:\/[\w.@:~+-]+)+$/.test(model) ||
      !isThinkingLevel(thinking) ||
      typeof observation.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(observation.date) ||
      Date.parse(observation.date) > nowMs
    )
      return invalid();
    const evidence = grouped.get(model) ?? {};
    if (Object.hasOwn(evidence, thinking)) return invalid();
    evidence[thinking] = observation;
    grouped.set(model, evidence);
  }
  return {
    models: checkedModels(
      Object.fromEntries(
        Array.from(grouped, ([model, evidence], i) => [
          `rating${i + 1}`,
          { model, evidence },
        ]),
      ),
    ),
  };
};

/** Inventory only: generic plus seven activities, not a claim about available efforts. */
export const evidenceCoverage = (input: unknown, nowMs = Date.now()) => {
  if (!isObjectRecord(input) || !Number.isFinite(nowMs)) return invalid();
  const models = checkedModels(input.models);
  const seen = new Set<string>();
  return Object.values(models).flatMap((metadata) => {
    const { model } = metadata;
    if (seen.has(model)) return [];
    seen.add(model);
    const efforts = THINKING_LEVELS.map((thinking) => {
      const ratings = [undefined, ...ROUTER_ACTIVITIES].map((activity) =>
        resolveCapability({ model, metadata, thinking, activity, nowMs }),
      );
      return { thinking, ...capabilityCoverage(ratings) };
    });
    return [{ model, efforts }];
  });
};
