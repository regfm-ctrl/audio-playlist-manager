import { sql } from '@/lib/db';
import { getValidAccessToken } from '@/lib/google-tokens';
import { melbourneWallTimeToUTC, parseBreakDay, parseBreakTime } from '@/lib/break-time';
import { BREAK_LOG_FOLDERS } from '@/lib/break-check-config';
import { loadRosterForDate, RosterMatch } from '@/lib/roster';
import {
  BREAK_RULES, BreakResult, BreakStatus, ExpectedBreak, ExtraPlay, ParsedLog, STUDIOS, Studio,
  evaluateBreaks, parseRadioBossLog,
} from '@/lib/break-log';

// Checks a day's sponsorship breaks against what the studios' RadioBOSS logs say
// really played, and keeps the answer so the report page (and later reports)
// can show it without re-reading Drive every time.

// How long before a break a new placement must have been added to be expected in it (RadioBOSS loads a
// break's playlist a few minutes ahead, and the files take a little while to reach the studios).
export const ADDED_BEFORE_BREAK_MINUTES = 15;

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export type LogInfo = {
  studio: Studio;
  found: boolean;
  fileName?: string;
  modifiedTime?: string;
  rows?: number;
  lastSec?: number | null;
  restarts?: { exitSec: number; startedSec: number | null }[];
  takeControlWithoutRelay?: { studio: Studio; sec: number }[];
  maxWaitDeletes?: number;
  error?: string;
};

export type BreakRow = BreakResult & { roster?: RosterMatch | null; studioMismatch?: boolean };

export type PresenterTotals = {
  presenter: string; // as rostered, e.g. "Mark & Tim"
  automated: boolean;
  breaks: number; // breaks that could be judged (not waiting, not no-log)
  played: number;
  offTime: number; // early or late
  missed: number;
  notHeard: number; // not on air + wrong playlist
};

export type BreakCheckPayload = {
  date: string;
  weekday: number;
  weekdayName: string;
  checkedAt: string;
  nowSec: number | null;
  logs: LogInfo[];
  onAirEvents: { studio: Studio; sec: number }[];
  breaks: BreakRow[];
  extras: ExtraPlay[];
  roster: { available: boolean; weekStart?: string; error?: string };
  presenters: PresenterTotals[];
  summary: Record<BreakStatus, number> & { total: number };
  rules: typeof BREAK_RULES;
};

export async function ensureBreakCheckTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS break_checks (
      check_date DATE PRIMARY KEY,
      result JSONB NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

// "Now" in Melbourne: today's date and seconds since midnight.
export function melbourneNow(d: Date = new Date()): { date: string; sec: number } {
  const parts: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Melbourne', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d)) parts[p.type] = p.value;
  const h = parts.hour === '24' ? 0 : parseInt(parts.hour, 10);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, sec: h * 3600 + parseInt(parts.minute, 10) * 60 + parseInt(parts.second, 10) };
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function isValidDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
}

// ---------- what the Traffic System scheduled ----------

function ymd(v: any): string | null {
  if (!v) return null;
  return String(v).split('T')[0];
}

function hhmmToMinutes(s: string | null | undefined, fallback: number): number {
  const m = String(s ?? '').match(/^(\d{1,2}):(\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : fallback;
}

// Every break that has at least one active sponsor placement for this date,
// with the spots that should be in it.
export async function getExpectedBreaks(date: string): Promise<ExpectedBreak[]> {
  const weekday = weekdayOf(date);
  const rows = (await sql`
    SELECT s.playlist_name, s.audio_file_name, s.created_at, c.sponsor_name, c.start_date, c.end_date, c.go_live_time, c.expiry_time
    FROM schedules s
    LEFT JOIN campaigns c ON c.id = s.campaign_id
    WHERE s.is_active = true
  `) as any[];

  const byMinute = new Map<number, ExpectedBreak>();
  for (const r of rows) {
    if (parseBreakDay(r.playlist_name) !== weekday) continue;
    const t = parseBreakTime(r.playlist_name);
    if (!t) continue;
    const minute = t.hour * 60 + t.minute;

    // A campaign only airs between its start (at go-live time) and its end (at expiry time).
    const start = ymd(r.start_date);
    const end = ymd(r.end_date);
    if (start && date < start) continue;
    if (start && date === start && minute < hhmmToMinutes(r.go_live_time, 6 * 60)) continue;
    if (end && date > end) continue;
    if (end && date === end && minute > hhmmToMinutes(r.expiry_time, 22 * 60)) continue;

    // A spot only counts for a break if it was already in the schedule shortly before that break aired.
    // Without this, something added at 2:30pm would show as "not heard" in every earlier break that day.
    if (r.created_at) {
      const [y, mo, d] = date.split('-').map(Number);
      const breakAt = melbourneWallTimeToUTC(y, mo, d, t.hour, t.minute).getTime();
      if (new Date(r.created_at).getTime() > breakAt - ADDED_BEFORE_BREAK_MINUTES * 60 * 1000) continue;
    }

    let b = byMinute.get(minute);
    if (!b) byMinute.set(minute, (b = { day: weekday, minuteOfDay: minute, spots: [] }));
    const file = String(r.audio_file_name || '');
    if (file && !b.spots.some((s) => s.file === file)) b.spots.push({ sponsor: r.sponsor_name || file, file });
  }
  return [...byMinute.values()].sort((a, b) => a.minuteOfDay - b.minuteOfDay);
}

// ---------- reading the logs from Drive ----------

async function readLog(token: string, studio: Studio, date: string): Promise<{ info: LogInfo; parsed: ParsedLog | null }> {
  const folder = BREAK_LOG_FOLDERS[studio];
  try {
    const q = `'${folder}' in parents and trashed = false and name contains '${date}'`;
    const listUrl = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({
      q, fields: 'files(id,name,modifiedTime,size)', pageSize: '20',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    const listRes = await fetch(listUrl, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!listRes.ok) {
      const why = listRes.status === 404 ? 'the log folder was not found' : listRes.status === 401 || listRes.status === 403 ? 'Google would not let the Traffic System open the log folder' : `Google answered ${listRes.status}`;
      return { info: { studio, found: false, error: `Could not read the ${studio} log folder: ${why}.` }, parsed: null };
    }
    const files = ((await listRes.json()).files || []) as { id: string; name: string; modifiedTime?: string }[];
    const match = files
      .filter((f) => f.name.includes(date) && /\.csv$/i.test(f.name))
      .sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0];
    if (!match) return { info: { studio, found: false }, parsed: null };

    const dl = await fetch(`https://www.googleapis.com/drive/v3/files/${match.id}?alt=media&supportsAllDrives=true`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
    });
    if (!dl.ok) return { info: { studio, found: false, fileName: match.name, error: `Found ${match.name} but could not download it (Google answered ${dl.status}).` }, parsed: null };
    const parsed = parseRadioBossLog(new Uint8Array(await dl.arrayBuffer()), studio);
    return {
      info: {
        studio, found: true, fileName: match.name, modifiedTime: match.modifiedTime,
        rows: parsed.rows, lastSec: parsed.lastSec, restarts: parsed.restarts,
        takeControlWithoutRelay: parsed.takeControlWithoutRelay, maxWaitDeletes: parsed.maxWaitDeletes.length,
      },
      parsed,
    };
  } catch (err: any) {
    return { info: { studio, found: false, error: `Could not read the ${studio} log: ${err?.message ?? 'unknown error'}.` }, parsed: null };
  }
}

// ---------- the check ----------

export async function runBreakCheck(date: string): Promise<BreakCheckPayload> {
  await ensureBreakCheckTable();
  const now = melbourneNow();
  const isToday = date === now.date;
  const isFuture = date > now.date;
  const weekday = weekdayOf(date);

  const token = await getValidAccessToken();
  const read = token
    ? await Promise.all(STUDIOS.map((s) => readLog(token, s, date)))
    : STUDIOS.map((s) => ({ info: { studio: s, found: false, error: 'Google Drive is not connected in the Traffic System.' } as LogInfo, parsed: null as ParsedLog | null }));

  const logs = read.map((r) => r.parsed).filter((p): p is ParsedLog => !!p);
  const expected = await getExpectedBreaks(date);
  const { results, extras, onAir } = evaluateBreaks({ weekday, expected, logs, nowSec: isToday ? now.sec : null, isFuture });

  // Who was rostered on for each break, and whether the studio matches.
  const rosterInfo = await loadRosterForDate(date, now.date).catch((e: any) => ({ lookup: () => null, available: false, weekStart: undefined as string | undefined, error: String(e?.message ?? e) }));
  const breaks: BreakRow[] = results.map((r) => {
    // Shows hand over a minute or two after the hour, so a break right on a changeover could belong to
    // either presenter. Prefer the one whose studio is actually on air (or played it).
    const wanted = r.playedStudio ?? r.onAirStudio;
    const here = rosterInfo.lookup(r.minuteOfDay);
    const before = r.minuteOfDay >= 5 ? rosterInfo.lookup(r.minuteOfDay - 5) : null;
    const m = here && here.studio === wanted ? here : before && before.studio === wanted ? before : here ?? before;
    const row: BreakRow = { ...r, roster: m };
    // No show is rostered at this time (e.g. before the first show of the morning): a break nobody
    // played isn't a miss. Only applies when the week's roster was actually read.
    if (!m && rosterInfo.available && ['missed', 'pending', 'no_log'].includes(r.status)) {
      row.status = 'not_rostered';
      row.note = 'No show is rostered at this time.';
    }
    if (m && !['pending', 'no_log'].includes(r.status) && m.studio !== r.onAirStudio) {
      row.studioMismatch = true;
      row.flags = [...r.flags, `roster says ${m.studio}, but ${r.onAirStudio} was on air`];
    }
    return row;
  });

  const summary = { total: results.length, on_time: 0, late: 0, early: 0, off_air: 0, wrong_playlist: 0, missed: 0, pending: 0, no_log: 0, not_rostered: 0 } as BreakCheckPayload['summary'];
  for (const r of breaks) summary[r.status]++;

  const payload: BreakCheckPayload = {
    date, weekday, weekdayName: WEEKDAY_NAMES[weekday], checkedAt: new Date().toISOString(),
    nowSec: isToday ? now.sec : null,
    logs: read.map((r) => r.info),
    onAirEvents: onAir.events.map((e) => ({ studio: e.studio, sec: e.sec })),
    breaks, extras, summary, rules: BREAK_RULES,
    roster: { available: rosterInfo.available, weekStart: rosterInfo.weekStart, error: rosterInfo.error },
    presenters: totalsByPresenter(breaks),
  };

  await sql`
    INSERT INTO break_checks (check_date, result, checked_at)
    VALUES (${date}, ${JSON.stringify(payload)}::jsonb, NOW())
    ON CONFLICT (check_date) DO UPDATE SET result = EXCLUDED.result, checked_at = NOW()
  `;
  return payload;
}

export function totalsByPresenter(breaks: BreakRow[]): PresenterTotals[] {
  const map = new Map<string, PresenterTotals>();
  for (const b of breaks) {
    if (!b.roster || b.status === 'pending' || b.status === 'no_log' || b.status === 'not_rostered') continue;
    const key = b.roster.presenter || '(unknown)';
    let t = map.get(key);
    if (!t) map.set(key, (t = { presenter: key, automated: b.roster.automated, breaks: 0, played: 0, offTime: 0, missed: 0, notHeard: 0 }));
    t.breaks++;
    if (b.status === 'on_time') t.played++;
    else if (b.status === 'late' || b.status === 'early') t.offTime++;
    else if (b.status === 'missed') t.missed++;
    else t.notHeard++;
  }
  return [...map.values()].sort((a, b) => Number(a.automated) - Number(b.automated) || b.missed + b.notHeard - (a.missed + a.notHeard) || a.presenter.localeCompare(b.presenter));
}

// Presenter totals over the last N days of saved checks (today included).
export async function getPresenterSummary(days: number): Promise<{ from: string; to: string; daysWithData: number; presenters: PresenterTotals[] }> {
  await ensureBreakCheckTable();
  const to = melbourneNow().date;
  const from = addDays(to, -(days - 1));
  const rows = (await sql`SELECT check_date, result FROM break_checks WHERE check_date >= ${from} AND check_date <= ${to} ORDER BY check_date`) as any[];
  const map = new Map<string, PresenterTotals>();
  for (const r of rows) {
    for (const t of (r.result?.presenters ?? []) as PresenterTotals[]) {
      let m = map.get(t.presenter);
      if (!m) map.set(t.presenter, (m = { presenter: t.presenter, automated: t.automated, breaks: 0, played: 0, offTime: 0, missed: 0, notHeard: 0 }));
      m.breaks += t.breaks; m.played += t.played; m.offTime += t.offTime; m.missed += t.missed; m.notHeard += t.notHeard;
    }
  }
  const presenters = [...map.values()].sort((a, b) => Number(a.automated) - Number(b.automated) || b.missed + b.notHeard - (a.missed + a.notHeard) || a.presenter.localeCompare(b.presenter));
  return { from, to, daysWithData: rows.length, presenters };
}

export async function getStoredBreakCheck(date: string): Promise<BreakCheckPayload | null> {
  await ensureBreakCheckTable();
  const rows = (await sql`SELECT result FROM break_checks WHERE check_date = ${date}`) as any[];
  return rows[0]?.result ?? null;
}
