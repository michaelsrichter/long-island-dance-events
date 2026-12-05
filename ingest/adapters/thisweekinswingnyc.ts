/**
 * This Week in Swing NYC publishes one WordPress post containing many dated swing listings.
 * The public WordPress RSS feed is readable by the named collector even when Cloudflare challenges
 * the visual home page. Each <hr> section becomes one event; source prose is used only to extract
 * facts, while the site writes its own short summary and links back to the weekly post.
 */
import { readFileSync } from 'node:fs';
import { findDates, meaningfulLine, NOT_AN_EVENT_DATE } from './htmllist';
import { htmlToLines, plainText, settingsOf, toCandidates, type FoundEvent } from '../lib/structured';
import { parseTimes } from '../lib/times';
import type { Adapter, AdapterContext, FetchedDocument, NormalizeResult } from '../lib/types';

type WordPressPost = {
  link?: string;
  content?: { rendered?: string };
};

function postsFrom(raw: string): WordPressPost[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // The public RSS feed is preferred because Cloudflare allows Node-based collectors to read it.
  }
  return [...raw.matchAll(/<item\b[\s\S]*?<\/item>/gi)].flatMap((match) => {
    const item = match[0];
    const link = plainText(/<link>\s*([\s\S]*?)\s*<\/link>/i.exec(item)?.[1] ?? '');
    const rendered = /<content:encoded>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content:encoded>/i.exec(item)?.[1];
    return link && rendered ? [{ link, content: { rendered } }] : [];
  });
}

const CLOSED = /\b(?:closed|no (?:dance|fram|session|event)|cancelled|canceled|break|returns? (?:in|on))\b/i;
const ADDRESS =
  /\b\d{1,5}\s+(?:(?:north|south|east|west|n|s|e|w)\.?\s+)?(?:[A-Za-z0-9.'’-]+\s+){0,7}(?:street|st|avenue|ave|road|rd|boulevard|blvd|place|pl|drive|dr|lane|ln|broadway)\b[^·|]{0,40}/i;

function localityOf(text: string): string | undefined {
  if (/\bjersey city\b/i.test(text)) return 'Jersey City';
  if (/\bhoboken\b/i.test(text)) return 'Hoboken';
  if (/\bnew jersey\b/i.test(text)) return 'New Jersey';
  if (/\bconnecticut\b/i.test(text)) return 'Connecticut';
  if (/\bwestchester\b/i.test(text)) return 'Westchester';
  if (/\blong island\b/i.test(text)) return 'Long Island';
  if (/\bstaten island\b/i.test(text)) return 'Staten Island';
  if (/\b(?:the )?bronx\b/i.test(text)) return 'Bronx';
  if (/\b(?:queens|astoria|long island city)\b/i.test(text)) return 'Queens';
  if (/\bbrooklyn\b/i.test(text)) return 'Brooklyn';
  if (/\b(?:manhattan|new york city|nyc|new york,?\s+ny)\b/i.test(text)) return 'New York City';
  return undefined;
}

function locationOf(lines: string[], title: string): { locationName?: string; address?: string } {
  const cleanLocationName = (value: string) => value.replace(/^(?:at|location:)\s*/i, '').trim();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const address = ADDRESS.exec(line)?.[0]?.replace(/[.,;:\s]+$/, '').trim();
    if (!address) continue;
    const before = cleanLocationName(line.slice(0, line.toLowerCase().indexOf(address.toLowerCase())).replace(/[\s,:|·–—-]+$/, ''));
    const previous = cleanLocationName(lines[i - 1] ?? '');
    const locationName = before && meaningfulLine(before, '2026-01-01')
      ? before
      : previous && previous !== title && meaningfulLine(previous, '2026-01-01')
        ? previous
        : undefined;
    return { locationName, address };
  }
  const at = lines.map((line) => /^(?:at|location:)\s+(.{3,80})$/i.exec(line)?.[1]?.trim()).find(Boolean);
  return at ? { locationName: at } : {};
}

export function roundupEvents(raw: string, today: string): FoundEvent[] {
  const posts = postsFrom(raw);
  const events: FoundEvent[] = [];
  const seen = new Set<string>();
  for (const post of posts) {
    if (!post.link || !post.content?.rendered) continue;
    for (const section of post.content.rendered.split(/<hr\b[^>]*\/?>/i)) {
      const lines = htmlToLines(section);
      const dateLine = lines.find((line) => findDates(line, today).some((hit) => !NOT_AN_EVENT_DATE.test(line.slice(0, hit.index))));
      const hit = dateLine && findDates(dateLine, today).find((candidate) => !NOT_AN_EVENT_DATE.test(dateLine.slice(0, candidate.index)));
      const heading = plainText(/<h4\b[^>]*>([\s\S]*?)<\/h4>/i.exec(section)?.[1] ?? '').replace(/\s*\/?span>?$/i, '').trim();
      const title = heading || lines.find((line) => meaningfulLine(line, today));
      if (!hit || !title) continue;
      const text = lines.join(' · ').replace(/\s+/g, ' ').trim();
      const locality = localityOf(text);
      const key = `${hit.date}|${title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const times = parseTimes(text);
      const location = locationOf(lines, title);
      events.push({
        title: title.slice(0, 140),
        description: text.slice(0, 600),
        start: times.start ? `${hit.date}T${times.start}` : hit.date,
        end: times.end ? `${hit.date}T${times.end}` : undefined,
        locality,
        ...location,
        priceText: text,
        cancelled: CLOSED.test(`${title} ${text}`),
        ref: 'weekly roundup',
        pageUrl: post.link,
        url: post.link,
        pageNamesDance: true,
        kind: 'dance',
      });
    }
  }
  return events;
}

export const adapter: Adapter = {
  id: 'thisweekinswingnyc',
  async fetch(ctx: AdapterContext): Promise<FetchedDocument[]> {
    const source = settingsOf(ctx);
    const url = source.feedUrl ?? source.url;
    const requestUrl = !url.includes('/wp-json/') || /[?&]per_page=/.test(url) ? url : `${url}${url.includes('?') ? '&' : '?'}per_page=5`;
    const response = await ctx.fetcher.get(requestUrl, source.rateLimitSeconds);
    return [{ url: requestUrl, file: response.file, contentType: response.contentType, meta: {} }];
  },
  async normalize(docs: FetchedDocument[], ctx: AdapterContext): Promise<NormalizeResult> {
    const found = docs.flatMap((document) => roundupEvents(readFileSync(document.file, 'utf8'), ctx.today));
    return toCandidates(found, ctx, { structured: true, horizonDays: 120 });
  },
};
