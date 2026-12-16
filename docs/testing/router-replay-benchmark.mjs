import { performance } from 'node:perf_hooks';
import { createJiti } from 'jiti';

const load = createJiti(import.meta.url, { fsCache: false });
const { selectEngineRoute } = await load.import('../../extensions/engine/selection.ts');
const { routerReplay } = await load.import('../../extensions/observability/replay.ts');
const { ROUTER_ACTIVITIES, ROUTER_TIERS } = await load.import('../../extensions/types.ts');

const candidates = ROUTER_TIERS.flatMap((tier, index) =>
  [undefined, ...ROUTER_ACTIVITIES].map((cell) => ({
    tier,
    cell,
    id: `${tier}:${cell}`,
    primaryId: tier,
    score: 3 - index,
    billing: 'credits',
    autoUse: { cost: 'normal', balanced: 'normal', quality: 'normal' },
    warm: index === 2,
    quotaHeld: false,
    coldFirstUsd: (4 - index) / 100,
    horizonUpperUsd: (4 - index) / 50,
    horizonDeltaUsd: (2 - index) / 50,
  })),
);
const input = {
  engine: 'shadow',
  mode: 'balanced',
  scope: 'synthetic',
  candidates,
  continuing: true,
  incumbentId: 'low:review',
  tableId: 'medium:review',
  policy: { stability: true },
  dwellRequests: 8,
  advice: { tier: 'medium', activity: 'review', sequence: 2 },
  votes: { scope: 'synthetic', sequence: 1 },
};
const recorder = routerReplay.createRecorder();
const run = () => {
  const start = performance.now();
  const result = selectEngineRoute(input);
  const recorded = recorder.record({ input, result, routes: [] });
  const elapsed = performance.now() - start;
  if (!recorded || result.reason !== 'votes' || result.shadow?.reason !== 'votes')
    throw new Error('Invalid synthetic benchmark decision');
  return elapsed;
};
for (let i = 0; i < 1000; i++) run();
const samples = Array.from({ length: 10000 }, run).sort((a, b) => a - b);
const encoded = recorder.encode();
const report = routerReplay.compare(encoded, { engine: 'auto', mode: 'quality' });
if (!report.truncated || report.steps.some((step) => !step.matchesRecorded))
  throw new Error('Replay drift or unbounded recorder');
console.log(JSON.stringify({
  node: process.version,
  candidates: candidates.length,
  samples: samples.length,
  p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
  retained: report.steps.length,
  bytes: Buffer.byteLength(encoded),
}));
