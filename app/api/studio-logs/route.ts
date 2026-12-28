import { NextRequest, NextResponse } from 'next/server';
import { verifyToken } from '@/lib/auth';
import { isValidDate, melbourneNow } from '@/lib/break-check';
import { loadStudioLogs } from '@/lib/studio-log';

// Admin only. GET ?date=YYYY-MM-DD returns that day's two studio logs as a plain list of events.
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const token = req.cookies.get('token')?.value;
  const user = token ? await verifyToken(token) : null;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role !== 'admin') return NextResponse.json({ error: 'Forbidden — admin access required' }, { status: 403 });

  const date = req.nextUrl.searchParams.get('date') || melbourneNow().date;
  if (!isValidDate(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
  try {
    return NextResponse.json({ ...(await loadStudioLogs(date)), today: melbourneNow().date });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'Could not read the logs' }, { status: 500 });
  }
}
