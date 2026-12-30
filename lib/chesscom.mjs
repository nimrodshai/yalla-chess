// Chess.com's published data (api.chess.com/pub): a player's ratings, by
// their username. It is public and needs no key. Plain fetch, like the other
// services.

import { config } from './config.mjs';

// Tests point this at a stub. Never in production.
const apiBase = () => (!config.isProduction && (process.env.CHESSCOM_API_BASE || '').trim()) || 'https://api.chess.com';

// A rating from fewer games than this still moves too much to go by.
const MIN_GAMES = 10;
// The kinds of game a rating is read from: the first with enough games is
// the player's rating here.
const KINDS = ['rapid', 'blitz', 'bullet', 'daily'];

// A username as Chess.com allows them (3 to 25 letters, digits, _ or -), out
// of a link to the profile or after an @. '' when it cannot be one.
export function chesscomUsername(value) {
  const text = String(value ?? '').trim();
  const name = (/chess\.com\/(?:[a-z]{2}\/)?member\/([\w-]+)/i.exec(text)?.[1] || text).replace(/^@/, '');
  return /^[A-Za-z0-9_-]{3,25}$/.test(name) ? name : '';
}

// What Chess.com knows about a player: found is false when there is no such
// username. ratings has one entry per kind of game they have played, and
// rating is the one to go by, or null when none has enough games behind it.
// Throws when Chess.com cannot answer.
export async function chesscomRatings(username) {
  const response = await fetch(`${apiBase()}/pub/player/${encodeURIComponent(String(username).toLowerCase())}/stats`, {
    headers: { Accept: 'application/json', 'User-Agent': 'chess-school-rating-lookup/1.0' },
    signal: AbortSignal.timeout(4000)
  });
  if (response.status === 404) return { found: false, rating: null, ratings: [] };
  if (!response.ok) throw new Error(`Chess.com request failed (${response.status}).`);
  const stats = await response.json();
  const ratings = KINDS.flatMap((kind) => {
    const entry = stats?.[`chess_${kind}`];
    const rating = Math.round(Number(entry?.last?.rating));
    if (!(rating > 0)) return [];
    const { win, loss, draw } = entry.record || {};
    return [{ kind, rating, games: [win, loss, draw].reduce((sum, count) => sum + (Number(count) || 0), 0) }];
  });
  return { found: true, rating: ratings.find(({ games }) => games >= MIN_GAMES)?.rating ?? null, ratings };
}
