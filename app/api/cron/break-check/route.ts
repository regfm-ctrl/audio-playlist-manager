import { NextRequest, NextResponse } from 'next/server';
import { addDays, melbourneNow, runBreakCheck } from '@/lib/break-check';
import { logActivity } from '@/lib/activity';

// Daily final check of yesterday's breaks, plus a first look at today.
// Called by Vercel's cron (it sends "Authorization: Bearer <CRON_SECRET>"), and
// can also be called by the studio scheduler the same way. Add ?date=YYYY-MM-DD
// to check one particular day instead.
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const CRON_SECRET = process.env.CRON_SECRET;

export async function GET(req: NextRequest) {
  if (!CRON_SECRET || req.headers.get('authorization') !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const today = melbourneNow().date;
  const only = req.nextUrl.searchParams.get('date');
  const dates = only ? [only] : [addDays(today, -1), today];
  const out: Record<string, any> = {};
  for (const date of dates) {
    try {
      const r = await runBreakCheck(date);
      out[date] = r.summary;
      await logActivity(0, 'scheduler', 'BREAK_CHECK', '/api/cron/break-check',
        `${date}: ${r.summary.total} breaks — ${r.summary.on_time} on time, ${r.summary.late + r.summary.early} off time, ${r.summary.missed} missed, ${r.summary.off_air} off air, ${r.summary.wrong_playlist} wrong playlist`);
    } catch (err: any) {
      out[date] = { error: err?.message ?? 'failed' };
    }
  }
  return NextResponse.json({ ok: true, checked: out });
}
