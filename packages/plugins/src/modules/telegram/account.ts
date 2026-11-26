import { createHash } from 'node:crypto';
import { ChannelError } from '@keeco/channels';

/** The public bot ID survives secret rotation. Never use the token as routing identity. */
export function telegramAccountId(token: string): string {
  const match = /^([1-9][0-9]*):[A-Za-z0-9_-]+$/.exec(token.trim());
  if (!match) throw new ChannelError('channel_event_credentials', 'Telegram bot token is invalid.');
  return 'telegram-bot:' + match[1];
}

/** Invalid historical identities remain recoverable, but cannot authorize a real bot. */
export function canonicalTelegramAccount(identity: string): string {
  if (/^telegram-(?:bot:[1-9][0-9]*|legacy:[a-f0-9]{48})$/.test(identity)) return identity;
  try {
    return telegramAccountId(identity);
  } catch {
    return 'telegram-legacy:' + createHash('sha256').update(identity).digest('hex').slice(0, 48);
  }
}
