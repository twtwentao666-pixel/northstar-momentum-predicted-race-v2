// Sandbox entrypoint for predicted-crypto-race-01 (Node 22, stdlib only).
//
// The make.fun sandbox is network-isolated and carries no secrets, so this
// program does exactly one thing: copy the bind receipt PREDICTED.json from
// the repository root to the output directory, byte for byte. The live
// trading bot (node/bot.mjs) runs outside the sandbox on our own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });

const source = join(repoDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');
try {
  copyFileSync(source, target);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`failed to copy PREDICTED.json from ${source}: ${message}`);
  process.exit(1);
}
console.log(`copied ${source} -> ${target}`);
