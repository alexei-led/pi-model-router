import type {
  CapabilityEvidence,
  CapabilityScore,
  ModelDefinition,
  RoutePair,
  RouterActivity,
} from '../types';

type EvidenceModel = Pick<ModelDefinition, 'model' | 'evidence'>;

export interface CapabilityQuery extends Pick<RoutePair, 'model' | 'thinking'> {
  activity?: RouterActivity | undefined;
  metadata?: (EvidenceModel & Pick<ModelDefinition, 'capability'>) | undefined;
  bundled?: EvidenceModel | undefined;
  nowMs: number;
}

type Match = { score: number; matched: RouterActivity | 'default' | 'effort' };
export type CapabilityRating = Match &
  (
    | { origin: 'declaration' }
    | {
        origin: 'private' | 'bundled';
        source: CapabilityEvidence['source'];
        date: string;
        ageDays: number;
        confidence: number;
        outputScale?: number;
      }
  );

const matchScore = (
  scores: CapabilityScore | undefined,
  activity: RouterActivity | undefined,
): Match | undefined => {
  if (scores === undefined) return;
  if (typeof scores === 'number')
    return scores >= 0 && scores <= 3
      ? { score: scores, matched: 'effort' }
      : undefined;
  const matched =
    activity && scores[activity] !== undefined ? activity : 'default';
  const score = scores[matched];
  if (score !== undefined && score >= 0 && score <= 3)
    return { score, matched };
  return;
};

const datedRating = (
  query: CapabilityQuery,
  model: EvidenceModel | undefined,
  origin: 'private' | 'bundled',
): CapabilityRating | undefined => {
  if (model?.model !== query.model) return;
  const entry = model.evidence?.[query.thinking];
  if (!entry || (origin === 'bundled' && entry.source !== 'benchmark')) return;
  const match = matchScore(entry.score, query.activity);
  const { date, confidence, outputScale } = entry;
  const time = Date.parse(`${date}T00:00:00Z`);
  if (
    !match ||
    !(confidence >= 0 && confidence <= 1) ||
    !Number.isFinite(query.nowMs) ||
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 10) !== date ||
    time > query.nowMs
  )
    return;
  return {
    ...match,
    origin,
    source: entry.source,
    confidence,
    date,
    ageDays: Math.floor((query.nowMs - time) / 86_400_000),
    ...(outputScale !== undefined &&
    Number.isFinite(outputScale) &&
    outputScale > 0
      ? { outputScale }
      : {}),
  };
};

/** Sparse layers fall through per activity, never across models or efforts. */
export const resolveCapability = (
  query: CapabilityQuery,
): CapabilityRating | undefined => {
  const declaration =
    query.metadata?.model === query.model
      ? matchScore(query.metadata.capability?.[query.thinking], query.activity)
      : undefined;
  if (declaration) return { ...declaration, origin: 'declaration' };
  return (
    datedRating(query, query.metadata, 'private') ??
    datedRating(query, query.bundled, 'bundled')
  );
};

/** Convert observed output to the target scale only within one evidence series. */
export const relativeOutputScale = (
  observed: CapabilityRating | undefined,
  target: CapabilityRating | undefined,
): number | undefined => {
  if (
    !observed ||
    !target ||
    observed.origin === 'declaration' ||
    target.origin !== observed.origin ||
    target.source !== observed.source ||
    target.date !== observed.date ||
    !observed.outputScale ||
    !target.outputScale
  )
    return;
  const ratio = target.outputScale / observed.outputScale;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : undefined;
};

export const capabilityCoverage = (
  ratings: readonly (CapabilityRating | undefined)[],
) => {
  const counts = { declaration: 0, private: 0, bundled: 0, unknown: 0 };
  for (const rating of ratings) counts[rating?.origin ?? 'unknown']++;
  return counts;
};
