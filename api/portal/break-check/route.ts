import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { getPresenterSummary, getStoredBreakCheck, isValidDate, melbourneNow, runBreakCheck } from '@/lib/break-check';

// Called server-to-server by the Approval Portal to show Break Check inside the
// Portal, the same way as the Weekly Overview. Same data as the Break Check page here.
//
//   GET  ?date=YYYY-MM-DD   the saved check for that day (today if no date); result is null if never checked
//   GET  ?summary=N         presenter totals for the last N days (max 90)
//   POST {date}             reads the studios' logs now, saves and returns a fresh check
//
// Auth: Authorization: Bearer <PORTAL_API_SECRET>, same as the other Portal routes.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function denied(req: NextRequest): NextResponse | null {
  const secret = process.env.PORTAL_API_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'Portal integration not configured (PORTAL_API_SECRET missing)' }, { status: 503 });
  }
  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided || !secretMatches(provided, secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}

export async function GET(req: NextRequest) {
  const no = denied(req);
  if (no) return no;
  const summaryDays = parseInt(req.nextUrl.searchParams.get('summary') || '', 10);
  if (summaryDays > 0) {
    try { return NextResponse.json({ ok: true, ...(await getPresenterSummary(Math.min(summaryDays, 90))) }); }
    catch (err: any) { return NextResponse.json({ error: err?.message ?? 'Could not load the summary' }, { status: 500 }); }
  }
  const date = req.nextUrl.searchParams.get('date') || melbourneNow().date;
  if (!isValidDate(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, date, today: melbourneNow().date, result: await getStoredBreakCheck(date) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'Could not load the check' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const no = denied(req);
  if (no) return no;
  let date = melbourneNow().date;
  try { const body = await req.json(); if (body?.date) date = String(body.date); } catch {}
  if (!isValidDate(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, date, today: melbourneNow().date, result: await runBreakCheck(date) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'The check failed' }, { status: 500 });
  }
}
