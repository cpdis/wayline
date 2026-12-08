import { describe, expect, it } from 'vitest';
import { crawlerRoomId, isRoomPathCrawler, isRootRoomQueryCrawler } from './crawler';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

const navigation = { 'sec-fetch-dest': 'document', 'user-agent': BROWSER_UA };

describe('isRoomPathCrawler (vercel.json /r/:roomId rules)', () => {
  it('treats a real browser navigation as a person', () => {
    expect(isRoomPathCrawler(headers(navigation))).toBe(false);
  });

  it('treats requests without sec-fetch-dest: document as crawlers', () => {
    expect(isRoomPathCrawler(headers({ 'user-agent': BROWSER_UA }))).toBe(true);
    expect(isRoomPathCrawler(headers({ 'user-agent': BROWSER_UA, 'sec-fetch-dest': 'empty' }))).toBe(true);
    expect(isRoomPathCrawler(headers({}))).toBe(true);
  });

  it.each([
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'facebookexternalhit/1.1',
    'Twitterbot/1.0',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'WhatsApp/2.23.20.0',
    'TelegramBot (like TwitterBot)',
    'LinkedInBot/1.0',
    'Mozilla/5.0 (Macintosh) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
    'curl/8.5.0',
    'Wget/1.21',
    'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1)',
    'Mastodon/4.2 (http.rb/5.1; +https://example.social/)',
    'GOOGLEBOT',
  ])('treats bot UA %s as a crawler even on document navigations', (ua) => {
    expect(isRoomPathCrawler(headers({ 'sec-fetch-dest': 'document', 'user-agent': ua }))).toBe(true);
  });
});

describe('isRootRoomQueryCrawler (vercel.json /?room= rule)', () => {
  it('only checks sec-fetch-dest, not the user agent', () => {
    expect(isRootRoomQueryCrawler(headers(navigation))).toBe(false);
    expect(isRootRoomQueryCrawler(headers({ 'sec-fetch-dest': 'document', 'user-agent': 'Twitterbot/1.0' }))).toBe(false);
    expect(isRootRoomQueryCrawler(headers({ 'user-agent': BROWSER_UA }))).toBe(true);
  });
});

describe('crawlerRoomId', () => {
  const bot = headers({ 'user-agent': 'Slackbot 1.0' });

  it('extracts the room from /r/:roomId for crawlers only', () => {
    expect(crawlerRoomId(new URL('https://wayline.run/r/abc123'), bot)).toBe('abc123');
    expect(crawlerRoomId(new URL('https://wayline.run/r/abc123/'), bot)).toBe('abc123');
    expect(crawlerRoomId(new URL('https://wayline.run/r/abc123'), headers(navigation))).toBeNull();
    // Not a single segment: the SPA handles it, as on Vercel
    expect(crawlerRoomId(new URL('https://wayline.run/r/abc123/extra'), bot)).toBeNull();
    expect(crawlerRoomId(new URL('https://wayline.run/r/'), bot)).toBeNull();
  });

  it('passes ids through for room-meta to validate', () => {
    expect(crawlerRoomId(new URL('https://wayline.run/r/x'), bot)).toBe('x');
    expect(crawlerRoomId(new URL('https://wayline.run/r/%E0%A4%A'), bot)).toBeNull();
  });

  it('handles legacy /?room=<id> links', () => {
    expect(crawlerRoomId(new URL('https://wayline.run/?room=abc123'), bot)).toBe('abc123');
    expect(crawlerRoomId(new URL('https://wayline.run/?room=abc123'), headers(navigation))).toBeNull();
    expect(crawlerRoomId(new URL('https://wayline.run/?room=abc'), bot)).toBeNull();
    expect(crawlerRoomId(new URL(`https://wayline.run/?room=${'a'.repeat(41)}`), bot)).toBeNull();
    expect(crawlerRoomId(new URL('https://wayline.run/?room=abc%2F123'), bot)).toBeNull();
    expect(crawlerRoomId(new URL('https://wayline.run/'), bot)).toBeNull();
    expect(crawlerRoomId(new URL('https://wayline.run/privacy?room=abc123'), bot)).toBeNull();
  });
});
