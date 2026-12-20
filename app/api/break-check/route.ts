import { NextRequest, NextResponse } from 'next/server';
import { verifyToken } from '@/lib/auth';
import { getPresenterSummary, getStoredBreakCheck, isValidDate, melbourneNow, runBreakCheck } from '@/lib/break-check';

// Admin only. GET returns the saved check for a date (or null).
// POST {date} reads the studios' logs now and saves a fresh check.
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function adminOnly(req: NextRequest) {
  const token = req.cookies.get('token')?.value;
  const user = token ? await verifyToken(token) : null;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role !== 'admin') return NextResponse.json({ error: 'Forbidden — admin access required' }, { status: 403 });
  return null;
}

export async function GET(req: NextRequest) {
  const denied = await adminOnly(req);
  if (denied) return denied;
  const summaryDays = parseInt(req.nextUrl.searchParams.get('summary') || '', 10);
  if (summaryDays > 0) {
    try { return NextResponse.json(await getPresenterSummary(Math.min(summaryDays, 90))); }
    catch (err: any) { return NextResponse.json({ error: err?.message ?? 'Could not load the summary' }, { status: 500 }); }
  }
  const date = req.nextUrl.searchParams.get('date') || melbourneNow().date;
  if (!isValidDate(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
  try {
    return NextResponse.json({ date, today: melbourneNow().date, result: await getStoredBreakCheck(date) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'Could not load the check' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const denied = await adminOnly(req);
  if (denied) return denied;
  let date = melbourneNow().date;
  try { const body = await req.json(); if (body?.date) date = String(body.date); } catch {}
  if (!isValidDate(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
  try {
    return NextResponse.json({ date, today: melbourneNow().date, result: await runBreakCheck(date) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'The check failed' }, { status: 500 });
  }
}
