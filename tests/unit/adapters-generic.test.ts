/**
 * Golden tests for the generic adapters (JSON-LD, iCal, HTML lists). Fixtures are fictional pages
 * and feeds in ingest/fixtures/. Update the golden files after an intended change with:
 *   UPDATE_GOLDEN=1 npx vitest run tests/unit/adapters-generic.test.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eventSchema } from '../../src/lib/schemas';
import { adapter as htmllist, actName, dateBlocks, findDates, inferDate, meaningfulLine } from '../../ingest/adapters/htmllist';
import { adapter as ical, foundFromIcs, icsTimeToLocal, parseIcs, splitLocation } from '../../ingest/adapters/ical';
import { adapter as jsonld, eventNodes, jsonLdBlocks, sitemapLinks } from '../../ingest/adapters/jsonld';
import { adapter as thisWeekInSwingNyc, roundupEvents } from '../../ingest/adapters/thisweekinswingnyc';
import { collapse } from '../../ingest/lib/collapse';
import { displayActs, makeSummary, makeTitle } from '../../ingest/lib/describe';
import { findTimes } from '../../ingest/lib/times';
import { Registry, ROOT, normalizeAddress } from '../../ingest/lib/registry';
import { cleanVenueName, displayActOk, ensurePerformer, entityNameFromSource, findPlaceInText, findVenue, htmlToLines, isoToLocal, namesDance, performerNameOk, tidyTitleAct, titleActOk } from '../../ingest/lib/structured';
import type { Adapter, AdapterContext, FetchedDocument } from '../../ingest/lib/types';

const TODAY = '2026-10-03';
const FIX = join(ROOT, 'ingest', 'fixtures');
const real = Registry.load();

function fixtureRegistry() {
  return new Registry(
    // Fictional researched venues, as if they were files in src/content/venues/.
    new Map([
      ['example-lodge', { name: 'Example Lodge', aliases: [], address: '12 Fictional Ave', town: 'Huntington', county: 'Suffolk' as const, state: 'NY' }],
      ['sample-pub', { name: 'Sample Pub', aliases: ['Sample Pub Babylon'], address: '5 Pretend Lane', town: 'Babylon', county: 'Suffolk' as const, state: 'NY' }],
      ['sample-tavern', { name: 'Sample Tavern', aliases: [], address: '77 Pretend Rd', town: 'Bay Shore', county: 'Suffolk' as const, state: 'NY' }],
    ]),
    new Map([['dj-sample', { name: 'DJ Sample', type: 'dj' as const, aliases: [], genres: [] }]]),
    new Map(),
    new Map(),
    real.styles,
    new Map(),
    new Map(),
  );
}

function context(source: Record<string, unknown>, registry = fixtureRegistry()): AdapterContext {
  return {
    source: { id: 'test-source', name: 'Test source', url: 'https://example.test/', type: 'html', adapter: 'htmllist', cadence: 'weekly', enabled: true, attribution: 'Test', rateLimitSeconds: 3, lastStatus: 'never', ...source } as unknown as AdapterContext['source'],
    registry,
    fetcher: undefined as unknown as AdapterContext['fetcher'],
    today: TODAY,
    offline: true,
    log: () => {},
  };
}

const doc = (file: string, url: string): FetchedDocument => ({ url, file: join(FIX, file), contentType: 'text/html', meta: {} });

async function runGolden(name: string, a: Adapter, file: string, url: string, source: Record<string, unknown>) {
  const ctx = context(source);
  const result = await a.normalize([doc(file, url)], ctx);
  const drafts = collapse(result.candidates);
  const golden = join(FIX, `${name}.events.json`);
  const actual = JSON.stringify({ outOfArea: result.outOfArea, skipped: result.skipped, created: { venues: [...ctx.registry.created.venues], performers: [...ctx.registry.created.performers] }, drafts }, null, 2) + '\n';
  if (process.env.UPDATE_GOLDEN || !existsSync(golden)) writeFileSync(golden, actual);
  expect(actual).toBe(readFileSync(golden, 'utf8'));
  for (const d of drafts) expect(() => eventSchema.parse({ ...d.data, firstSeen: TODAY, lastSeen: TODAY })).not.toThrow();
  return { result, drafts, ctx };
}

describe('shared helpers', () => {
  it('converts feed times to New York local time', () => {
    expect(isoToLocal('2026-10-18T18:00:00Z')).toBe('2026-10-18T14:00');
    expect(isoToLocal('2026-12-18T18:00:00Z')).toBe('2026-12-18T13:00');
    expect(isoToLocal('2026-10-16T21:00:00-04:00')).toBe('2026-10-16T21:00');
    expect(isoToLocal('2026-10-31T19:30:00')).toBe('2026-10-31T19:30');
    expect(isoToLocal('2026-11-07')).toBe('2026-11-07');
    expect(isoToLocal('next Friday')).toBeUndefined();
  });

  describe('This Week in Swing NYC', () => {
    it('splits the weekly WordPress roundup into events and keeps only the configured NYC scope', async () => {
      const raw = readFileSync(join(FIX, 'thisweekinswingnyc.xml'), 'utf8');
      const found = roundupEvents(raw, '2026-12-05');
      expect(found.map((event) => event.title)).toEqual(['Sample Swing Social', 'Brooklyn Balboa Night', 'Across the River Swing']);
      expect(found[0]).toMatchObject({
        start: '2026-12-12T20:00',
        end: '2026-12-12T23:30',
        locationName: 'Sample Dance Studio',
        locality: 'New York City',
      });

      const ctx = context({
        adapter: 'thisweekinswingnyc',
        type: 'html',
        focus: 'dance',
        defaults: { town: 'New York City', danceStyles: ['lindy-hop'], category: 'social-dance' },
        additionalTowns: ['New York City', 'Brooklyn', 'Queens', 'Bronx', 'Staten Island'],
        allowUnresearchedVenueNames: true,
        preserveEventTitles: true,
      });
      const result = await thisWeekInSwingNyc.normalize([doc('thisweekinswingnyc.xml', 'https://thisweekinswingnyc.example/feed/')], ctx);
      expect(result.candidates.map((candidate) => candidate.title)).toEqual(['Sample Swing Social', 'Brooklyn Balboa Night']);
      expect(result.candidates[0]).toMatchObject({ town: 'New York City' });
      expect(result.candidates[0]?.confidence).toBeGreaterThanOrEqual(0.6);
      expect(result.candidates[0]?.summary).toContain('Sample Dance Studio');
      expect(result.outOfArea).toEqual([{ town: 'Hoboken', count: 1 }]);
    });
  });
  it('finds Long Island towns in free text, but not look-alikes in other states', () => {
    expect(findPlaceInText('Sample Pub, Babylon NY 9pm')?.name).toBe('Babylon');
    expect(findPlaceInText('Somewhere Tavern, Hoboken NJ')).toBeUndefined();
    expect(findPlaceInText('Live at the Huntington Moose Lodge')?.name).toBe('Huntington');
    expect(findPlaceInText('Woodbury, NJ - Elks Lodge')).toBeUndefined();
    expect(findPlaceInText('Dinner with Shirley and friends')).toBeUndefined();
  });
  it('names a venue or band from the source name', () => {
    expect(entityNameFromSource("Daisy's (Miller Place) - live music calendar")).toBe("Daisy's");
    expect(entityNameFromSource('The Pretend Band - shows')).toBe('The Pretend Band');
  });
  it('keeps line breaks at blocks and drops scripts, navigation and footers', () => {
    const lines = htmlToLines(readFileSync(join(FIX, 'htmllist-venue.html'), 'utf8'));
    expect(lines.join(' ')).not.toMatch(/tracking|specials|Pretend Lane/);
    expect(lines).toContain('Fri, Oct 9');
  });
});

describe('names and venues are checked before anything new is created', () => {
  it('only adds bands and DJs with clean names', () => {
    for (const bad of ['-10:30pmLive Music: 4 Shades of GreySaturday', 'Ann Wilson: The Voice of Heart & Tripsitter', 'AMH', 'John vs Paul — Matinee', 'Show No Mercy, Damage Inc., & Chaotica', 'Halloween Party w/ Hello Brooklyn', 'COLUMBUS DAY STREET FAIR & CARNIVAL'])
      expect(performerNameOk(bad), bad).toBe(false);
    for (const good of ['The Fictionals', 'Gene Casey & the Lone Sharks', 'DJ Sample', '4 Shades of Grey', '10 Cent Redemption', 'Smells Like Nirvana', 'Joe Sample & The Groove', 'Annabelle and Friends', 'Rose & Co'])
      expect(performerNameOk(good), good).toBe(true);
    // Two acts on one bill, or a theme night: title only.
    for (const bill of ['The Fictionals & Sample Band', 'Pretend Act and DJ Sample', 'Golden Era EDM']) expect(performerNameOk(bill), bill).toBe(false);
    expect(displayActOk('Ann Wilson: The Voice of Heart & Tripsitter')).toBe(true);
    expect(displayActOk('-10:30pmLive Music: RevivalFriday')).toBe(false);
  });
  it('keeps event wording, dates, abbreviations and repeats out of titles', async () => {
    for (const bad of ['Happy Hour with live music by Pretend Act', 'Grammy Nominated', 'Sat 11/ & Sample Band', 's-Giving', 'AMH', 'FDNY'])
      expect(titleActOk(bad), bad).toBe(false);
    expect(titleActOk('The Fictionals')).toBe(true);
    expect(tidyTitleAct('JEFF SAMPLE “Me and My Guitar')).toBe('JEFF SAMPLE');
    expect(tidyTitleAct('Pretend vs Act (Postponed from 9/27)')).toBe('Pretend vs Act');
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'music', defaults: { venueId: 'sample-pub' } });
    const r = toCandidates([{ title: 'Pretend Act', performers: ['Pretend Act', 'Pretend Act: Twenty Years Tour'], start: '2026-10-16T20:00', pageUrl: 'https://example.test/e' }], ctx, { structured: true });
    expect(r.candidates[0]!.title).toBe('Pretend Act at Sample Pub');
  });
  it('matches existing venues by name, alias or street address in the same town', () => {
    const reg = fixtureRegistry();
    expect(findVenue(reg, 'SAMPLE PUB', undefined, 'Babylon')).toBe('sample-pub');
    expect(findVenue(reg, 'Sample Pub Babylon', undefined, 'Babylon')).toBe('sample-pub');
    expect(findVenue(reg, 'The Pub on Pretend Lane', '5 Pretend Ln', 'Babylon')).toBe('sample-pub');
    expect(findVenue(reg, 'Sample Pub', undefined, 'Riverhead')).toBeUndefined();
    expect(findVenue(reg, 'Somewhere New', undefined, 'Babylon')).toBeUndefined();
    // "Pk" is short for "Park" in addresses ("2075 Deer Pk Ave").
    expect(normalizeAddress('2075 Deer Pk Ave')).toBe(normalizeAddress('2075 Deer Park Avenue'));
    // "WCS" is West Coast Swing on a dance teacher's calendar, but often the band Worst Case
    // Scenario on bar and band calendars, so it only counts on dance calendars.
    expect(namesDance('Lourdes: Advanced WCS *must RSVP', true, true)).toBe(true);
    expect(namesDance('WCS Unplugged', false, false)).toBe(false);
    expect(namesDance('Pottery for adults')).toBe(false);
    // The same goes for dance styles: "WCS" on a bar calendar is not tagged West Coast Swing.
    expect(real.matchStyles('WCS Unplugged at The Snug', { abbreviations: false })).toEqual([]);
    expect(real.matchStyles('Advanced WCS class')).toEqual(['west-coast-swing']);
    expect(real.matchStyles('West Coast Swing social', { abbreviations: false })).toEqual(['west-coast-swing']);
    // Leftover HTML (class="dialog") on a band page is not a class.
    expect(namesDance('Sand City South share-dialog class="dialog dialog-share"')).toBe(false);
  });
  it('shows each act once in titles', () => {
    expect(displayActs(['The ’90s Band live', "The 90's Band"])).toEqual(['The ’90s Band']);
    expect(displayActs(['Chelsea Takami', 'Chelsea'])).toEqual(['Chelsea Takami']);
    expect(displayActs(['Oktoberfest with die Spitzbuam'], 'Oktoberfest')).toEqual(['die Spitzbuam']);
    expect(displayActs(['The Fictionals', 'Sample Band'])).toEqual(['The Fictionals', 'Sample Band']);
  });
  it('reads "Midnight Roma" as a band, not a midnight start', () => {
    expect(findTimes('Midnight Roma 7-10pm').map((t) => t.start)).not.toContain('00:00');
    expect(findTimes('Dancing until midnight').map((t) => t.start)).toContain('00:00');
    expect(findTimes('Live at the High Noon Saloon').map((t) => t.start)).toEqual([]);
  });
  it('still reads "Noon To 4 PM" as starting at noon, in any letter case', async () => {
    const { parseTimes } = await import('../../ingest/lib/times');
    for (const text of ['SAT OCT 10 NOON TO 4PM Harvest Fest', 'Sunday Noon To 4 PM', 'Noon Til 5pm on the lawn', 'Fall Fest, Noon - 4 PM']) {
      expect(parseTimes(text).start, text).toBe('12:00');
    }
  });
  it('never uses a weekday with a year or a time as a title', () => {
    expect(meaningfulLine('Fri 2026', TODAY)).toBe(false);
    expect(meaningfulLine('Sat 8:00 PM', TODAY)).toBe(false);
    expect(meaningfulLine('Rich Mahogany', TODAY)).toBe(true);
  });
  it('cleans venue names without cutting real words', () => {
    expect(cleanVenueName('Six Harbors Brewing Company')).toBe('Six Harbors Brewing Company');
    expect(cleanVenueName('First and South (Greenport NY)')).toBe('First and South');
    expect(cleanVenueName('Sample Pub, NY')).toBe('Sample Pub');
    expect(cleanVenueName('Montauk, NY')).toBeUndefined();
  });
  it('checks abbreviations before tidying a name (FDNY is not a band)', () => {
    const reg = fixtureRegistry();
    expect(ensurePerformer(reg, 'FDNY', 'Test')).toBeUndefined();
    expect([...reg.created.performers]).toEqual([]);
  });
  it('never invents a venue without a street address', async () => {
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'music' });
    const { toCandidates } = await import('../../ingest/lib/structured');
    const r = toCandidates([{ title: 'The Fictionals', description: 'Live band.', start: '2026-10-20T20:00', locationName: 'New Place', locality: 'Babylon', pageUrl: 'https://example.test/e' }], ctx, { structured: true });
    expect(r.candidates).toHaveLength(0);
    expect(r.skipped).toEqual([{ reason: 'venue not researched yet', ref: 'listing 2026-10-20 New Place (Babylon)' }]);
    expect([...ctx.registry.created.venues]).toEqual([]);
  });
  it('finds a researched venue named after the town and time, but only in that town', async () => {
    const ctx = context({ focus: 'music', defaults: { performerIds: ['dj-sample'] } });
    const { toCandidates } = await import('../../ingest/lib/structured');
    const gig = (description: string, start: string) => ({ title: description.split(' · ')[0]!, description, start, locationName: description.split(',')[0], pageUrl: 'https://example.test/e' });
    const r = toCandidates([gig('Babylon, NY · 8:00 PM · Sample Pub · BUY TICKETS', '2026-10-20T20:00'), gig('Huntington, NY · 8:00 PM · Sample Pub', '2026-10-21T20:00')], ctx, { structured: false });
    expect(r.candidates.map((c) => [c.date, c.venueId])).toEqual([['2026-10-20', 'sample-pub']]);
    expect(r.skipped).toEqual([{ reason: 'venue not researched yet', ref: 'listing 2026-10-21 venue not named (Huntington)' }]);
  });
  it('does not call "world-class musicians" a dance class', async () => {
    const ctx = context({ adapter: 'ical', type: 'ical', focus: 'music', defaults: { venueId: 'sample-pub' } });
    const { toCandidates } = await import('../../ingest/lib/structured');
    const found = (description: string, start: string) => ({ title: 'The Fictionals', description, start, pageUrl: 'https://example.test/e' });
    const r = toCandidates([found('A live show with world-class musicians. A class act!', '2026-10-16T20:00'), found('Line dance lessons at 7, band at 8.', '2026-10-17T19:00')], ctx, { structured: true });
    expect(r.candidates.map((c) => c.category)).toEqual(['live-music', 'class-lesson']);
  });
  it('fixes feeds whose times are 4 or 5 hours early, and holds morning start times for review', async () => {
    const { toCandidates, fixShiftedClock } = await import('../../ingest/lib/structured');
    const shifted = { title: 'The Fictionals', description: 'Live from 8:30 PM to 11 PM.', start: '2026-10-16T16:30', end: '2026-10-16T19:00', pageUrl: 'https://example.test/e' };
    expect(fixShiftedClock(shifted)).toMatchObject({ start: '2026-10-16T20:30', end: '2026-10-16T23:00' });
    expect(fixShiftedClock({ ...shifted, description: 'Doors at 6:30 PM.' }).start).toBe('2026-10-16T16:30');
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'music', defaults: { venueId: 'sample-pub' } });
    const r = toCandidates([{ title: 'The Fictionals', start: '2026-10-16T06:30', pageUrl: 'https://example.test/e' }], ctx, { structured: true });
    expect(r.candidates[0]!.reviewNotes).toContain('Start time looks wrong (6:30 in the morning). Check the source.');
  });
  it('skips fairs, markets and sports even when an aggregator filter matches "music"', async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'music', include: 'music', defaults: { venueId: 'sample-pub' } });
    const r = toCandidates([{ title: 'Pretend Farmer’s Market', description: 'Live music all morning.', start: '2026-10-16T09:00', pageUrl: 'https://example.test/e' }], ctx, { structured: true });
    expect(r.candidates).toHaveLength(0);
    expect(r.skipped[0]!.reason).toBe('not a dance or live-music listing');
  });
});

describe('JSON-LD adapter', () => {
  it('reads every Event node and skips broken blocks', () => {
    const nodes = eventNodes(jsonLdBlocks(readFileSync(join(FIX, 'jsonld-sample.html'), 'utf8')));
    expect(nodes.map((n) => n.name)).toHaveLength(5);
  });
  it('reads sitemaps newest first', () => {
    const xml = '<urlset><url><loc>https://x.test/event-details/a</loc><lastmod>2026-01-01</lastmod></url><url><loc>https://x.test/event-details/b</loc><lastmod>2026-09-01</lastmod></url></urlset>';
    expect(sitemapLinks(xml)).toEqual(['https://x.test/event-details/b', 'https://x.test/event-details/a']);
  });
  it('matches the golden events', async () => {
    const { result, drafts, ctx } = await runGolden('jsonld-sample', jsonld, 'jsonld-sample.html', 'https://example-bar.example/events/', { adapter: 'jsonld', type: 'jsonld', focus: 'music' });
    expect(result.outOfArea).toEqual([{ town: 'Hoboken', count: 1 }]);
    expect(result.skipped.map((s) => s.reason)).toContain('cancelled by the source');
    expect([...ctx.registry.created.venues]).toEqual(['example-bar-and-grill-babylon']);
    const rock = drafts.find((d) => d.data.town === 'Babylon')!.data;
    expect(rock).toMatchObject({ category: 'live-music', start: '2026-10-16T21:00', price: 10, venueId: 'example-bar-and-grill-babylon' });
    expect(rock.performerIds).toEqual(['the-example-rockers']);
    const wcs = drafts.find((d) => d.data.venueId === 'example-lodge')!.data;
    expect(wcs).toMatchObject({ category: 'lesson-party', isFree: true, danceStyles: ['west-coast-swing'], start: '2026-10-31T19:30' });
    expect(wcs.title).toMatch(/^Halloween/);
  });
});

describe('iCal adapter', () => {
  const raw = readFileSync(join(FIX, 'ical-sample.ics'), 'utf8');
  it('unfolds lines, unescapes text and skips alarms', () => {
    const events = parseIcs(raw);
    expect(events).toHaveLength(7);
    expect(events[0]!.get('DESCRIPTION')![0]!.value).toContain('$15 at the door');
    expect(events[0]!.get('ACTION')).toBeUndefined();
  });
  it('converts UTC, time zones and all-day dates', () => {
    expect(icsTimeToLocal('20261018T180000Z', {})).toBe('2026-10-18T14:00');
    expect(icsTimeToLocal('20261006T193000', { TZID: 'America/New_York' })).toBe('2026-10-06T19:30');
    expect(icsTimeToLocal('20261006T193000', { TZID: 'America/Chicago' })).toBe('2026-10-06T20:30');
    // TZID=UTC from WordPress sites left on UTC means the clock time the venue typed.
    expect(icsTimeToLocal('20261009T160000', { TZID: 'UTC' })).toBe('2026-10-09T16:00');
    const placeholder = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;TZID=UTC:20261101T000000\r\nDTEND;TZID=UTC:20261101T000000\r\nSUMMARY:The Fictionals\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    expect(foundFromIcs(placeholder, 'https://example.test/feed.ics', TODAY).map((f) => [f.start, f.end])).toEqual([['2026-11-01', undefined]]);
    expect(icsTimeToLocal('20261107', { VALUE: 'DATE' })).toBe('2026-11-07');
  });
  it('splits a location into name, street and town', () => {
    expect(splitLocation('Example Lodge, 12 Fictional Ave, Huntington, NY 11743')).toEqual({ locationName: 'Example Lodge', address: '12 Fictional Ave', locality: 'Huntington' });
    expect(splitLocation('Studio Q, 5 Test Blvd, Astoria, NY 11102').locality).toBe('Astoria');
  });
  it('expands repeat rules, drops skipped dates and uses moved dates', () => {
    const found = foundFromIcs(raw, 'https://example-lodge.example/feed.ics', TODAY);
    const swing = found.filter((f) => /Tuesday East Coast Swing/.test(f.title)).map((f) => f.start);
    expect(swing).toEqual(['2026-10-06T19:30', '2026-10-20T19:30', '2026-11-03T19:30']);
    expect(found.find((f) => /Halloween/.test(f.title))?.start).toBe('2026-10-27T20:00');
    expect(found.find((f) => /boot camp/.test(f.title))?.notes?.[0]).toMatch(/not supported/);
  });
  it('matches the golden events', async () => {
    const { result, drafts } = await runGolden('ical-sample', ical, 'ical-sample.ics', 'https://example-lodge.example/feed.ics', { adapter: 'ical', type: 'ical', focus: 'dance' });
    expect(result.outOfArea).toEqual([{ town: 'Astoria', count: 1 }]);
    const tuesday = drafts.find((d) => d.data.venueId === 'example-lodge' && d.data.category === 'lesson-party');
    expect(tuesday?.data).toMatchObject({ danceStyles: ['east-coast-swing'], lessonTime: '19:30', price: 15, start: '2026-10-06T19:30' });
    expect(tuesday?.data.recurrence?.rrule).toBeDefined();
    expect(drafts.find((d) => d.data.town === 'Smithtown')?.data.start).toBe('2026-10-18T14:00');
    // "Sample Hall, Riverhead, NY" has no street address and is not a known venue: skipped, never invented.
    expect(result.skipped.filter((s) => s.reason === 'venue not researched yet').map((s) => s.ref).sort()).toEqual([
      'calendar feed 2026-10-05 Sample Hall (Riverhead)',
      'calendar feed 2026-11-07 Sample Hall (Riverhead)',
    ]);
    expect(drafts.some((d) => d.data.town === 'Riverhead')).toBe(false);
  });
});

describe('HTML list adapter', () => {
  it('reads dates in many shapes and guesses the year', () => {
    expect(findDates('Fri, Oct 9 and Friday, October 23, 2026', TODAY).map((h) => h.date)).toEqual(['2026-10-09', '2026-10-23']);
    expect(findDates('Sat 10/24 8pm', TODAY).map((h) => h.date)).toEqual(['2026-10-24']);
    expect(findDates('Call 10/24 for tickets', TODAY)).toEqual([]);
    expect(findDates('Jan 9', TODAY).map((h) => h.date)).toEqual(['2027-01-09']);
    expect(inferDate({ mo: 2, d: 30 }, TODAY)).toBeUndefined();
  });
  it('keeps one listing when the same date appears twice in a row', () => {
    const blocks = dateBlocks(['Oct 2', '6:00 PM HAPPY HOUR BAND: ONE NITE BAND', 'Friday, October 2, 2026 6:00 PM 10:00 PM'], '2026-10-01');
    expect(blocks).toHaveLength(1);
  });
  it('finds the act in a venue listing', () => {
    expect(actName('Happy Hour Band: The Fictionals · 6-10pm')).toBe('The Fictionals');
    expect(actName('Trivia Night 8pm')).toBeUndefined();
    expect(actName('Live music 9pm')).toBeUndefined();
    expect(actName('Read more')).toBeUndefined();
    expect(actName('Tuesday')).toBeUndefined();
    expect(actName('Start date')).toBeUndefined();
    expect(actName('Miles To Go Presents')).toBeUndefined();
  });
  it('skips button labels, lone times and calendar cells when naming a listing', () => {
    expect(meaningfulLine('Read more', TODAY)).toBe(false);
    expect(meaningfulLine('Book', TODAY)).toBe(false);
    expect(meaningfulLine('9:00 PM / 21:00', TODAY)).toBe(false);
    expect(meaningfulLine('0 events on Saturday October 3 2026', TODAY)).toBe(false);
    expect(meaningfulLine('Live Music: 4 Shades of Fiction', TODAY)).toBe(true);
    const lines = ['Sat, Oct 10', 'Book', 'Sun, Oct 11', 'Read more', '07:00 PM - 10:00 PM', 'Live Music: The Fictionals'];
    expect(dateBlocks(lines, TODAY).map((b) => b.lines.find((l) => meaningfulLine(l, TODAY)))).toEqual([undefined, 'Live Music: The Fictionals']);
  });
  it('reads Squarespace event lists from their markup', async () => {
    const { drafts, ctx } = await runGolden('htmllist-squarespace', htmllist, 'htmllist-squarespace.html', 'https://sample-tavern.example/music', {
      name: 'Sample Tavern (Bay Shore) - music calendar',
      focus: 'music',
      defaults: { venueId: 'sample-tavern', town: 'Bay Shore' },
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.data).toMatchObject({ start: '2026-10-16T21:00', venueId: 'sample-tavern', performerIds: ['the-fictionals'], infoUrl: 'https://sample-tavern.example/music/2026/10/16/the-fictionals' });
    expect([...ctx.registry.created.venues]).toEqual([]);
  });
  it("matches the golden events for a venue's own page", async () => {
    const { drafts, ctx, result } = await runGolden('htmllist-venue', htmllist, 'htmllist-venue.html', 'https://sample-pub.example/music', {
      name: 'Sample Pub (Babylon) - live music',
      focus: 'music',
      defaults: { venueId: 'sample-pub', town: 'Babylon' },
    });
    expect([...ctx.registry.created.venues]).toEqual([]);
    expect(drafts.every((d) => d.data.venueId === 'sample-pub')).toBe(true);
    expect(result.skipped.map((s) => s.reason)).toContain('not a dance or live-music listing');
    expect(drafts.map((d) => d.data.start).sort()).toEqual(['2026-10-09T18:00', '2026-10-10T21:00', '2026-10-23T21:00']);
    expect(drafts.find((d) => d.data.start === '2026-10-10T21:00')?.data.performerIds).toEqual(['dj-sample']);
  });
  it('keeps text from neighbouring elements apart (no glued band names)', async () => {
    const { drafts, ctx } = await runGolden('htmllist-glued', htmllist, 'htmllist-glued.html', 'https://sample-pub.example/calendar', {
      name: 'Sample Pub (Babylon) - live music',
      focus: 'music',
      defaults: { venueId: 'sample-pub', town: 'Babylon' },
    });
    const names = [...ctx.registry.performers.values()].map((p) => p.name);
    for (const n of names) expect(n).not.toMatch(/\d(am|pm)|[a-z](Saturday|Sunday)|^-|Live Music/);
    expect([...ctx.registry.created.performers].sort()).toEqual(['revival-fictional']);
    // A day name printed right after the act could belong to the act ("Taking Back Sunday"), so that act is not named at all.
    const oct9 = drafts.find((d) => d.data.start === '2026-10-09T19:30')!.data;
    expect(oct9.performerIds).toEqual([]);
    expect(oct9.title).not.toMatch(/Saturday|pm/);
    const oct16 = drafts.find((d) => d.data.start === '2026-10-16T21:00')!.data;
    // Two acts joined with a colon: shown in the title, not added as a band.
    expect(oct16.title).toContain('Ann Example: The Voice of Fiction & Pretendsitter');
    expect(oct16.performerIds).toEqual([]);
    expect(drafts.find((d) => d.data.start === '2026-10-17T14:00')?.data.performerIds).toEqual([]);
  });
  it('reads SpotApps calendar cards (date and time from the card, name from its heading)', async () => {
    const { drafts, ctx } = await runGolden('htmllist-spotapps', htmllist, 'htmllist-spotapps.html', 'https://sample-tavern.example/events', {
      name: 'Sample Tavern (Bay Shore) - events',
      focus: 'music',
      defaults: { venueId: 'sample-tavern', town: 'Bay Shore' },
    });
    expect(drafts.map((d) => d.data.start).sort()).toEqual(['2026-10-04T18:00', '2026-10-09T19:00', '2026-10-17T19:30']);
    expect(drafts.find((d) => d.data.start === '2026-10-09T19:00')?.data).toMatchObject({ end: '2026-10-09T22:00', performerIds: ['the-fictionals'] });
    expect(drafts.find((d) => d.data.start === '2026-10-17T19:30')?.data.performerIds).toEqual(['midnight-fiction']);
    expect([...ctx.registry.created.performers].sort()).toEqual(['midnight-fiction', 'the-fictionals']);
  });
  it("matches the golden events for a band's own page", async () => {
    const { drafts, result } = await runGolden('htmllist-band', htmllist, 'htmllist-band.html', 'https://pretend-band.example/shows', {
      name: 'The Pretend Band - shows',
      focus: 'music',
      defaults: { performerIds: ['the-pretend-band'] },
    });
    expect(result.outOfArea).toEqual([{ town: 'town not stated', count: 1 }]);
    expect(drafts.map((d) => d.data.town).sort()).toEqual(['Babylon', 'Huntington']);
    expect(drafts.find((d) => d.data.town === 'Babylon')?.data.venueId).toBe('sample-pub');
    expect(result.skipped.map((s) => s.reason)).toContain('venue not researched yet');
    expect(drafts.every((d) => d.data.performerIds?.includes('the-pretend-band'))).toBe(true);
    expect(drafts.find((d) => d.data.town === 'Huntington')?.data).toMatchObject({ venueId: 'example-lodge', start: '2026-10-24T20:00', end: '2026-10-24T23:00' });
  });
  it('keeps only dances from a lodge calendar that lists everything (no deadlines, parades or old posts)', async () => {
    const { drafts, result } = await runGolden('htmllist-lodge', htmllist, 'htmllist-lodge.html', 'https://example-lodge.example/events', {
      name: 'Example Lodge - events',
      focus: 'dance',
      defaults: { venueId: 'example-lodge', town: 'Huntington' },
    });
    expect(drafts.map((d) => d.data.start).sort()).toEqual(['2026-10-08T18:15', '2026-10-17T19:00', '2026-10-30T19:30']);
    // Hockey night and bunco name no dance; the parade is in Manhattan.
    expect(result.skipped.filter((s) => s.reason === 'no dance named in the listing')).toHaveLength(2);
    expect(result.outOfArea).toEqual([{ town: 'outside Nassau and Suffolk', count: 1 }]);
    // "RSVP by Oct 10", "through Dec 10", "no class on Nov 26", "posted on Oct 2", "offer expires 10/31" and
    // "December 18 - Saturday" (a Friday this year) never become listings.
    for (const day of ['2026-10-10', '2026-12-10', '2026-11-26', '2026-10-02', '2026-10-31', '2026-12-18']) expect(drafts.some((d) => d.dates.includes(day)), day).toBe(false);
    expect(drafts.find((d) => d.data.start === '2026-10-08T18:15')?.data).toMatchObject({ category: 'class-lesson', danceStyles: ['line-dancing'], end: '2026-10-08T19:45' });
  });
  it('reads hand-made lists split by rule lines, with the place from each "Location:" line', async () => {
    const { drafts, ctx } = await runGolden('htmllist-sections', htmllist, 'htmllist-sections.html', 'https://swing-list.example/long-island', { name: 'Swing list', focus: 'dance' });
    expect(drafts.flatMap((d) => d.dates).sort()).toEqual(['2026-10-06', '2026-10-10', '2026-10-21', '2026-11-14', '2026-12-12']);
    expect(drafts.find((d) => d.dates.includes('2026-10-06'))?.data).toMatchObject({ venueId: 'example-lodge', category: 'lesson-party' });
    expect(drafts.find((d) => d.dates.includes('2026-10-10'))?.data.venueId).toBe('sample-pub');
    expect([...ctx.registry.created.venues]).toEqual(['the-pretend-hall-huntington']);
  });
  it('reads WordPress event posts: the real title, the first real date in the text', async () => {
    const { drafts, result } = await runGolden('wordpress-events', htmllist, 'wordpress-events.json', 'https://example-lodge.example/wp-json/wp/v2/event?per_page=100', {
      name: 'Example Lodge - events',
      focus: 'dance',
      feedUrl: 'https://example-lodge.example/wp-json/wp/v2/event',
      defaults: { venueId: 'example-lodge' },
    });
    // "No dance class on Oct 19" and "every Wednesday" have no event day; the heritage night names no dance.
    expect(result.found).toBe(3);
    expect(drafts.map((d) => [d.data.start, d.data.end, d.data.category])).toEqual([
      ['2026-10-24T18:30', '2026-10-24T22:30', 'social-dance'],
      ['2026-11-06T19:00', '2026-11-06T22:30', 'lesson-party'],
    ]);
    expect(drafts.every((d) => d.data.sourceUrl.startsWith('https://example-lodge.example/event/'))).toBe(true);
  });
});

describe("the listing's own words decide what it is", () => {
  const listing = (title: string, description = '', extra: Record<string, unknown> = {}) => ({ title, description, start: '2026-10-16T20:00', pageUrl: 'https://example.test/e', ...extra });
  it('drops listings on everything-calendars that name no music or dancing, even with "Halloween music"', async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'ical', type: 'ical', focus: 'music' });
    const r = toCandidates(
      [
        listing('Pretendfest', 'Haunted walk, face painting and Halloween music.', { locationName: 'Sample Pub', locality: 'Babylon' }),
        listing('The Fictionals', 'Live band on the patio.', { locationName: 'Sample Pub', locality: 'Babylon', start: '2026-10-17T20:00' }),
        listing('Pretend World Tour 2026', '', { locationName: 'Sample Pub', locality: 'Babylon', start: '2026-10-18T20:00', kind: 'music' }),
      ],
      ctx,
      { structured: true },
    );
    expect(r.skipped.map((s) => s.reason)).toEqual(['no live music or dancing named in the listing']);
    expect(r.candidates.map((c) => c.date)).toEqual(['2026-10-17', '2026-10-18']);
  });
  it('skips karaoke, bingo, film and no-music happy hours on every calendar, even misspelled', async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'ical', type: 'ical', focus: 'music', include: 'music|rock|jazz', defaults: { venueId: 'sample-pub' } });
    const r = toCandidates(
      [
        listing('Sample Singer Karoake', 'Sing along with live music.'),
        listing('Kara Okee Night', 'Music all night.', { start: '2026-10-17T20:00' }),
        listing('Pretend Horror Picture Show', 'A rock musical film.', { start: '2026-10-18T20:00' }),
        listing('Honky Tonk Happy Hour', 'Drink specials 3-7 PM.', { start: '2026-10-19T15:00' }),
        listing('Happy Hour Band: The Fictionals', 'Live music 6-10 PM.', { start: '2026-10-20T18:00' }),
        listing('Pretend City Brunch', 'Nashville style breakfast every Sunday.', { start: '2026-10-21T12:00' }),
        listing('Prime Rib Night', 'Dinner special while supplies last.', { start: '2026-10-22T17:00' }),
        listing('Jazz Brunch', 'With the Sample Trio.', { start: '2026-10-23T12:00' }),
      ],
      ctx,
      { structured: true },
    );
    expect(r.candidates.map((c) => c.date)).toEqual(['2026-10-20', '2026-10-23']);
  });
  it('lists music on a dance-focused town calendar as music, not as a dance', async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'dance' });
    const r = toCandidates([listing('Oktoberfest', 'German food and live accordion music.', { locationName: 'Sample Pub', locality: 'Babylon' })], ctx, { structured: true });
    expect(r.candidates[0]).toMatchObject({ category: 'live-music', title: 'Oktoberfest live music at Sample Pub' });
  });
  it('puts a listing at the sister location its text names (one feed, two locations)', async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const reg = fixtureRegistry();
    reg.venues.set('sample-pub-bay-shore', { name: 'Sample Pub (Bay Shore)', aliases: ['Sample Pub Bay Shore'], address: '9 Pretend Ave', town: 'Bay Shore', county: 'Suffolk' as const, state: 'NY' });
    const ctx = context({ adapter: 'ical', type: 'ical', focus: 'music', defaults: { venueId: 'sample-pub' } }, reg);
    const r = toCandidates([listing('The Fictionals', 'Live at Sample Pub Bay Shore at 8.'), listing('Midnight Fiction', 'Live band.', { start: '2026-10-17T20:00' })], ctx, { structured: true });
    expect(r.candidates.map((c) => c.venueId)).toEqual(['sample-pub-bay-shore', 'sample-pub']);
    // A different business named in passing does not move the listing.
    const r2 = toCandidates([listing('The Fictionals', 'Live band, as seen at Sample Tavern.')], context({ adapter: 'ical', type: 'ical', focus: 'music', defaults: { venueId: 'sample-pub' } }), { structured: true });
    expect(r2.candidates[0]!.venueId).toBe('sample-pub');
  });
  it('knows band names that sound like places, and strips tour names from titles', async () => {
    const { tidyTitleAct } = await import('../../ingest/lib/structured');
    const { toCandidates } = await import('../../ingest/lib/structured');
    const ctx = context({ adapter: 'jsonld', type: 'jsonld', focus: 'music', defaults: { venueId: 'sample-pub' } });
    expect(toCandidates([listing('Manhattan Pretend Transfer tribute', 'A tribute band.')], ctx, { structured: true }).candidates).toHaveLength(1);
    expect(tidyTitleAct('Pretend-Band World Tour 2026')).toBe('Pretend-Band');
    expect(tidyTitleAct('Sample Singer: Speed of Pretend Tour 2026')).toBe('Sample Singer');
    expect(tidyTitleAct('The Pretend Tour Band')).toBe('The Pretend Tour Band');
  });
  it('reads MusicEvent and DanceEvent types from the page data', async () => {
    const { foundFromNode } = await import('../../ingest/adapters/jsonld');
    expect(foundFromNode({ '@type': 'MusicEvent', name: 'Pretend Act', startDate: '2026-10-10T20:00' }, 'https://example.test/')?.kind).toBe('music');
    expect(foundFromNode({ '@type': ['Event', 'DanceEvent'], name: 'Pretend Social', startDate: '2026-10-10T20:00' }, 'https://example.test/')?.kind).toBe('dance');
  });
});

describe('who plays, where and when on venue, band and card pages', () => {
  const listing = (title: string, description = '', extra: Record<string, unknown> = {}) => ({ title, description, start: '2026-10-16T20:00', pageUrl: 'https://example.test/e', ...extra });
  it('reads card grids one card at a time, even when the date comes last', async () => {
    const { foundFromHtml } = await import('../../ingest/adapters/htmllist');
    const card = (venue: string, town: string, date: string) => `<a href="#"><div class="col"><div class="card shadow-sm"><div class="card-body"><p><strong>${venue}<br />${town}, NY</strong></p><p class="fs-6">${date}</p></div></div></div></a>`;
    const html = `<html><body><h1>Events</h1>${card('Sample Pub', 'Babylon', 'Sat, Oct 10th 2026')}${card('Example Lodge', 'Huntington', 'Fri, Oct 23rd 2026')}${card('Sample Tavern', 'Bay Shore', 'Sat, Oct 24th 2026')}</body></html>`;
    expect(foundFromHtml(html, 'https://pretend-band.example/', TODAY, 'band').map((f) => [f.start, f.locationName])).toEqual([
      ['2026-10-10', 'Sample Pub'],
      ['2026-10-23', 'Example Lodge'],
      ['2026-10-24', 'Sample Tavern'],
    ]);
  });
  it("names a side project listed on a band's own page instead of the band", async () => {
    const { toCandidates } = await import('../../ingest/lib/structured');
    const reg = fixtureRegistry();
    reg.performers.set('the-pretend-band', { name: 'The Pretend Band', type: 'band', aliases: [], genres: [] });
    const ctx = context({ name: 'The Pretend Band - shows', focus: 'music', defaults: { performerIds: ['the-pretend-band'] } }, reg);
    const at = { locationName: 'Sample Pub', locality: 'Babylon' };
    const r = toCandidates(
      [
        listing('Sample Pub, Babylon', 'Members of the band join friends.', { heading: 'The Fictional Traffic Band @ Sample Pub', ...at }),
        listing('Sample Pub, Babylon', 'Our usual show.', { heading: 'Pretend Band Live @ Sample Pub', ...at, start: '2026-10-17T20:00' }),
        listing('Sample Pub, Babylon', 'An afternoon of music.', { heading: 'Fund Raiser for the firemen at historic Sample Pub', ...at, start: '2026-10-18T20:00' }),
      ],
      ctx,
      { structured: false },
    );
    expect(r.candidates.map((c) => c.performerIds)).toEqual([['the-fictional-traffic-band'], ['the-pretend-band'], ['the-pretend-band']]);
    expect(r.candidates[0]!.title).toBe('The Fictional Traffic Band at Sample Pub');
  });
  it('finds the act, not the caterer, the word "live" or a festival name', () => {
    expect(actName('Pretend Halloween with musical guests Sample & Friends & food by Example Que')).toBe('Sample & Friends');
    expect(actName('Last Jam with food by Chef Example')).toBe('Last Jam');
    expect(actName('The Fictionals live')).toBe('The Fictionals');
    const reg = fixtureRegistry();
    reg.performers.set('pretend-stones-live', { name: 'Pretend Stones Live', type: 'band', aliases: [], genres: [] });
    expect(ensurePerformer(reg, actName('Pretend Stones Live')!, 'Test source')).toBe('pretend-stones-live');
    for (const bad of ['Sample Irishfest VI', 'Autumn Acoustics in the Garden']) expect(performerNameOk(bad), bad).toBe(false);
  });
  it('does not take a contest or raffle time as the start', async () => {
    const { parseTimes } = await import('../../ingest/lib/times');
    expect(parseTimes('Live accordion music, a mug holding contest in the bar at 8 p.m. and giveaways.').start).toBeUndefined();
    expect(parseTimes('Live accordion music at 8 p.m.').start).toBe('20:00');
  });
  it('ignores a placeholder price of 0 when the text names a cover charge', async () => {
    const { foundFromNode } = await import('../../ingest/adapters/jsonld');
    const node = { '@type': 'Event', name: 'Pretend Act', startDate: '2026-10-10', offers: { price: '0' }, description: 'Live music, $8 cover.' };
    expect(foundFromNode(node, 'https://example.test/')?.isFree).toBeUndefined();
    expect(foundFromNode({ ...node, description: 'Live music.' }, 'https://example.test/')?.isFree).toBe(true);
  });
});

describe('titles for bar, venue and band calendars (focus music)', () => {
  const base = { styles: [], djs: [], instructors: [], schedule: [], skillLevel: 'all-levels', facts: '', venueName: 'Patchogue Theatre' };
  it('names the act and place without promising dancing', () => {
    expect(makeTitle({ ...base, category: 'live-music', liveActs: ['Toad the Wet Sprocket'], focus: 'music' })).toBe('Toad the Wet Sprocket at Patchogue Theatre');
    expect(makeTitle({ ...base, category: 'live-music', liveActs: [], focus: 'music' })).toBe('Live music at Patchogue Theatre');
    expect(makeTitle({ ...base, category: 'live-music', liveActs: ['The Pretend Band'], theme: 'Halloween', focus: 'music' })).toBe('Halloween show with The Pretend Band at Patchogue Theatre');
    expect(makeTitle({ ...base, category: 'festival', liveActs: [], focus: 'music' })).toBe('Festival at Patchogue Theatre');
    expect(makeSummary({ ...base, category: 'live-music', liveActs: ['Toad the Wet Sprocket'], focus: 'music' })).toMatch(/^Live music by Toad the Wet Sprocket at Patchogue Theatre\. The dancing score/);
  });
  it('keeps dance wording for dance calendars', () => {
    expect(makeTitle({ ...base, category: 'live-music', liveActs: ['The Swing Kings'], styles: ['east-coast-swing'] })).toBe('East Coast Swing dance with live music by The Swing Kings at Patchogue Theatre');
    expect(makeTitle({ ...base, category: 'festival', liveActs: [] })).toBe('Dance festival at Patchogue Theatre');
  });
});
