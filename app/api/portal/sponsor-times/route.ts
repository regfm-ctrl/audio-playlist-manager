import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { getSponsorTimes } from '@/lib/sponsor-times';

// Read-only. Called server-to-server by the Approval Portal to show a client
// their own break times for the current week ("When your sponsorship airs").
// Only campaigns linked to a Portal client are returned, and only that
// campaign's own times: never other sponsors.
//
// Auth: Authorization: Bearer <PORTAL_API_SECRET>, same as the other Portal routes.

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const secret = process.env.PORTAL_API_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'Portal integration not configured (PORTAL_API_SECRET missing)' }, { status: 503 });
  }
  const header = req.headers.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided || !secretMatches(provided, secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const data = await getSponsorTimes();
    return NextResponse.json({ ok: true, ...data });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'Could not load the sponsor times' }, { status: 500 });
  }
}
