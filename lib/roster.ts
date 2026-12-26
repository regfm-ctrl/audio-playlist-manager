import { sql } from '@/lib/db';

// The weekly presenter roster, read from the presenter portal's JSON feed.
// Set ROSTER_FEED_URL in Vercel to the full feed address including its private
// key (https://.../roster.php?key=...). The key is never stored in the code,
// shown on a page, or written to a log.
//
// Each week is saved the first time it is read (roster_snapshots) so a past
// day is always judged against the roster that applied, even if the feed later
// changes or drops that week.

export type RosterSlot = {
  id: string;
  date: string; // YYYY-MM-DD the show starts on
  start: string; // "HH:MM"
  end: string; // "HH:MM" ("00:00" = midnight)
  end_date: string;
  ends_next_day: boolean;
  show: string;
  presenters: string[];
  presenter_text: string;
  automated: boolean;
  studio: 'B' | 'L';
  highlighted: boolean;
  segment: string | null;
};

export type Roster = {
  week_start: string;
  week_end: string;
  title?: string;
  published_at?: string;
  updated_at?: string;
  slots: RosterSlot[];
};

export type RosterMatch = {
  slotId: string;
  show: string;
  presenter: string; // as the roster shows it, e.g. "Mark & Tim" or "Pre-recorded"
  automated: boolean;
  studio: 'Bairnsdale' | 'Lakes Entrance';
  highlighted: boolean;
  // When the show runs, so other systems can tell when it has finished ("12:00" to "15:00"; endDate is the day it ends on).
  date: string;
  start: string;
  end: string;
  endDate: string;
};

export function mondayOf(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const back = (dt.getUTCDay() + 6) % 7; // Monday = 0
  dt.setUTCDate(dt.getUTCDate() - back);
  return dt.toISOString().slice(0, 10);
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

async function ensureRosterTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS roster_snapshots (
      week_start DATE PRIMARY KEY,
      roster JSONB NOT NULL,
      fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

export function rosterConfigured(): boolean {
  return !!process.env.ROSTER_FEED_URL;
}

function normalise(json: any): Roster | null {
  const r = json?.roster;
  if (!r?.week_start || !Array.isArray(json?.slots)) return null;
  const slots: RosterSlot[] = json.slots
    .filter((s: any) => s && s.date && s.start && s.end && (s.studio === 'B' || s.studio === 'L'))
    .map((s: any) => ({
      id: String(s.id ?? `${s.date}-${s.start}`),
      date: s.date, start: s.start, end: s.end,
      end_date: s.end_date || s.date,
      ends_next_day: !!s.ends_next_day,
      show: String(s.show ?? ''),
      presenters: Array.isArray(s.presenters) ? s.presenters.map(String) : [],
      presenter_text: String(s.presenter_text ?? (Array.isArray(s.presenters) ? s.presenters.join(' & ') : '')),
      automated: !!s.automated,
      studio: s.studio,
      highlighted: !!s.highlighted,
      segment: s.segment ?? null,
    }));
  return { week_start: r.week_start, week_end: r.week_end, title: r.title, published_at: r.published_at, updated_at: r.updated_at, slots };
}

async function fetchFeed(week?: string): Promise<Roster | null> {
  const base = process.env.ROSTER_FEED_URL;
  if (!base) return null;
  const url = week ? `${base}${base.includes('?') ? '&' : '?'}week=${week}` : base;
  const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
  if (res.status === 404) return null; // no roster published for that week: not a failure
  if (!res.ok) throw new Error(`The roster feed answered ${res.status}`);
  return normalise(await res.json());
}

async function saveSnapshot(r: Roster) {
  await sql`
    INSERT INTO roster_snapshots (week_start, roster, fetched_at)
    VALUES (${r.week_start}, ${JSON.stringify(r)}::jsonb, NOW())
    ON CONFLICT (week_start) DO UPDATE SET roster = EXCLUDED.roster, fetched_at = NOW()
  `;
}

// The roster for the week starting on this Monday: from the feed while the
// week is current or coming (so late edits are picked up), otherwise from the
// copy saved while it was current.
export async function getRosterWeek(weekStart: string, nowDate: string): Promise<{ roster: Roster | null; error?: string }> {
  await ensureRosterTable();
  const stored = ((await sql`SELECT roster, fetched_at FROM roster_snapshots WHERE week_start = ${weekStart}`) as any[])[0];
  const weekIsPast = addDays(weekStart, 6) < nowDate;
  if (stored && weekIsPast) return { roster: stored.roster as Roster };
  if (stored && Date.now() - new Date(stored.fetched_at).getTime() < 5 * 60 * 1000) return { roster: stored.roster as Roster };
  try {
    // The feed with no week given is the current week; ask for others by their Monday.
    const current = mondayOf(nowDate);
    let r = await fetchFeed(weekStart === current ? undefined : weekStart);
    if (r && r.week_start !== weekStart) r = null; // the feed gave a different week than asked for
    if (r) { await saveSnapshot(r); return { roster: r }; }
    if (stored) return { roster: stored.roster as Roster, error: 'The roster feed has no roster for that week now, so the saved copy was used.' };
    return { roster: null, error: `No roster is published for the week of ${weekStart}, so presenter names are blank for it.` };
  } catch (err: any) {
    if (stored) return { roster: stored.roster as Roster, error: `${err?.message ?? 'Roster feed failed'}; the saved copy was used.` };
    return { roster: null, error: err?.message ?? 'Roster feed failed' };
  }
}

const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + (m || 0); };

// Everything needed to look up who was rostered on at any minute of a date.
export async function loadRosterForDate(date: string, nowDate: string): Promise<{ lookup: (minuteOfDay: number) => RosterMatch | null; available: boolean; weekStart: string; error?: string }> {
  if (!rosterConfigured()) return { lookup: () => null, available: false, weekStart: mondayOf(date), error: 'The roster feed is not set up (ROSTER_FEED_URL is missing).' };
  const weeks = Array.from(new Set([mondayOf(date), mondayOf(addDays(date, -1))]));
  const slots: RosterSlot[] = [];
  const errors: string[] = [];
  let got = 0;
  for (const w of weeks) {
    const { roster, error } = await getRosterWeek(w, nowDate);
    if (error) errors.push(error);
    if (roster) { got++; slots.push(...roster.slots); }
  }
  const prev = addDays(date, -1);
  const lookup = (minuteOfDay: number): RosterMatch | null => {
    for (const s of slots) {
      const startMin = toMin(s.start);
      const endMin = toMin(s.end);
      let inside = false;
      if (s.date === date) {
        // starts today; ends later today, or runs past midnight (then it covers the rest of today)
        inside = minuteOfDay >= startMin && (s.end_date !== s.date || s.ends_next_day ? true : minuteOfDay < endMin);
      } else if (s.date === prev && (s.end_date === date || s.ends_next_day)) {
        inside = minuteOfDay < endMin; // the early hours of the show that began yesterday
      }
      if (inside) {
        return {
          slotId: s.id, show: s.show, presenter: s.presenter_text, automated: s.automated,
          studio: s.studio === 'L' ? 'Lakes Entrance' : 'Bairnsdale', highlighted: s.highlighted,
          date: s.date, start: s.start, end: s.end, endDate: s.end_date,
        };
      }
    }
    return null;
  };
  return { lookup, available: got > 0, weekStart: mondayOf(date), error: errors.length ? errors.join(' ') : undefined };
}
