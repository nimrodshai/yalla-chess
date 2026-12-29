// Copies the OpenAI key from the local .env file to the live site on Render,
// and deploys so that the bot at /chat starts using it:
//   node scripts/push-openai-key.mjs
// Asks for a Render API key (Render, Account Settings, API Keys) without
// showing it. That key is used for this run only and is not saved. Only
// OPENAI_API_KEY changes; the site's other variables stay as they are.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { askHidden } from './ask-hidden.mjs';

const SERVICE = 'srv-dbcfs5ff3r2c73cupgi0';
const DASHBOARD = `https://dashboard.render.com/web/${SERVICE}`;
const envFile = process.env.ENV_FILE || fileURLToPath(new URL('../.env', import.meta.url));

// Tests point this at a stub on this machine; the keys go nowhere else.
const override = process.env.RENDER_API_BASE || '';
const base = /^http:\/\/127\.0\.0\.1:\d+$/.test(override) ? override : 'https://api.render.com';

function stop(message) {
  console.error(message);
  process.exit(1);
}

// From the file itself: a different key in the shell must not win.
const text = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
const openaiKey = (/^OPENAI_API_KEY=(.*)$/m.exec(text)?.[1] || '').trim();
if (!/^sk-[\w-]{20,}$/.test(openaiKey)) stop('There is no OpenAI key in .env yet. Run scripts/set-openai-key.mjs first.');

console.log('Create a Render API key here if you have none: https://dashboard.render.com/settings#api-keys');
const renderKey = await askHidden('Paste the Render API key and press Enter (it will not be shown): ');
if (!/^rnd_\w{10,}$/.test(renderKey)) stop('That does not look like a Render API key: it should start with rnd_. Nothing was changed.');

async function render(method, path, body) {
  const response = await fetch(`${base}/v1/services/${SERVICE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${renderKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  });
  // The status only: an answer can carry the value back.
  if (!response.ok) throw Object.assign(new Error(`Render answered ${response.status}`), { status: response.status });
  return response.json().catch(() => null);
}

try {
  await render('PUT', '/env-vars/OPENAI_API_KEY', { value: openaiKey });
} catch (error) {
  if ([401, 403].includes(error.status)) stop('Render did not accept this API key. Nothing was changed.');
  if (error.status === 404) stop('This Render key cannot see the yalla-chess service. Nothing was changed.');
  stop(`Could not save the key in Render: ${error.message}. Check ${DASHBOARD}/env`);
}
console.log('Saved OPENAI_API_KEY in Render. Deploying...');

let deploy;
try {
  deploy = await render('POST', '/deploys', {});
} catch (error) {
  stop(`The key is saved, but the deploy did not start: ${error.message}. Press Manual Deploy at ${DASHBOARD}`);
}
if (!deploy?.id) {
  console.log(`The deploy is waiting its turn. Follow it at ${DASHBOARD}`);
  process.exit(0);
}

const wait = Number(process.env.POLL_MS) || 5000;
for (let tries = 0; tries < 72; tries += 1) {
  await new Promise((resolve) => setTimeout(resolve, wait));
  const status = (await render('GET', `/deploys/${deploy.id}`).catch(() => null))?.status || '';
  if (status === 'live') {
    console.log('Done. The live site has the key: https://yallachessacademy.com/chat');
    process.exit(0);
  }
  if (/failed|canceled|deactivated/.test(status)) stop(`The key is saved, but the deploy ended as "${status}". See ${DASHBOARD}`);
}
console.log(`The key is saved, and the deploy is still running. Follow it at ${DASHBOARD}`);
