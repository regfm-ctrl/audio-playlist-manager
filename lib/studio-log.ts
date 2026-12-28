// Turns a studio's RadioBOSS daily log into a plain list of events for the Studio Logs page:
// what was played, when breaks started, when the studios switched on air, and so on.
//
// classifyLog() is a pure function (bytes in, events out) so it can be tested on its own.
// loadStudioLogs() reads the day's logs from Google Drive the same way Break Check does and adds
// Break Check's verdict (played / missed / waiting ...) to each scheduled break.
//
// Nothing here ever returns the relay URL or any password: "pwd=" / "pass=" values are blanked
// and the relay commands are shown only as "Lakes Entrance switched on air".

import { getValidAccessToken } from '@/lib/google-tokens';
import { BREAK_LOG_FOLDERS } from '@/lib/break-check-config';
import { getStoredBreakCheck } from '@/lib/break-check';
import { buildOnAir, decodeLogBytes, parseLogTime, parseRadioBossLog, parseSemicolonCsv, RELAY_STUDIO, STUDIOS, Studio } from '@/lib/break-log';

export type StudioLogEventType =
  | 'break' | 'spot' | 'schedule' | 'song' | 'jingle' | 'weather' | 'show' | 'onair' | 'stop' | 'system' | 'track' | 'noise';

export type StudioLogEvent = {
  sec: number;
  studio: Studio;
  type: StudioLogEventType;
  title: string;
  detail: string;
  slotMinute?: number; // schedule rows: the break's slot, minutes after midnight
  verdict?: { status: string; label: string; playedAtSec: number | null; playedStudio: Studio | null } | null;
};

export type StudioLogFileInfo = { studio: Studio; found: boolean; fileName?: string; rows?: number; lastSec?: number | null; error?: string };

export type StudioLogPayload = {
  date: string;
  logs: StudioLogFileInfo[];
  events: StudioLogEvent[];
  verdictsAvailable: boolean;
};

export function scrub(s: string): string {
  return String(s || '').replace(/\b(pwd|pass|password|key|token)=[^&\s"]*/gi, '$1=***');
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

// "Saturday - 11.15am" or "Sunday - 12:15pm Sponsorship Break" -> minutes after midnight
export function slotMinuteFrom(text: string): number | undefined {
  const m = text.match(/(\d{1,2})[.:](\d{2})\s*(am|pm)/i);
  if (!m) return undefined;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toLowerCase() === 'pm') h += 12;
  return h * 60 + parseInt(m[2], 10);
}

function lastFolder(path: string): string {
  const parts = (path || '').split('\\').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

export function classifyLog(bytes: Uint8Array, studio: Studio): { events: StudioLogEvent[]; rows: number; lastSec: number | null } {
  const rows = parseSemicolonCsv(decodeLogBytes(bytes));
  const events: StudioLogEvent[] = [];
  let count = 0;
  let lastSec: number | null = null;
  const push = (sec: number, type: StudioLogEventType, title: string, detail = '', extra: Partial<StudioLogEvent> = {}) =>
    events.push({ sec, studio, type, title: scrub(title), detail: scrub(detail), ...extra });

  for (const r of rows) {
    const sec = parseLogTime(r[0]);
    if (sec === null) continue;
    count++;
    lastSec = lastSec === null ? sec : Math.max(lastSec, sec);
    const kind = (r[1] || '').trim().toLowerCase();
    const text = r[2] || '';
    const path = r[3] || '';

    if (kind === 'playback' && /^Starting container/i.test(text)) {
      const m = path.match(/container=<name(?:=|%3D)(.*?)>/i);
      push(sec, 'break', m ? safeDecode(m[1]) : 'Sponsorship break');
    } else if (kind === '' && /^\[Container\]/.test(text)) {
      push(sec, 'spot', text.replace(/^\[Container\]\s+\d+\/\d+\s+/, ''), lastFolder(path));
    } else if (kind === '' && /^\[Cart\]/.test(text)) {
      push(sec, 'onair', text.replace(/^\[Cart\]\s*/, '').replace(/\s*\(runevent.*$/i, '') + ' pressed');
    } else if (kind === '' && /^Download complete/i.test(text)) {
      continue; // the answer to a command already shown
    } else if (kind === '' && text) {
      const p = path || '';
      if (/Jingles and Sweepers/i.test(p)) push(sec, 'jingle', text, lastFolder(p));
      else if (/Studio On Air/i.test(p)) push(sec, 'onair', text);
      else if (/Weather/i.test(p)) push(sec, 'weather', text, lastFolder(p));
      else if (/Pre Recorded Shows/i.test(p)) push(sec, 'show', text, lastFolder(p));
      else if (/Music|Presenter Audio/i.test(p)) push(sec, 'song', text, lastFolder(p));
      else push(sec, 'track', text, lastFolder(p));
    } else if (kind === 'system' && /^Command:\s*download/i.test(text)) {
      const relay = text.match(/relay_cgi\.cgi\S*[?&]relay=(\d)\b/i);
      if (relay && /[?&]on=1\b/i.test(text)) {
        const who = RELAY_STUDIO[relay[1]];
        push(sec, 'onair', `${who ?? 'A studio'} switched on air`, 'relay command');
      } else if (/cmd=play/i.test(text)) {
        push(sec, 'system', 'Remote play command sent to the other studio');
      } else {
        push(sec, 'noise', 'Download command');
      }
    } else if (kind === 'system' && /^Command:\s*stop$/i.test(text.trim())) {
      continue; // always followed by the "Stop" playback row
    } else if (kind === 'playback' && /^Stop$/i.test(text.trim())) {
      push(sec, 'stop', 'Playback stopped');
    } else if (kind === 'scheduler' && /^Inserted \d+ tracks? from/i.test(text) && /Playlist Files/i.test(path)) {
      const n = parseInt((text.match(/Inserted (\d+)/) || [])[1] || '0', 10);
      const file = (path.split('\\').pop() || '').replace(/\.m3u8$/i, '');
      if (n === 0) push(sec, 'noise', `Break playlist empty: ${file}`);
      else push(sec, 'schedule', file, `${n} track${n === 1 ? '' : 's'} inserted`, { slotMinute: slotMinuteFrom(file) });
    } else if (kind === 'system' && /^(Started|Exit)$/i.test(text.trim())) {
      push(sec, 'system', 'RadioBOSS ' + (/^Started$/i.test(text.trim()) ? 'started' : 'closed'));
    } else {
      push(sec, 'noise', text.slice(0, 160));
    }
  }
  return { events, rows: count, lastSec };
}

async function fetchLogBytes(token: string, studio: Studio, date: string): Promise<{ bytes: Uint8Array | null; info: StudioLogFileInfo }> {
  const folder = BREAK_LOG_FOLDERS[studio];
  try {
    const q = `'${folder}' in parents and trashed = false and name contains '${date}'`;
    const listUrl = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({
      q, fields: 'files(id,name,modifiedTime,size)', pageSize: '20', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    const listRes = await fetch(listUrl, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!listRes.ok) return { bytes: null, info: { studio, found: false, error: `Could not read the ${studio} log folder (Google answered ${listRes.status}).` } };
    const files = ((await listRes.json()).files || []) as { id: string; name: string; modifiedTime?: string }[];
    const match = files
      .filter((f) => f.name.includes(date) && /\.csv$/i.test(f.name))
      .sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0];
    if (!match) return { bytes: null, info: { studio, found: false } };
    const dl = await fetch(`https://www.googleapis.com/drive/v3/files/${match.id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!dl.ok) return { bytes: null, info: { studio, found: false, fileName: match.name, error: `Found ${match.name} but could not download it (Google answered ${dl.status}).` } };
    return { bytes: new Uint8Array(await dl.arrayBuffer()), info: { studio, found: true, fileName: match.name } };
  } catch (err: any) {
    return { bytes: null, info: { studio, found: false, error: `Could not read the ${studio} log: ${err?.message ?? 'unknown error'}.` } };
  }
}

// Both studios log every playlist they load, so a scheduled break appears twice. Keep the one from the studio
// that played it (or was on air), and attach Break Check's verdict for that slot.
export function mergeSchedule(
  events: StudioLogEvent[],
  verdicts: Map<number, { status: string; label: string; playedAtSec: number | null; playedStudio: Studio | null; onAirStudio: Studio }>,
  onAirAt: (sec: number) => Studio,
): StudioLogEvent[] {
  const chosen = new Map<number, Studio>();
  const keep: StudioLogEvent[] = [];
  for (const e of events) {
    if (e.type !== 'schedule' || e.slotMinute === undefined) { keep.push(e); continue; }
    const v = verdicts.get(e.slotMinute);
    let want = chosen.get(e.slotMinute);
    if (!want) {
      want = v ? (v.playedStudio ?? v.onAirStudio) : onAirAt(e.sec);
      chosen.set(e.slotMinute, want);
    }
    if (e.studio !== want) continue;
    if (keep.some((k) => k.type === 'schedule' && k.slotMinute === e.slotMinute && k.studio === e.studio)) continue;
    keep.push({ ...e, verdict: v ? { status: v.status, label: v.label, playedAtSec: v.playedAtSec, playedStudio: v.playedStudio } : null });
  }
  return keep;
}

export async function loadStudioLogs(date: string): Promise<StudioLogPayload> {
  const token = await getValidAccessToken();
  if (!token) {
    return { date, logs: STUDIOS.map((s) => ({ studio: s, found: false, error: 'Google Drive is not connected in the Traffic System.' })), events: [], verdictsAvailable: false };
  }
  const fetched = await Promise.all(STUDIOS.map((s) => fetchLogBytes(token, s, date)));
  const logs: StudioLogFileInfo[] = [];
  let events: StudioLogEvent[] = [];
  const parsedLogs = [];
  for (let i = 0; i < STUDIOS.length; i++) {
    const f = fetched[i];
    if (f.bytes) {
      const c = classifyLog(f.bytes, STUDIOS[i]);
      events = events.concat(c.events);
      logs.push({ ...f.info, rows: c.rows, lastSec: c.lastSec });
      parsedLogs.push(parseRadioBossLog(f.bytes, STUDIOS[i]));
    } else logs.push(f.info);
  }
  const onAir = buildOnAir(parsedLogs);
  const stored = await getStoredBreakCheck(date).catch(() => null);
  const verdicts = new Map<number, { status: string; label: string; playedAtSec: number | null; playedStudio: Studio | null; onAirStudio: Studio }>();
  for (const b of stored?.breaks ?? []) {
    verdicts.set(b.minuteOfDay, { status: b.status, label: b.label, playedAtSec: b.playedAtSec, playedStudio: b.playedStudio, onAirStudio: b.onAirStudio });
  }
  events = mergeSchedule(events, verdicts, (sec) => onAir.at(sec).studio);
  events.sort((a, b) => a.sec - b.sec || (a.studio === b.studio ? 0 : a.studio === 'Bairnsdale' ? -1 : 1));
  return { date, logs, events, verdictsAvailable: !!stored };
}
