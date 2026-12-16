import { fileURLToPath } from 'node:url';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { normalizeConfig } from '../../../extensions/config';
import classifiers from './classifiers.json' with { type: 'json' };
import { convertEvidence, evidenceCoverage } from './evidence';
import { probeClassifier, replayClassifier } from './probe';

const readInput = async () => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 262144) throw new Error('Input too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
};

export const offline = async ([command = 'dry-run', ...extra]: string[]) => {
  if (extra.length) throw new Error('Unexpected arguments');
  switch (command) {
    case 'convert':
      return convertEvidence(await readInput());
    case 'coverage':
      return evidenceCoverage(await readInput());
    case 'replay':
      return replayClassifier();
    case 'dry-run': {
      const catalog = builtinProviders();
      return probeClassifier(
        {
          findOfType: (_, provider, id) => {
            const model = catalog
              .find((p) => p.id === provider)
              ?.getAllModels?.()
              .find((m) => m.type === 'classifier' && m.id === id);
            return model?.type === 'classifier' ? model : undefined;
          },
          classify: async () => {
            throw new Error('Offline');
          },
        },
        normalizeConfig(classifiers).config,
        'classifier-demo',
        {
          approve: classifiers.advisor.model,
          maxRequests: 8,
          maxUsd: 0.01,
        },
      );
    }
    default:
      throw new Error('Unknown command');
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await offline(process.argv.slice(2)), null, 2));
  } catch {
    console.error(
      'Expected dry-run, replay, convert or coverage and valid bounded input.',
    );
    process.exitCode = 1;
  }
}
