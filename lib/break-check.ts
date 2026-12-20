import { sql } from '@/lib/db';
import { getValidAccessToken } from '@/lib/google-tokens';
import { parseBreakDay, parseBreakTime } from '@/lib/break-time';
import { BREAK_LOG_FOLDERS } from '@/lib/break-check-config';
import {
  BREAK_RULES, BreakResult, BreakStatus, ExpectedBreak, ExtraPlay, ParsedLog, STUDIOS, Studio,
  evaluateBreaks, parseRadioBossLog,
} from '@/lib/break-log';

// Checks a day's sponsorship breaks against what the studios' RadioBOSS logs say
// really played, and keeps the answer so the report page (and later reports)
// can show it without re-reading Drive every time.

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

export type BreakCheckPayload = {
  date: string;
  weekday: number;
  weekdayName: string;
  checkedAt: string;
  nowSec: number | null;
  logs: LogInfo[];
  onAirEvents: { studio: Studio; sec: number }[];
  breaks: BreakResult[];
  extras: ExtraPlay[];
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
    SELECT s.playlist_name, s.audio_file_name, c.sponsor_name, c.start_date, c.end_date, c.go_live_time, c.expiry_time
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

  const summary = { total: results.length, on_time: 0, late: 0, early: 0, off_air: 0, wrong_playlist: 0, missed: 0, pending: 0, no_log: 0 } as BreakCheckPayload['summary'];
  for (const r of results) summary[r.status]++;

  const payload: BreakCheckPayload = {
    date, weekday, weekdayName: WEEKDAY_NAMES[weekday], checkedAt: new Date().toISOString(),
    nowSec: isToday ? now.sec : null,
    logs: read.map((r) => r.info),
    onAirEvents: onAir.events.map((e) => ({ studio: e.studio, sec: e.sec })),
    breaks: results, extras, summary, rules: BREAK_RULES,
  };

  await sql`
    INSERT INTO break_checks (check_date, result, checked_at)
    VALUES (${date}, ${JSON.stringify(payload)}::jsonb, NOW())
    ON CONFLICT (check_date) DO UPDATE SET result = EXCLUDED.result, checked_at = NOW()
  `;
  return payload;
}

export async function getStoredBreakCheck(date: string): Promise<BreakCheckPayload | null> {
  await ensureBreakCheckTable();
  const rows = (await sql`SELECT result FROM break_checks WHERE check_date = ${date}`) as any[];
  return rows[0]?.result ?? null;
}
