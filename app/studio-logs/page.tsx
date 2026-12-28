'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { fmtClock } from '@/lib/break-log';

type Studio = 'Bairnsdale' | 'Lakes Entrance';
type EType = 'break' | 'spot' | 'schedule' | 'song' | 'jingle' | 'weather' | 'show' | 'onair' | 'stop' | 'system' | 'track' | 'noise';
type Ev = {
  sec: number; studio: Studio; type: EType; title: string; detail: string; slotMinute?: number;
  verdict?: { status: string; label: string; playedAtSec: number | null; playedStudio: Studio | null } | null;
};
type FileInfo = { studio: Studio; found: boolean; fileName?: string; rows?: number; lastSec?: number | null; error?: string };
type Payload = { date: string; today: string; logs: FileInfo[]; events: Ev[]; verdictsAvailable: boolean };

const TYPES: { key: EType; label: string; color: string }[] = [
  { key: 'break', label: 'Sponsor break', color: '#0071e3' },
  { key: 'spot', label: 'Sponsor spot', color: '#5856d6' },
  { key: 'schedule', label: 'Break scheduled', color: '#b36b00' },
  { key: 'onair', label: 'On-air switch', color: '#1b6e3a' },
  { key: 'song', label: 'Song', color: '#777' },
  { key: 'jingle', label: 'Jingle / sweeper', color: '#9a6bb3' },
  { key: 'weather', label: 'Weather', color: '#2a8c9a' },
  { key: 'show', label: 'Pre-recorded show', color: '#c2512b' },
  { key: 'track', label: 'Other track', color: '#999' },
  { key: 'stop', label: 'Stop', color: '#b3261e' },
  { key: 'system', label: 'System', color: '#666' },
  { key: 'noise', label: 'Background noise', color: '#bbb' },
];
const TYPE_BY_KEY = Object.fromEntries(TYPES.map((t) => [t.key, t])) as Record<EType, (typeof TYPES)[number]>;

const VIEWS: { key: string; label: string; types: EType[] | null }[] = [
  { key: 'breaks', label: 'Sponsor breaks only', types: ['break', 'spot', 'schedule'] },
  { key: 'onair', label: 'On-air switches', types: ['onair', 'system'] },
  { key: 'main', label: 'Everything (no noise)', types: TYPES.filter((t) => t.key !== 'noise').map((t) => t.key) },
  { key: 'all', label: 'Everything', types: null },
];

function addDays(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function niceDate(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function parseHm(s: string): number | null {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  return m ? parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 : null;
}
function slotOf(text: string): number | null {
  const m = text.match(/(\d{1,2})[.:](\d{2})\s*(am|pm)/i);
  if (!m) return null;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toLowerCase() === 'pm') h += 12;
  return h * 60 + parseInt(m[2], 10);
}
function esc(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const parts = text.split(new RegExp(`(${esc(q)})`, 'ig'));
  return <>{parts.map((p, i) => (p.toLowerCase() === q.toLowerCase() ? <mark key={i} style={{ background: '#ffe58a', padding: 0 }}>{p}</mark> : p))}</>;
}

const STATUS_TEXT: Record<string, string> = {
  on_time: 'Played on time', late: 'Played late', early: 'Played early', off_air: 'Not on air', wrong_playlist: 'Wrong break played',
  missed: 'Missed', pending: 'Waiting', no_log: 'No log yet', not_rostered: 'Not rostered',
};
const VERDICT_STYLE: Record<string, { bg: string; fg: string }> = {
  on_time: { bg: '#e3f5e8', fg: '#1b6e3a' }, late: { bg: '#fff1d6', fg: '#8a5a00' }, early: { bg: '#fff1d6', fg: '#8a5a00' },
  off_air: { bg: '#fde7e7', fg: '#b3261e' }, wrong_playlist: { bg: '#fde7e7', fg: '#b3261e' }, missed: { bg: '#fde7e7', fg: '#b3261e' },
};

export default function StudioLogsPage() {
  const [role, setRole] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<{ username?: string } | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [today, setToday] = useState('');
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [studio, setStudio] = useState<'all' | Studio>('all');
  const [view, setView] = useState('');
  const [enabled, setEnabled] = useState<Set<EType>>(new Set());
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  useEffect(() => {
    fetch('/api/auth/me').then((r) => (r.ok ? r.json() : null)).then((u) => { setRole(u?.role ?? ''); setCurrentUser(u); }).catch(() => setRole(''));
  }, []);

  const load = useCallback(async (d?: string) => {
    setLoading(true); setError('');
    try {
      const res = await fetch('/api/studio-logs' + (d ? `?date=${d}` : ''));
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'Could not load the logs');
      setData(j); setDate(j.date); setToday(j.today);
    } catch (e: any) { setError(e?.message ?? 'Could not load the logs'); }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (role !== 'admin') { if (role !== null) setLoading(false); return; }
    const p = new URLSearchParams(window.location.search);
    const d = p.get('date') || undefined;
    if (p.get('studio') === 'Bairnsdale' || p.get('studio') === 'Lakes Entrance') setStudio(p.get('studio') as Studio);
    if (p.get('from')) setFrom(p.get('from')!);
    if (p.get('to')) setTo(p.get('to')!);
    load(d);
  }, [role, load]);

  const go = (d: string) => { setDate(d); setData(null); load(d); };
  const pickView = (key: string) => {
    setView(key);
    const v = VIEWS.find((x) => x.key === key)!;
    setEnabled(new Set((v.types ?? TYPES.map((t) => t.key)) as EType[]));
  };
  const toggleType = (t: EType) => {
    setView('');
    setEnabled((prev) => { const n = new Set(prev); if (n.has(t)) n.delete(t); else n.add(t); return n; });
  };

  const counts = useMemo(() => {
    const c: Partial<Record<EType, number>> = {};
    for (const e of data?.events ?? []) if (studio === 'all' || e.studio === studio) c[e.type] = (c[e.type] ?? 0) + 1;
    return c;
  }, [data, studio]);

  // For each "break scheduled" row, did a matching break start in either studio's log within 45 minutes?
  const played = useMemo(() => {
    const out = new Map<Ev, { sec: number; studio: Studio } | 'none' | 'unknown'>();
    const evs = data?.events ?? [];
    const breaks = evs.filter((e) => e.type === 'break').map((e) => ({ e, slot: slotOf(e.title) }));
    const covered = Math.max(0, ...(data?.logs ?? []).map((l) => l.lastSec ?? 0));
    for (const e of evs) {
      if (e.type !== 'schedule' || e.slotMinute === undefined) continue;
      const hit = breaks.find((b) => b.slot === e.slotMinute && Math.abs(b.e.sec - e.slotMinute! * 60) <= 45 * 60);
      if (hit) out.set(e, { sec: hit.e.sec, studio: hit.e.studio });
      else out.set(e, covered >= e.slotMinute * 60 + 15 * 60 ? 'none' : 'unknown');
    }
    return out;
  }, [data]);

  const nothingPicked = enabled.size === 0 && !q.trim();
  const shown = useMemo(() => {
    if (nothingPicked) return [];
    const f = parseHm(from), t = parseHm(to);
    const needle = q.trim().toLowerCase();
    return (data?.events ?? []).filter((e) => {
      if (studio !== 'all' && e.studio !== studio) return false;
      if (enabled.size > 0 && !enabled.has(e.type)) return false;
      if (f !== null && e.sec < f) return false;
      if (t !== null && e.sec > t + 59) return false;
      if (needle && !(e.title + ' ' + e.detail + ' ' + e.studio + ' ' + TYPE_BY_KEY[e.type].label).toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [data, studio, enabled, q, from, to, nothingPicked]);

  const S: Record<string, React.CSSProperties> = {
    app: { display: 'flex', height: '100vh', background: '#2a2a2c', fontFamily: 'var(--font-sans)', overflow: 'hidden' },
    sidebar: { width: 260, minWidth: 260, maxWidth: 260, background: '#2a2a2c', borderRight: '0.5px solid #3a3a3c', display: 'flex', flexDirection: 'column', flexShrink: 0 },
    main: { flex: 1, display: 'flex', flexDirection: 'column', background: '#f5f5f7', overflow: 'hidden' },
    navItem: { display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', borderRadius: 8, marginBottom: 2, color: '#777', cursor: 'pointer', fontSize: 13, textDecoration: 'none' },
    navItemActive: { display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', background: '#0071e3', borderRadius: 8, marginBottom: 2, color: 'white', fontSize: 13, textDecoration: 'none' },
    btn: { padding: '7px 13px', border: '0.5px solid #ccc', background: 'white', borderRadius: 7, fontSize: 13, cursor: 'pointer', color: '#1a1a1a' },
    card: { background: 'white', border: '0.5px solid #ddd', borderRadius: 10, padding: 16, marginBottom: 16 },
    td: { fontSize: 13, color: '#1a1a1a', padding: '6px 10px', borderBottom: '0.5px solid #eee', verticalAlign: 'top' },
  };
  const chip = (on: boolean, color = '#0071e3'): React.CSSProperties => ({
    padding: '4px 10px', borderRadius: 14, fontSize: 12, cursor: 'pointer', border: `0.5px solid ${on ? color : '#ccc'}`,
    background: on ? color : 'white', color: on ? 'white' : '#444', whiteSpace: 'nowrap',
  });
  const Icon = ({ d }: { d: string }) => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d={d} /></svg>;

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
          <a href="/break-check" style={S.navItem}><Icon d="M8 2l5.5 2.5v4c0 3.5-2.3 5.9-5.5 7-3.2-1.1-5.5-3.5-5.5-7v-4zM6 8l1.5 1.5L10.5 6.5" /> Break Check</a>
          <a href="/studio-logs" style={S.navItemActive}><Icon d="M3 3h10v10H3zM5.5 6h5M5.5 8.5h5M5.5 11h3" /> Studio Logs</a>
        </div>
        <div style={{ flex: 1 }} />
        <div style={{ padding: '8px 12px', borderTop: '0.5px solid #3a3a3c', color: '#666', fontSize: 13 }}>{currentUser?.username ?? ''}</div>
      </div>

      <div style={S.main}>
        <div style={{ padding: '18px 28px', borderBottom: '0.5px solid #ddd', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'white', gap: 16, flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ fontSize: 20, fontWeight: 500, margin: 0, color: '#1a1a1a' }}>Studio Logs</h1>
            <p style={{ fontSize: 13, color: '#888', margin: '3px 0 0' }}>Both studios' RadioBOSS logs in one readable list. Search, filter and see what actually went to air.</p>
          </div>
          {date && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button style={S.btn} onClick={() => go(addDays(date, -1))}>←</button>
              <input type="date" value={date} max={today || undefined} onChange={(e) => e.target.value && go(e.target.value)} style={{ ...S.btn, padding: '6px 10px' }} />
              <button style={S.btn} disabled={!!today && date >= today} onClick={() => go(addDays(date, 1))}>→</button>
              <button style={{ ...S.btn, background: '#0071e3', color: 'white', border: 'none' }} disabled={loading} onClick={() => load(date)}>{loading ? 'Loading…' : 'Refresh'}</button>
            </div>
          )}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 24 }}>
          {role !== null && role !== 'admin' ? (
            <p style={{ color: '#888', textAlign: 'center', padding: 40 }}>This page is for administrators.</p>
          ) : loading && !data ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: 60 }}><Loader2 className="animate-spin" size={24} color="#888" /></div>
          ) : (
            <>
              {error && <div style={{ ...S.card, borderColor: '#f0b4b0', color: '#b3261e', fontSize: 13 }}>{error}</div>}
              {date && <p style={{ fontSize: 15, fontWeight: 500, margin: '0 0 12px', color: '#1a1a1a' }}>{niceDate(date)}{date === today ? ' (today)' : ''}</p>}

              {data && (
                <>
                  <div style={{ ...S.card, padding: 12 }}>
                    {data.logs.map((l) => (
                      <div key={l.studio} style={{ fontSize: 12, color: l.found ? '#555' : '#b3261e', padding: '2px 0' }}>
                        <strong>{l.studio}</strong>{' '}
                        {l.found ? <>{l.fileName} · {l.rows} rows · covers up to {l.lastSec != null ? fmtClock(l.lastSec, true) : '?'}</> : (l.error || 'No log file found for this date.')}
                      </div>
                    ))}
                  </div>

                  <div style={{ ...S.card, padding: 12 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
                      <input placeholder="Search (spot, song, studio, text…)" value={q} onChange={(e) => setQ(e.target.value)} style={{ ...S.btn, minWidth: 260, cursor: 'text' }} />
                      <select value={studio} onChange={(e) => setStudio(e.target.value as any)} style={S.btn}>
                        <option value="all">Both studios</option><option value="Bairnsdale">Bairnsdale</option><option value="Lakes Entrance">Lakes Entrance</option>
                      </select>
                      <label style={{ fontSize: 12, color: '#666' }}>From <input type="time" value={from} onChange={(e) => setFrom(e.target.value)} style={{ ...S.btn, padding: '5px 8px' }} /></label>
                      <label style={{ fontSize: 12, color: '#666' }}>To <input type="time" value={to} onChange={(e) => setTo(e.target.value)} style={{ ...S.btn, padding: '5px 8px' }} /></label>
                      {(q || from || to || studio !== 'all') && <button style={S.btn} onClick={() => { setQ(''); setFrom(''); setTo(''); setStudio('all'); }}>Clear</button>}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                      {VIEWS.map((v) => <span key={v.key} style={chip(view === v.key)} onClick={() => pickView(v.key)}>{v.label}</span>)}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {TYPES.map((t) => (
                        <span key={t.key} style={chip(enabled.has(t.key), t.color)} onClick={() => toggleType(t.key)}>{t.label} <span style={{ opacity: 0.75 }}>{counts[t.key] ?? 0}</span></span>
                      ))}
                    </div>
                  </div>

                  <div style={{ ...S.card, padding: 0 }}>
                    <div style={{ padding: '10px 14px', fontSize: 12, color: '#888', borderBottom: '0.5px solid #eee' }}>{nothingPicked ? `${data.events.length} events in the logs` : `${shown.length} of ${data.events.length} events`}</div>
                    {shown.length === 0 ? (
                      <p style={{ padding: 20, color: '#888', fontSize: 13, margin: 0 }}>{nothingPicked ? 'Pick a view or an event type above, or type a search, to see the log.' : 'Nothing matches. Try another view or clear the search.'}</p>
                    ) : (
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                          <tbody>
                            {shown.map((e, i) => {
                              const t = TYPE_BY_KEY[e.type];
                              const strong = e.type === 'break' || e.type === 'schedule' || e.type === 'onair';
                              const v = e.verdict;
                              const vs = v ? VERDICT_STYLE[v.status] : null;
                              return (
                                <tr key={i} style={{ opacity: e.type === 'noise' ? 0.55 : 1, background: e.type === 'break' ? '#f4f8ff' : undefined }}>
                                  <td style={{ ...S.td, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', color: '#666', width: 90 }}>{fmtClock(e.sec, true)}</td>
                                  <td style={{ ...S.td, whiteSpace: 'nowrap', width: 110, fontSize: 12, color: e.studio === 'Lakes Entrance' ? '#8a5a00' : '#1b5fbf' }}>{e.studio}</td>
                                  <td style={{ ...S.td, whiteSpace: 'nowrap', width: 140 }}><span style={{ color: t.color, fontSize: 12, fontWeight: 500 }}>{t.label}</span></td>
                                  <td style={{ ...S.td, fontWeight: strong ? 500 : 400 }}>
                                    <Highlight text={e.title} q={q.trim()} />
                                    {e.detail && <span style={{ color: '#999', fontSize: 12 }}> · <Highlight text={e.detail} q={q.trim()} /></span>}
                                    {e.type === 'schedule' && (() => {
                                      const pl = played.get(e);
                                      return (
                                        <>
                                          {pl && pl !== 'unknown' && pl !== 'none' && <span style={{ marginLeft: 8, background: '#e3f5e8', color: '#1b6e3a', padding: '1px 7px', borderRadius: 6, fontSize: 11, fontWeight: 500 }}>played {fmtClock(pl.sec, true)} · {pl.studio}</span>}
                                          {pl === 'none' && <span style={{ marginLeft: 8, background: '#fff1d6', color: '#8a5a00', padding: '1px 7px', borderRadius: 6, fontSize: 11, fontWeight: 500 }}>no play record in this log</span>}
                                          {v && <span style={{ marginLeft: 8, background: vs?.bg ?? '#eef0f3', color: vs?.fg ?? '#666', padding: '1px 7px', borderRadius: 6, fontSize: 11, fontWeight: 500 }}>Break Check: {STATUS_TEXT[v.status] ?? v.status}</span>}
                                        </>
                                      );
                                    })()}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                  <p style={{ fontSize: 11, color: '#999' }}>
                    "Break scheduled" means RadioBOSS loaded that slot's playlist; the coloured tag is Break Check's verdict on whether it played. Passwords in the studios' switch commands are never shown.
                  </p>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
