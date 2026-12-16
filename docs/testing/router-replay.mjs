import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { createJiti } from 'jiti';

const load = createJiti(import.meta.url, { fsCache: false });
const { routerReplay } = await load.import('../../extensions/observability/replay.ts');

const readTrace = (path) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > routerReplay.maxBytes) throw new Error();
    const bytes = Buffer.alloc(file.size + 1);
    let offset = 0;
    while (offset <= file.size) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== file.size) throw new Error();
    return bytes.toString('utf8', 0, offset);
  } finally {
    closeSync(fd);
  }
};

const [file, override = '{}', extra] = process.argv.slice(2);
try {
  if (!file || extra !== undefined || override.length > 4096) throw new Error();
  const report = routerReplay.compare(readTrace(file), JSON.parse(override));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} catch {
  process.stderr.write('Expected a readable router replay file and optional valid JSON override.\n');
  process.exitCode = 1;
}
