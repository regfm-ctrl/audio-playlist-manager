import { NextRequest, NextResponse } from 'next/server';
import { verifyToken } from '@/lib/auth';
import { getWeeklyOverview, overviewMeta } from '@/lib/schedule-overview';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const token = req.cookies.get('token')?.value;
  const user = token ? await verifyToken(token) : null;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const overview = await getWeeklyOverview();
  return NextResponse.json(overview, { headers: { 'X-Overview-Meta': JSON.stringify(overviewMeta(overview)) } });
}
