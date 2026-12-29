// Asks for a secret in the terminal without showing what is pasted.

import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

export async function askHidden(question) {
  const terminal = process.stdin.isTTY;
  const echo = (on) => terminal && spawnSync('stty', [on ? 'echo' : '-echo'], { stdio: 'inherit' });
  const lines = createInterface({ input: process.stdin });
  const stop = () => { echo(true); process.exit(130); };
  process.once('SIGINT', stop);
  process.stdout.write(question);
  echo(false);
  try {
    for await (const line of lines) return line.trim();
    return '';
  } finally {
    echo(true);
    process.off('SIGINT', stop);
    lines.close();
    process.stdout.write('\n');
  }
}
