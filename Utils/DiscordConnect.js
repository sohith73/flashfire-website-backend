import dotenv from 'dotenv'
dotenv.config();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Optional spacing before POST; default 0 (no self-throttling). Set DISCORD_WEBHOOK_DELAY_MS if needed. */
const DEFAULT_DELAY_MS = Number(process.env.DISCORD_WEBHOOK_DELAY_MS) || 0;
/** Hard cap per request so a hung connection can never stall the reminder scheduler. */
const REQUEST_TIMEOUT_MS = Number(process.env.DISCORD_WEBHOOK_TIMEOUT_MS) || 10000;
/** Never sleep longer than this between retries, even if Discord's Retry-After is larger. */
const MAX_RETRY_WAIT_MS = 5000;
const MAX_ATTEMPTS = Math.min(8, Math.max(1, Number(process.env.DISCORD_WEBHOOK_MAX_RETRIES) || 3));

function parseRetryAfterMs(response) {
  const ra = response.headers?.get?.('retry-after');
  if (!ra) return null;
  const sec = parseInt(ra, 10);
  if (Number.isFinite(sec)) return sec * 1000;
  const date = Date.parse(ra);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * POST to a Discord webhook. Optional DISCORD_WEBHOOK_DELAY_MS (ms) before send.
 * Retries on 429/5xx only when Discord or the network errors (not “rate limiting” we add).
 * @returns {{ ok: boolean, error?: string }}
 */
const DISCORD_MAX_CHARS = 2000;

/**
 * Split text into pieces of at most `max` characters, preferring line breaks so a
 * message is never cut mid-line and nothing is dropped.
 */
export function splitForDiscord(text, max = DISCORD_MAX_CHARS) {
  const chunks = [];
  let rest = String(text);
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

/**
 * Sends the whole message. Anything over Discord's 2000 character limit goes out as
 * several consecutive messages instead of being cut off.
 * @returns {{ ok: boolean, error?: string }}
 */
export const DiscordConnect = async (url, message, usePrefix = true) => {
  if (!url) {
    console.warn('⚠️ Discord URL not provided. Message not sent:', message?.substring(0, 100));
    return { ok: false, error: 'no_url' };
  }
  const full = usePrefix ? `🚨 App Update: ${message}` : String(message);
  const parts = splitForDiscord(full);
  for (let i = 0; i < parts.length; i++) {
    const r = await sendDiscordChunk(url, parts[i], message);
    if (!r.ok) return r;
  }
  return { ok: true };
};

async function sendDiscordChunk(url, content, message) {
  const preview = typeof message === 'string' ? message.substring(0, 120) : '[non-string]';
  console.log('📤 Sending Discord webhook:', preview);

  if (DEFAULT_DELAY_MS > 0) {
    await sleep(DEFAULT_DELAY_MS);
  }

  let lastError = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: content,
          // User mentions stay (the heartbeat alert pings a BDA on purpose). @everyone, @here and role pings do not:
          // a client can type those into the public booking form and they would end up in this text.
          allowed_mentions: { parse: ['users'] },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 429 || response.status >= 500) {
        const retryMs = Math.min(
          parseRetryAfterMs(response) ?? 2000 * (attempt + 1),
          MAX_RETRY_WAIT_MS
        );
        lastError = new Error(`Discord webhook ${response.status}, will retry`);
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(retryMs);
        }
        continue;
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        throw new Error(`Discord webhook failed: ${response.status} ${response.statusText} - ${errorText}`);
      }

      console.log('✅ Message sent to Discord!', preview);
      return { ok: true };
    } catch (error) {
      lastError = error;
      if (attempt < MAX_ATTEMPTS - 1) {
        await sleep(2000 * (attempt + 1));
      }
    }
  }

  console.error('❌ Error sending message to Discord (after retries):', lastError?.message || lastError);
  return { ok: false, error: lastError?.message || String(lastError) };
}

// Convenience wrapper for meet/webhook notifications (avoids importing the server entry file and causing circular deps)
export const DiscordConnectForMeet = async (message) => {
  return DiscordConnect(process.env.DISCORD_MEET_WEB_HOOK_URL, message);
};

// Usage

