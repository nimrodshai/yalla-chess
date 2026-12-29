// Puts the OpenAI key in the local .env file, for the bot at /chat:
//   node scripts/set-openai-key.mjs
// Asks for the key without showing it, tries it with one made-up message to
// the bot, and saves it unless OpenAI says the key is wrong. The key is never
// printed or taken as an argument, so it stays out of the shell history.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const envFile = process.env.ENV_FILE || fileURLToPath(new URL('../.env', import.meta.url));

async function askHidden(question) {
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

function save(key) {
  const text = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  const line = `OPENAI_API_KEY=${key}`;
  const next = /^OPENAI_API_KEY=.*$/m.test(text)
    ? text.replace(/^OPENAI_API_KEY=.*$/gm, () => line)
    : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
  // Written beside the file and moved over it, so a failure never leaves half a file.
  const draft = `${envFile}.new`;
  writeFileSync(draft, next, { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, envFile);
}

const key = await askHidden('Paste the OpenAI key and press Enter (it will not be shown): ');
if (!/^sk-[\w-]{20,}$/.test(key)) {
  console.error('That does not look like an OpenAI key: it should start with sk- and have no spaces. Nothing was saved.');
  process.exit(1);
}

// OPENAI_MODEL may be set in the same file.
if (existsSync(envFile)) process.loadEnvFile(envFile);
const { getOpenAIConfig, intakeTurn } = await import('../lib/openai.mjs');
const openai = { ...getOpenAIConfig(), apiKey: key, ready: true };

console.log(`Trying the key with ${openai.model}...`);
let problem = '';
try {
  const turn = await intakeTurn({
    messages: [{ role: 'user', text: 'היי, אני רוצה לרשום ילד בן 8 לשחמט' }],
    status: 'Still missing: childName, experience, availability, parentName, phone.'
  }, openai);
  console.log(`The bot answered: ${turn.reply}`);
} catch (error) {
  problem = error.message;
}

if (/\b401\b/.test(problem)) {
  console.error('OpenAI says this key is wrong or was deleted. Nothing was saved.');
  process.exit(1);
}
save(key);
console.log(`Saved in ${envFile}`);
if (problem) {
  console.error(`But the bot could not answer yet: ${problem}`);
  if (/quota|billing/.test(problem)) console.error('There is no credit in the account: https://platform.openai.com/account/billing');
  process.exit(1);
}
console.log('The key works. Restart the local server to use it.');
