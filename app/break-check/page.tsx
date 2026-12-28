'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { fmtClock } from '@/lib/break-log';

type Studio = 'Bairnsdale' | 'Lakes Entrance';
type Status = 'on_time' | 'late' | 'early' | 'off_air' | 'wrong_playlist' | 'missed' | 'pending' | 'no_log' | 'not_rostered';

type BreakRow = {
  minuteOfDay: number; label: string; status: Status; onAirStudio: Studio; onAirAssumed: boolean;
  playedStudio: Studio | null; playedAtSec: number | null; offsetMinutes: number | null;
  expectedSpots: { sponsor: string; file: string }[]; playedSpots: string[]; missingSpots: { sponsor: string; file: string }[];
  stoppedEarly: { played: number; of: number } | null; wrongPlaylistName: string | null; flags: string[]; note: string;
  roster?: { show: string; presenter: string; automated: boolean; studio: Studio; highlighted: boolean } | null;
  studioMismatch?: boolean;
};
type PresenterTotals = { presenter: string; automated: boolean; breaks: number; played: number; offTime: number; missed: number; notHeard: number };
type LogInfo = {
  studio: Studio; found: boolean; fileName?: string; modifiedTime?: string; rows?: number; lastSec?: number | null;
  restarts?: { exitSec: number; startedSec: number | null }[]; takeControlWithoutRelay?: { studio: Studio; sec: number }[];
  maxWaitDeletes?: number; error?: string;
};
type Payload = {
  date: string; weekdayName: string; checkedAt: string; nowSec: number | null; logs: LogInfo[];
  onAirEvents: { studio: Studio; sec: number }[]; breaks: BreakRow[];
  extras: { studio: Studio; startSec: number; name: string; reason: string }[];
  roster?: { available: boolean; weekStart?: string; error?: string };
  presenters?: PresenterTotals[];
  summary: Record<Status, number> & { total: number };
  rules: { onTimeMinutes: number; windowMinutes: number };
};

const STATUS: Record<Status, { label: string; bg: string; fg: string }> = {
  on_time: { label: 'Played', bg: '#e3f5e8', fg: '#1b6e3a' },
  late: { label: 'Late', bg: '#fff1d6', fg: '#8a5a00' },
  early: { label: 'Early', bg: '#fff1d6', fg: '#8a5a00' },
  off_air: { label: 'Not on air', bg: '#fde7e7', fg: '#b3261e' },
  wrong_playlist: { label: 'Wrong playlist', bg: '#fde7e7', fg: '#b3261e' },
  missed: { label: 'Missed', bg: '#fde7e7', fg: '#b3261e' },
  pending: { label: 'Waiting', bg: '#eef0f3', fg: '#666' },
  no_log: { label: 'No log', bg: '#eef0f3', fg: '#666' },
  not_rostered: { label: 'Not rostered', bg: '#eef0f3', fg: '#888' },
};

function addDays(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function niceDate(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function offsetText(min: number | null) {
  if (min === null) return '';
  const a = Math.abs(min);
  const t = a < 1 ? 'on the minute' : `${Math.round(a)} min ${min > 0 ? 'late' : 'early'}`;
  return t;
}

function PresenterTable({ rows, S }: { rows: PresenterTotals[]; S: Record<string, React.CSSProperties> }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr><th style={S.th}>Presenter</th><th style={S.th}>Breaks</th><th style={S.th}>Played</th><th style={S.th}>Early / late</th><th style={S.th}>Missed</th><th style={S.th}>Not heard</th></tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.presenter} style={{ opacity: p.automated ? 0.6 : 1 }}>
              <td style={{ ...S.td, fontWeight: 500 }}>{p.presenter}{p.automated ? <span style={{ color: '#aaa', fontWeight: 400 }}> (automated)</span> : ''}</td>
              <td style={S.td}>{p.breaks}</td>
              <td style={{ ...S.td, color: STATUS.on_time.fg }}>{p.played}</td>
              <td style={{ ...S.td, color: p.offTime ? STATUS.late.fg : '#bbb' }}>{p.offTime}</td>
              <td style={{ ...S.td, color: p.missed ? STATUS.missed.fg : '#bbb', fontWeight: p.missed ? 600 : 400 }}>{p.missed}</td>
              <td style={{ ...S.td, color: p.notHeard ? STATUS.off_air.fg : '#bbb', fontWeight: p.notHeard ? 600 : 400 }}>{p.notHeard}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// "roster says X, but Y was on air" -> "Roster says X, but Y was on air."
function tidyNote(s: string): string {
  const x = (s || '').trim();
  if (!x) return '';
  const cap = x.charAt(0).toUpperCase() + x.slice(1);
  return /[.!?"]$/.test(cap) ? cap : cap + '.';
}

export default function BreakCheckPage() {
  const [date, setDate] = useState<string | null>(null);
  const [today, setToday] = useState<string>('');
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [role, setRole] = useState<string | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [week, setWeek] = useState<{ from: string; to: string; daysWithData: number; presenters: PresenterTotals[] } | null>(null);
  const [currentUser, setCurrentUser] = useState<{ username?: string } | null>(null);

  useEffect(() => {
    fetch('/api/auth/me').then((r) => (r.ok ? r.json() : null)).then((u) => { setRole(u?.role ?? ''); setCurrentUser(u); }).catch(() => setRole(''));
  }, []);

  const run = useCallback(async (d: string) => {
    setRunning(true); setError('');
    try {
      const res = await fetch('/api/break-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: d }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'The check failed');
      setData(j.result);
    } catch (e: any) { setError(e?.message ?? 'The check failed'); }
    setRunning(false);
  }, []);

  const load = useCallback(async (d?: string) => {
    setLoading(true); setError('');
    try {
      const res = await fetch('/api/break-check' + (d ? `?date=${d}` : ''));
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'Could not load');
      setToday(j.today); setDate(j.date); setData(j.result);
      setLoading(false);
      // Today's check goes stale quickly, so refresh it; a day with no saved check gets one made.
      const stale = !j.result || (j.date === j.today && Date.now() - new Date(j.result.checkedAt).getTime() > 10 * 60 * 1000);
      if (stale && j.date <= j.today) run(j.date);
    } catch (e: any) { setError(e?.message ?? 'Could not load'); setLoading(false); }
  }, [run]);

  useEffect(() => { if (role === 'admin') load(); else if (role !== null) setLoading(false); }, [role, load]);
  // Refresh the 7-day presenter totals whenever a check finishes.
  useEffect(() => {
    if (role !== 'admin') return;
    fetch('/api/break-check?summary=7').then((r) => (r.ok ? r.json() : null)).then((j) => j && setWeek(j)).catch(() => {});
  }, [role, data?.checkedAt]);

  const go = (d: string) => { setDate(d); setData(null); load(d); };

  const S: Record<string, React.CSSProperties> = {
    app: { display: 'flex', height: '100vh', background: '#2a2a2c', fontFamily: 'var(--font-sans)', overflow: 'hidden' },
    sidebar: { width: 260, minWidth: 260, maxWidth: 260, background: '#2a2a2c', borderRight: '0.5px solid #3a3a3c', display: 'flex', flexDirection: 'column', flexShrink: 0 },
    main: { flex: 1, display: 'flex', flexDirection: 'column', background: '#f5f5f7', overflow: 'hidden' },
    navItem: { display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', borderRadius: 8, marginBottom: 2, color: '#777', cursor: 'pointer', fontSize: 13, textDecoration: 'none' },
    navItemActive: { display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', background: '#0071e3', borderRadius: 8, marginBottom: 2, color: 'white', fontSize: 13, textDecoration: 'none' },
    btn: { padding: '7px 13px', border: '0.5px solid #ccc', background: 'white', borderRadius: 7, fontSize: 13, cursor: 'pointer', color: '#1a1a1a' },
    card: { background: 'white', border: '0.5px solid #ddd', borderRadius: 10, padding: 16, marginBottom: 16 },
    th: { textAlign: 'left', fontSize: 11, fontWeight: 600, color: '#888', padding: '8px 10px', borderBottom: '0.5px solid #ddd', whiteSpace: 'nowrap' },
    td: { fontSize: 13, color: '#1a1a1a', padding: '9px 10px', borderBottom: '0.5px solid #eee', verticalAlign: 'top' },
  };
  const Icon = ({ d }: { d: string }) => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d={d} /></svg>;

  const rows = data ? (onlyProblems ? data.breaks.filter((b) => !['on_time', 'pending', 'not_rostered'].includes(b.status) || b.flags.length || b.missingSpots.length) : data.breaks) : [];
  const sm = data?.summary;
  const problems = sm ? sm.missed + sm.off_air + sm.wrong_playlist + sm.late + sm.early : 0;

  return (
    <div style={S.app}>
      <div style={S.sidebar}>
        <div style={{ padding: '12px 14px 10px', borderBottom: '0.5px solid #3a3a3c' }}>
          <img src="/regfm-logo.png" alt="REGFM" style={{ width: '100%', height: 'auto', borderRadius: 6, display: 'block' }} />
        </div>
        <div style={{ padding: '10px 8px 8px' }}>
          <span style={{ fontSize: 9, color: '#4a4a4c', padding: '0 6px', marginBottom: 5, letterSpacing: '0.1em', fontWeight: 600, display: 'block' }}>MENU</span>
          <a href="/" style={S.navItem}><Icon d="M3 3h4v10H3zM9 3h4v10H9z" /> Sponsorship Breaks</a>
          <a href="/schedules" style={S.navItem}><Icon d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 4.5V8l2 1.5" /> Schedules</a>
          <a href="/campaigns" style={S.navItem}><Icon d="M2 8h2l2-5 4 10 2-5h2" /> Campaigns</a>
          <a href="/schedule-overview" style={S.navItem}><Icon d="M2 3h12v10H2zM2 6h12" /> Weekly Overview</a>
          <a href="/rebalance" style={S.navItem}><Icon d="M3 5h7M8 3l2 2-2 2M13 11H6M8 13l-2-2 2-2" /> Rebalance</a>
          <a href="/admin" style={S.navItem}><Icon d="M8 2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM3 13c0-2.76 2.24-5 5-5s5 2.24 5 5" /> Admin</a>
          <a href="/break-check" style={S.navItemActive}><Icon d="M8 2l5.5 2.5v4c0 3.5-2.3 5.9-5.5 7-3.2-1.1-5.5-3.5-5.5-7v-4zM6 8l1.5 1.5L10.5 6.5" /> Break Check</a>
          <a href="/studio-logs" style={S.navItem}><Icon d="M3 3h10v10H3zM5.5 6h5M5.5 8.5h5M5.5 11h3" /> Studio Logs</a>
        </div>
        <div style={{ flex: 1 }} />
        <div style={{ padding: '8px 12px', borderTop: '0.5px solid #3a3a3c', color: '#666', fontSize: 13 }}>{currentUser?.username ?? ''}</div>
      </div>

      <div style={S.main}>
        <div style={{ padding: '18px 28px', borderBottom: '0.5px solid #ddd', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'white', gap: 16, flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ fontSize: 20, fontWeight: 500, margin: 0, color: '#1a1a1a' }}>Break Check</h1>
            <p style={{ fontSize: 13, color: '#888', margin: '3px 0 0' }}>Did each sponsorship break actually play? Scheduled breaks compared with the studios' RadioBOSS logs.</p>
          </div>
          {date && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button style={S.btn} onClick={() => go(addDays(date, -1))}>←</button>
              <input type="date" value={date} max={today || undefined} onChange={(e) => e.target.value && go(e.target.value)} style={{ ...S.btn, padding: '6px 10px' }} />
              <button style={S.btn} disabled={!!today && date >= today} onClick={() => go(addDays(date, 1))}>→</button>
              <button style={{ ...S.btn, background: '#0071e3', color: 'white', border: 'none' }} disabled={running} onClick={() => run(date)}>{running ? 'Checking…' : 'Check now'}</button>
            </div>
          )}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 24 }}>
          {role !== null && role !== 'admin' ? (
            <p style={{ color: '#888', textAlign: 'center', padding: 40 }}>This page is for administrators.</p>
          ) : loading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: 60 }}><Loader2 className="animate-spin" size={24} color="#888" /></div>
          ) : (
            <>
              {error && <div style={{ ...S.card, borderColor: '#f0b4b0', color: '#b3261e', fontSize: 13 }}>{error}</div>}
              {date && <p style={{ fontSize: 15, fontWeight: 500, margin: '0 0 12px', color: '#1a1a1a' }}>{niceDate(date)}{date === today ? ' (today)' : ''}</p>}

              {!data && running && <p style={{ color: '#888', fontSize: 13 }}>Reading the studio logs…</p>}

              {data && sm && (
                <>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
                    {([
                      ['Scheduled breaks', sm.total, '#1a1a1a'],
                      ['Played', sm.on_time, STATUS.on_time.fg],
                      ['Early / late', sm.early + sm.late, STATUS.late.fg],
                      ['Missed', sm.missed, STATUS.missed.fg],
                      ['Not on air', sm.off_air, STATUS.off_air.fg],
                      ['Wrong playlist', sm.wrong_playlist, STATUS.wrong_playlist.fg],
                      ['Waiting / no log', sm.pending + sm.no_log, '#666'],
                      ['Not rostered', sm.not_rostered ?? 0, '#888'],
                    ] as [string, number, string][]).map(([label, n, color]) => (
                      <div key={label} style={{ ...S.card, margin: 0, padding: '10px 16px', minWidth: 108 }}>
                        <div style={{ fontSize: 22, fontWeight: 500, color }}>{n}</div>
                        <div style={{ fontSize: 11, color: '#888' }}>{label}</div>
                      </div>
                    ))}
                  </div>

                  <div style={S.card}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <span style={{ fontSize: 14, fontWeight: 500 }}>Breaks</span>
                      <label style={{ fontSize: 12, color: '#666', display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
                        <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> Only show problems{problems ? ` (${problems})` : ''}
                      </label>
                    </div>
                    {data.breaks.length === 0 ? (
                      <p style={{ fontSize: 13, color: '#888', margin: 0 }}>No sponsorship breaks were scheduled for a {data.weekdayName}.</p>
                    ) : (
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                          <thead>
                            <tr>
                              <th style={S.th}>Break</th><th style={S.th}>Presenter</th><th style={S.th}>On air</th><th style={S.th}>Result</th><th style={S.th}>Played</th><th style={S.th}>Spots</th><th style={S.th}>Notes</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rows.map((b) => {
                              const st = STATUS[b.status];
                              return (
                                <tr key={b.minuteOfDay}>
                                  <td style={{ ...S.td, fontWeight: 500, whiteSpace: 'nowrap' }}>{b.label}</td>
                                  <td style={{ ...S.td, fontSize: 12 }}>
                                    {b.roster ? (<>{b.roster.presenter}<div style={{ fontSize: 11, color: '#888' }}>{b.roster.show}</div></>) : <span style={{ color: '#bbb' }}>—</span>}
                                  </td>
                                  <td style={{ ...S.td, whiteSpace: 'nowrap', color: b.studioMismatch ? '#b3261e' : undefined }}>{b.onAirStudio}{b.onAirAssumed ? <span style={{ color: '#aaa' }} title="No switch command yet today, so Bairnsdale is assumed"> *</span> : ''}</td>
                                  <td style={S.td}><span style={{ background: st.bg, color: st.fg, padding: '2px 8px', borderRadius: 6, fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap' }}>{st.label}</span></td>
                                  <td style={{ ...S.td, whiteSpace: 'nowrap' }}>
                                    {b.playedAtSec !== null ? (<>{fmtClock(b.playedAtSec, true)}<div style={{ fontSize: 11, color: '#888' }}>{offsetText(b.offsetMinutes)}{b.playedStudio && b.playedStudio !== b.onAirStudio ? ` · ${b.playedStudio}` : ''}</div></>) : <span style={{ color: '#bbb' }}>—</span>}
                                  </td>
                                  <td style={{ ...S.td, fontSize: 12 }}>
                                    {b.playedSpots.length > 0 && <div>{b.playedSpots.join(' · ')}</div>}
                                    {b.missingSpots.length > 0 && <div style={{ color: '#b3261e' }}>Not heard: {b.missingSpots.map((s) => `${s.sponsor} (${s.file.replace(/\.[a-z0-9]{3,4}$/i, '')})`).join(', ')}</div>}
                                    {b.playedSpots.length === 0 && b.missingSpots.length === 0 && <span style={{ color: '#bbb' }}>{b.expectedSpots.map((s) => s.sponsor).join(', ') || '—'}</span>}
                                  </td>
                                  <td style={{ ...S.td, fontSize: 12, color: '#666' }}>{[b.note, ...b.flags].map(tidyNote).filter(Boolean).map((n, i) => <div key={i}>{n}</div>)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <p style={{ fontSize: 11, color: '#999', margin: '10px 0 0' }}>
                      "Played" = within {data.rules.onTimeMinutes} minutes of its slot. A break counts as that slot's break if it plays within {data.rules.windowMinutes} minutes of it.
                      Only breaks that went out while their studio was on air count as heard. * = no switch command yet that day, so Bairnsdale is assumed.
                    </p>
                  </div>

                  {data.roster && !data.roster.available && (
                    <div style={{ ...S.card, fontSize: 13, color: '#8a5a00', background: '#fff8e8' }}>
                      Presenter names are not showing: {data.roster.error || 'the roster could not be read.'}
                    </div>
                  )}
                  {data.roster?.available && data.roster.error && (
                    <div style={{ ...S.card, fontSize: 12, color: '#8a5a00', background: '#fff8e8' }}>Roster note: {data.roster.error}</div>
                  )}

                  {data.presenters && data.presenters.length > 0 && (
                    <div style={S.card}>
                      <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>By presenter, this day</div>
                      <PresenterTable rows={data.presenters} S={S} />
                    </div>
                  )}

                  {week && week.presenters.length > 0 && (
                    <div style={S.card}>
                      <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 2 }}>By presenter, last 7 days</div>
                      <p style={{ fontSize: 11, color: '#999', margin: '0 0 8px' }}>{week.daysWithData} day{week.daysWithData === 1 ? '' : 's'} checked so far. Only judged breaks are counted (not those still waiting).</p>
                      <PresenterTable rows={week.presenters} S={S} />
                    </div>
                  )}

                  {data.extras.length > 0 && (
                    <div style={S.card}>
                      <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>Breaks that played but match nothing scheduled</div>
                      {data.extras.map((e, i) => (
                        <div key={i} style={{ fontSize: 13, padding: '4px 0', color: '#1a1a1a' }}>{fmtClock(e.startSec, true)} · {e.studio} · {e.name} <span style={{ color: '#888' }}>({e.reason})</span></div>
                      ))}
                    </div>
                  )}

                  <div style={S.card}>
                    <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>Studio logs{date ? <a href={`/studio-logs?date=${date}`} style={{ fontSize: 12, fontWeight: 400, color: '#0071e3', marginLeft: 10, textDecoration: 'none' }}>Open the full log →</a> : null}</div>
                    {data.logs.map((l) => (
                      <div key={l.studio} style={{ fontSize: 13, padding: '6px 0', borderTop: '0.5px solid #eee' }}>
                        <strong>{l.studio}</strong>{' '}
                        {l.found ? (
                          <span style={{ color: '#555' }}>
                            {l.fileName} · {l.rows} rows · covers up to {l.lastSec != null ? fmtClock(l.lastSec, true) : '?'}
                            {l.restarts && l.restarts.length > 0 && <> · RadioBOSS restarted at {l.restarts.map((r) => fmtClock(r.exitSec)).join(', ')}</>}
                            {l.takeControlWithoutRelay && l.takeControlWithoutRelay.length > 0 && <> · "Take Control" with no switch command at {l.takeControlWithoutRelay.map((t) => fmtClock(t.sec)).join(', ')}</>}
                            {!!l.maxWaitDeletes && <> · {l.maxWaitDeletes} event{l.maxWaitDeletes > 1 ? 's' : ''} dropped for waiting too long</>}
                          </span>
                        ) : (
                          <span style={{ color: l.error ? '#b3261e' : '#888' }}>{l.error || 'No log file found for this date.'}</span>
                        )}
                      </div>
                    ))}
                    <div style={{ fontSize: 13, padding: '6px 0', borderTop: '0.5px solid #eee' }}>
                      <strong>On air</strong>{' '}
                      <span style={{ color: '#555' }}>{data.onAirEvents.length ? data.onAirEvents.map((e) => `${e.studio} from ${fmtClock(e.sec, true)}`).join(' → ') : 'No switch commands in the logs.'}</span>
                    </div>
                    <p style={{ fontSize: 11, color: '#999', margin: '8px 0 0' }}>Checked {new Date(data.checkedAt).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne' })}. Logs reach Google Drive a little behind real time, so recent breaks show "Waiting" until the log covers them.</p>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
