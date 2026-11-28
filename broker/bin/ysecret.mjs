#!/usr/bin/env node
import { main } from '../lib/cli/index.mjs';
import { YError } from '../lib/errors.mjs';

const code = await main(process.argv.slice(2)).catch((e) => {
  const err = e instanceof YError ? e : new YError('INTERNAL', e?.message ?? String(e));
  process.stderr.write(`ysecret: ${err.code}: ${err.message}\n`);
  return 1;
});
process.exit(typeof code === 'number' ? code : 0);
