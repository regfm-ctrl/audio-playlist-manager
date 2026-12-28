// Reads a RadioBOSS play log (the daily *.csv each studio writes) and works out,
// for each sponsorship break the Traffic System scheduled, whether it actually
// went to air.
//
// Pure functions only (no database, no network) so they can be tested on their
// own. The database/Drive side lives in lib/break-check.ts.
//
// What proves a break played: the "Starting container" row (plus its
// "[Container] n/m" item rows). The "Schedule: ... .m3u8" rows only show that a
// playlist file was LOADED into RadioBOSS, which says nothing about it playing,
// so they are ignored here.
//
// Who was on air: the "Take Control" event runs a "Command: download ...relay=N"
// that flips the transmitter switch (relay=1 Lakes Entrance, relay=0
// Bairnsdale). Only that relay command counts as on air. A "Take Control" event
// without a relay command (it happens) does not switch anything.
//
// Nothing here ever stores or returns the relay URL (it contains a password).

import { parseBreakDay, parseBreakTime } from './break-time';

export type Studio = 'Bairnsdale' | 'Lakes Entrance';
export const STUDIOS: Studio[] = ['Bairnsdale', 'Lakes Entrance'];

export const RELAY_STUDIO: Record<string, Studio> = { '0': 'Bairnsdale', '1': 'Lakes Entrance' };

// Tunable rules, in one place.
export const BREAK_RULES = {
  onTimeMinutes: 10, // within this many minutes of the scheduled time = on time (breaks start after the current song ends, so a few minutes either way is normal)
  windowMinutes: 45, // a break played within this window of its slot still counts as that break
  itemsSettleMinutes: 5, // today's log must reach this far past a break's start before its spots are judged
  duplicateSeconds: 10, // two starts of the same break this close together are one play
  changeoverMinutes: 10, // studio changeovers happen after the news, so a break on the hour belongs to the studio switched to within this many minutes
};

// ---------- reading the file ----------

export function decodeLogBytes(bytes: Uint8Array): string {
  // RadioBOSS writes UTF-16LE with a byte-order mark. Fall back to UTF-8.
  const looksUtf16 = (bytes.length > 1 && bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes.length > 3 && bytes[1] === 0 && bytes[3] === 0);
  return new TextDecoder(looksUtf16 ? 'utf-16le' : 'utf-8').decode(bytes);
}

// Splits ';'-separated text with "double-quote" fields ("" is a quote) into rows.
export function parseSemicolonCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ';') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// "12:20:36 PM" -> seconds since midnight.
export function parseLogTime(s: string): number | null {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10) % 12;
  if (m[4].toUpperCase() === 'PM') h += 12;
  return h * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

export function fmtClock(sec: number, withSeconds = false): string {
  const h24 = Math.floor(sec / 3600) % 24;
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, '0')}${withSeconds ? ':' + String(s).padStart(2, '0') : ''}${h24 >= 12 ? 'pm' : 'am'}`;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

// "T:\...\Sponsors\S566 - Name.wav" -> "S566 - Name"
export function spotBaseName(pathOrName: string): string {
  const last = pathOrName.split(/[\\/]/).pop() || pathOrName;
  return last.replace(/\.(wav|mp3|flac|m4a|aac|ogg|wma)$/i, '').trim();
}

// Lower-case, letters and digits only, so tiny spelling/spacing differences
// between the schedule and the log don't count as a different spot.
export function normaliseSpot(name: string): string {
  return spotBaseName(name).toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, '');
}

// ---------- what the log says ----------

export type LogPlay = {
  studio: Studio;
  startSec: number;
  name: string; // "Sunday - 12:15pm Sponsorship Break"
  day: number | null; // 0 = Sunday .. 6, read from the name
  minuteOfDay: number | null;
  itemsPlayed: string[]; // file names, in order, as actually played
  itemsExpected: number; // the "m" of "n/m" (or the count in the container row)
  duplicateStarts: number; // how many extra start rows were merged into this one
};

export type RelayEvent = { studio: Studio; sec: number; source: Studio }; // source = whose log it came from

export type ParsedLog = {
  studio: Studio;
  rows: number;
  firstSec: number | null;
  lastSec: number | null; // time of the last row in the file = how far this log covers
  plays: LogPlay[];
  relays: RelayEvent[];
  takeControlWithoutRelay: { studio: Studio; sec: number }[];
  restarts: { exitSec: number; startedSec: number | null }[];
  maxWaitDeletes: number[]; // times RadioBOSS dropped an event because it waited too long
};

export function parseRadioBossLog(bytes: Uint8Array, studio: Studio): ParsedLog {
  const rows = parseSemicolonCsv(decodeLogBytes(bytes));
  const out: ParsedLog = {
    studio, rows: 0, firstSec: null, lastSec: null, plays: [], relays: [],
    takeControlWithoutRelay: [], restarts: [], maxWaitDeletes: [],
  };

  let current: LogPlay | null = null; // the container whose items we are reading
  const itemIdx = new WeakMap<LogPlay, Set<number>>();
  const lastRelayAt: Record<string, number> = {};
  const rawRelaySecs: { studio: Studio; sec: number }[] = [];
  const takeControlsToCheck: { studio: Studio; sec: number }[] = [];

  for (const r of rows) {
    const sec = parseLogTime(r[0]);
    if (sec === null) continue;
    out.rows++;
    if (out.firstSec === null) out.firstSec = sec;
    out.lastSec = out.lastSec === null ? sec : Math.max(out.lastSec, sec);
    const type = (r[1] || '').trim().toLowerCase();
    const text = r[2] || '';
    const extra = r[3] || '';

    // A sponsorship break (or any container) starting.
    if (type === 'playback' && /^Starting container/i.test(text)) {
      const m = extra.match(/container=<name(?:=|%3D)(.*?)>/i);
      const name = m ? safeDecode(m[1]) : '';
      const paths = extra.slice(extra.indexOf('>') + 1).split('|').filter(Boolean);
      const day = name ? parseBreakDay(name) : null;
      const t = name ? parseBreakTime(name) : null;
      // The same break is sometimes logged twice in the same second: one play.
      const dup = out.plays.find((p) => p.name === name && Math.abs(p.startSec - sec) <= BREAK_RULES.duplicateSeconds);
      if (dup) {
        dup.duplicateStarts++;
        current = dup;
      } else {
        current = {
          studio, startSec: sec, name, day,
          minuteOfDay: t ? t.hour * 60 + t.minute : null,
          itemsPlayed: [], itemsExpected: paths.length, duplicateStarts: 0,
        };
        itemIdx.set(current, new Set());
        out.plays.push(current);
      }
      continue;
    }

    // The items inside it, as they play: "[Container] 1/2 S566 - Name".
    const item = text.match(/^\[Container\]\s+(\d+)\/(\d+)\s+(.*)$/);
    if (item) {
      if (current) {
        const n = parseInt(item[1], 10);
        const seen = itemIdx.get(current)!;
        if (!seen.has(n)) {
          seen.add(n);
          current.itemsPlayed.push(spotBaseName(extra || item[3]));
        }
        current.itemsExpected = Math.max(current.itemsExpected, parseInt(item[2], 10));
      }
      continue;
    }
    // Any other row ends the current container's item list only when it is a new break/event;
    // item rows always come straight after their container, so nothing to do here.

    // Who is on air: the relay command run by a "Take Control" event.
    if (type === 'system') {
      const relay = text.match(/^Command:\s*download\s+\S*relay_cgi\.cgi\S*[?&]relay=(\d)\b/i);
      if (relay && /[?&]on=1\b/i.test(text)) {
        const who = RELAY_STUDIO[relay[1]];
        if (who) {
          rawRelaySecs.push({ studio: who, sec });
          // The same switch is often sent twice a few seconds apart; keep it once.
          if (lastRelayAt[who] === undefined || sec - lastRelayAt[who] > 60) out.relays.push({ studio: who, sec, source: studio });
          lastRelayAt[who] = sec;
        }
        continue;
      }
      if (/^Exit$/i.test(text.trim())) { out.restarts.push({ exitSec: sec, startedSec: null }); continue; }
      if (/^Started$/i.test(text.trim())) {
        const open = [...out.restarts].reverse().find((x) => x.startedSec === null);
        if (open) open.startedSec = sec;
        continue;
      }
    }
    if (type === 'scheduler') {
      const tc = text.match(/^Starting event "(Bairnsdale|Lakes Entrance) Take Control"/i);
      if (tc) takeControlsToCheck.push({ studio: tc[1].toLowerCase().startsWith('b') ? 'Bairnsdale' : 'Lakes Entrance', sec });
      else if (/maximum time wait/i.test(text)) out.maxWaitDeletes.push(sec);
    }
  }

  // A Take Control event with no relay command within 10 seconds did not switch anything.
  for (const tc of takeControlsToCheck) {
    if (!rawRelaySecs.some((x) => x.studio === tc.studio && Math.abs(x.sec - tc.sec) <= 10)) out.takeControlWithoutRelay.push(tc);
  }
  return out;
}

// ---------- who was on air ----------

// Merges both studios' relay commands into one timeline and answers "who was on
// air at second X?". Before the first command of the day the answer is the
// default studio, flagged as assumed.
export function buildOnAir(logs: ParsedLog[], defaultStudio: Studio = 'Bairnsdale') {
  const events = logs
    .flatMap((l) => l.relays)
    .sort((a, b) => a.sec - b.sec)
    .filter((e, i, arr) => i === 0 || e.studio !== arr[i - 1].studio || e.sec - arr[i - 1].sec > 60);
  const at = (sec: number): { studio: Studio; assumed: boolean } => {
    let who: Studio = defaultStudio;
    let assumed = true;
    for (const e of events) {
      if (e.sec <= sec) { who = e.studio; assumed = false; } else break;
    }
    return { studio: who, assumed };
  };
  return { events, at };
}

// ---------- matching the schedule to the log ----------

export type ExpectedSpot = { sponsor: string; file: string };
export type ExpectedBreak = {
  day: number;
  minuteOfDay: number;
  spots: ExpectedSpot[];
};

export type BreakStatus =
  | 'on_time' // played on the studio that was on air, within the on-time window
  | 'late' // played on air, later than the on-time window
  | 'early' // played on air, earlier than the on-time window
  | 'off_air' // only played in the studio that was NOT on air (nobody heard it)
  | 'wrong_playlist' // that slot played a different day's break instead
  | 'missed' // no play found while the log covers the whole window
  | 'pending' // not due yet, or the log does not cover the whole window yet
  | 'no_log' // no log file for the studio that was on air
  | 'not_rostered'; // no show is rostered at that time, so nobody was expected to play it (set by the roster step)

export type BreakResult = {
  minuteOfDay: number;
  label: string; // "12:15pm"
  status: BreakStatus;
  onAirStudio: Studio;
  onAirAssumed: boolean;
  playedStudio: Studio | null;
  playedAtSec: number | null;
  offsetMinutes: number | null; // + late, - early
  expectedSpots: ExpectedSpot[];
  playedSpots: string[];
  missingSpots: ExpectedSpot[];
  stoppedEarly: { played: number; of: number } | null;
  wrongPlaylistName: string | null;
  flags: string[];
  note: string;
};

export type ExtraPlay = { studio: Studio; startSec: number; name: string; reason: string };

export type EvaluateInput = {
  weekday: number; // 0 = Sunday .. 6, of the date being checked
  expected: ExpectedBreak[];
  logs: ParsedLog[]; // only the studios whose log file was found
  nowSec: number | null; // seconds since midnight right now if the date is today, else null
  isFuture?: boolean;
};

export function evaluateBreaks(input: EvaluateInput): { results: BreakResult[]; extras: ExtraPlay[]; onAir: ReturnType<typeof buildOnAir> } {
  const { weekday, expected, logs, nowSec } = input;
  const onAir = buildOnAir(logs);
  const win = BREAK_RULES.windowMinutes * 60;
  const allPlays = logs.flatMap((l) => l.plays).filter((p) => p.minuteOfDay !== null);
  const used = new Set<LogPlay>();
  const logOf = (s: Studio) => logs.find((l) => l.studio === s);

  const results: BreakResult[] = [];
  const sorted = [...expected].sort((a, b) => a.minuteOfDay - b.minuteOfDay);

  for (const b of sorted) {
    const slotSec = b.minuteOfDay * 60;
    const label = fmtClock(slotSec);
    let air = onAir.at(slotSec);
    // Studio changeovers happen after the news, so the first break of the hour is played by the
    // studio being switched to. If the switch comes within the first few minutes, judge the break
    // against that studio rather than the one still on air at the exact scheduled minute.
    let changeoverSwitchSec: number | null = null;
    if (b.minuteOfDay % 60 === 0) {
      const sw = onAir.events.find((e) => e.sec > slotSec && e.sec <= slotSec + BREAK_RULES.changeoverMinutes * 60);
      if (sw) { air = { studio: sw.studio, assumed: false }; changeoverSwitchSec = sw.sec; }
    }
    const base: BreakResult = {
      minuteOfDay: b.minuteOfDay, label, status: 'pending', onAirStudio: air.studio, onAirAssumed: air.assumed,
      playedStudio: null, playedAtSec: null, offsetMinutes: null,
      expectedSpots: b.spots, playedSpots: [], missingSpots: [], stoppedEarly: null,
      wrongPlaylistName: null, flags: [], note: '',
    };

    // The break's own plays (right day-name and time) near the slot.
    const sameBreak = allPlays.filter((p) => p.day === weekday && p.minuteOfDay === b.minuteOfDay && Math.abs(p.startSec - slotSec) <= win);
    // Prefer one that went out while its studio was on air, then the closest in time.
    // On a changeover, the studio being switched to comes first.
    const scored = sameBreak
      .map((p) => ({
        p,
        // On a changeover the break can start a few seconds/minutes before the relay switches to the new studio
        // (it is the new studio's automatic break). Count it as heard if its studio is the one switched to shortly after.
        heard: onAir.at(p.startSec).studio === p.studio
          || (changeoverSwitchSec !== null && p.studio === air.studio && changeoverSwitchSec >= p.startSec && changeoverSwitchSec - p.startSec <= 5 * 60),
        ours: p.studio === air.studio,
      }))
      .sort((x, y) => Number(y.ours && y.heard) - Number(x.ours && x.heard) || Number(y.heard) - Number(x.heard) || Math.abs(x.p.startSec - slotSec) - Math.abs(y.p.startSec - slotSec));
    const pick = scored[0];

    if (pick) {
      sameBreak.forEach((p) => used.add(p));
      const p = pick.p;
      base.playedStudio = p.studio;
      base.playedAtSec = p.startSec;
      base.offsetMinutes = Math.round(((p.startSec - slotSec) / 60) * 10) / 10;
      base.playedSpots = p.itemsPlayed;
      // When it went out on air, the studio that played it is the studio that was on air.
      if (pick.heard) { base.onAirStudio = p.studio; base.onAirAssumed = false; }
      if (!pick.heard) {
        base.status = 'off_air';
        base.note = `Played in ${p.studio}, but ${onAir.at(p.startSec).studio} was on air.`;
      } else {
        const off = (p.startSec - slotSec) / 60;
        base.status = Math.abs(off) <= BREAK_RULES.onTimeMinutes ? 'on_time' : off > 0 ? 'late' : 'early';
      }
      if (p.duplicateStarts > 0) base.flags.push('start logged twice');
      // The log reaches us a few minutes behind the studio. While it hasn't yet covered the whole break
      // (a break runs a couple of minutes), the later items may simply not be written yet, so don't judge them.
      const playLog = logOf(p.studio);
      const stillWriting = nowSec !== null && (playLog?.lastSec ?? 0) < p.startSec + BREAK_RULES.itemsSettleMinutes * 60;
      if (stillWriting) {
        base.flags.push('spots not confirmed yet (log still catching up)');
      } else {
        if (p.itemsExpected > p.itemsPlayed.length && p.itemsPlayed.length > 0) {
          base.stoppedEarly = { played: p.itemsPlayed.length, of: p.itemsExpected };
          base.flags.push(`only ${p.itemsPlayed.length} of ${p.itemsExpected} items played`);
        }
        const playedSet = new Set(p.itemsPlayed.map(normaliseSpot));
        base.missingSpots = b.spots.filter((s) => !playedSet.has(normaliseSpot(s.file)));
        if (base.missingSpots.length) base.flags.push(`${base.missingSpots.length} scheduled spot${base.missingSpots.length > 1 ? 's' : ''} not in the break`);
      }
      results.push(base);
      continue;
    }

    // Nothing with the right name. Did a different day's break take its place?
    const wrongDay = allPlays
      .filter((p) => p.day !== null && p.day !== weekday && p.minuteOfDay === b.minuteOfDay && Math.abs(p.startSec - slotSec) <= win)
      .sort((x, y) => Math.abs(x.startSec - slotSec) - Math.abs(y.startSec - slotSec))[0];
    if (wrongDay) {
      used.add(wrongDay);
      base.status = 'wrong_playlist';
      base.playedStudio = wrongDay.studio;
      base.playedAtSec = wrongDay.startSec;
      base.offsetMinutes = Math.round(((wrongDay.startSec - slotSec) / 60) * 10) / 10;
      base.wrongPlaylistName = wrongDay.name;
      base.playedSpots = wrongDay.itemsPlayed;
      base.note = `"${wrongDay.name}" played instead of this day's break.`;
      results.push(base);
      continue;
    }

    // Not found. Is the log good enough to say so?
    const airLog = logOf(air.studio);
    if (input.isFuture || (nowSec !== null && nowSec < slotSec)) {
      base.status = 'pending';
      base.note = 'Not due yet.';
    } else if (!airLog) {
      base.status = 'no_log';
      base.note = `No log file found for ${air.studio}, which was on air.`;
    } else if (nowSec !== null && (airLog.lastSec ?? 0) < slotSec + win) {
      base.status = 'pending';
      base.note = 'Waiting for the log to cover this break.';
    } else {
      base.status = 'missed';
      const restart = airLog.restarts.find((x) => x.exitSec >= slotSec - win && x.exitSec <= slotSec + win);
      if (restart) base.flags.push(`RadioBOSS restarted at ${fmtClock(restart.exitSec)}`);
    }
    results.push(base);
  }

  // Containers that played but match nothing scheduled.
  const extras: ExtraPlay[] = allPlays
    .filter((p) => !used.has(p))
    .map((p) => ({
      studio: p.studio, startSec: p.startSec, name: p.name,
      reason: p.day !== null && p.day !== weekday ? 'a different day\'s break' : 'not scheduled for this date',
    }));
  // containers whose name could not be read
  for (const l of logs) for (const p of l.plays) if (p.minuteOfDay === null) extras.push({ studio: p.studio, startSec: p.startSec, name: p.name || '(unnamed)', reason: 'name not recognised' });

  return { results, extras: extras.sort((a, b) => a.startSec - b.startSec), onAir };
}
