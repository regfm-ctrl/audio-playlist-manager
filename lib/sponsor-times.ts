import { sql } from '@/lib/db';
import { ensureCampaignCategoryColumns } from '@/lib/campaign-schema';
import { parseBreakDay, parseBreakTime, melbourneWallTimeToUTC } from '@/lib/break-time';
import { getMelbourneMondayDateString } from '@/lib/campaign-reshuffle';

// Each Portal-linked campaign's own break times for the current week, for the
// Portal's "When your sponsorship airs" card. Only the campaign's own times are
// returned (never other sponsors), keyed by day (0 = Sunday .. 6 = Saturday).
//
// `ready` is false until the campaign's schedule for THIS week is in place:
//  - a weekly-randomised campaign is ready once this week's reshuffle has run
//    (its last reshuffle falls in the current Melbourne Monday-to-Sunday week);
//  - any other campaign is ready as soon as it has gone live.
// A campaign that has not reached its start date is not live, so is not ready.

export type SponsorTimesCampaign = {
  campaign_id: number;
  client_id: string;
  name: string;
  status: string | null;
  start_date: string | null;
  end_date: string | null;
  randomize_weekly: boolean;
  ready: boolean;
  shuffled_at: string | null;
  days: Record<number, string[]>;
};

function formatTime(hour: number, minute: number): string {
  const period = hour >= 12 ? 'pm' : 'am';
  let h = hour % 12;
  if (h === 0) h = 12;
  return `${h}:${String(minute).padStart(2, '0')}${period}`;
}

function hasGoneLive(startDate: string | null, goLive: string | null): boolean {
  if (!startDate) return true;
  const [sy, sm, sd] = String(startDate).split('T')[0].split('-').map(Number);
  const [gh, gm] = String(goLive || '06:00').split(':').map(Number);
  if (!sy || !sm || !sd) return true;
  return melbourneWallTimeToUTC(sy, sm, sd, gh || 0, gm || 0) <= new Date();
}

export async function getSponsorTimes(): Promise<{ week_start: string; campaigns: SponsorTimesCampaign[] }> {
  await ensureCampaignCategoryColumns();
  const campaigns = (await sql`
    SELECT id, sponsor_name, status, start_date, end_date, go_live_time, randomize_weekly, last_reshuffled_at, portal_client_id
    FROM campaigns
    WHERE portal_client_id IS NOT NULL AND portal_client_id <> ''
    ORDER BY portal_client_id, id
  `) as any[];
  const weekStart = getMelbourneMondayDateString();
  if (campaigns.length === 0) return { week_start: weekStart, campaigns: [] };

  const ids = campaigns.map((c) => c.id);
  const rows = (await sql`
    SELECT campaign_id, playlist_name FROM schedules
    WHERE is_active = true AND campaign_id = ANY(${ids})
  `) as any[];

  const byCampaign = new Map<number, Map<number, Map<number, string>>>(); // campaign -> day -> minuteOfDay -> label
  for (const r of rows) {
    const day = parseBreakDay(r.playlist_name);
    const time = parseBreakTime(r.playlist_name);
    if (day === null || !time) continue;
    let days = byCampaign.get(r.campaign_id);
    if (!days) byCampaign.set(r.campaign_id, (days = new Map()));
    let slots = days.get(day);
    if (!slots) days.set(day, (slots = new Map()));
    slots.set(time.hour * 60 + time.minute, formatTime(time.hour, time.minute));
  }

  const out: SponsorTimesCampaign[] = campaigns.map((c) => {
    const live = hasGoneLive(c.start_date ?? null, c.go_live_time ?? null);
    let ready = live;
    if (live && c.randomize_weekly) {
      ready = !!c.last_reshuffled_at && getMelbourneMondayDateString(new Date(c.last_reshuffled_at)) === weekStart;
    }
    const days: Record<number, string[]> = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
    const placed = byCampaign.get(c.id);
    if (placed && live) {
      for (const [day, slots] of placed) {
        days[day] = [...slots.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
      }
    }
    return {
      campaign_id: c.id,
      client_id: String(c.portal_client_id),
      name: c.sponsor_name,
      status: c.status ?? null,
      start_date: c.start_date ? String(c.start_date).split('T')[0] : null,
      end_date: c.end_date ? String(c.end_date).split('T')[0] : null,
      randomize_weekly: !!c.randomize_weekly,
      ready,
      shuffled_at: c.last_reshuffled_at ? new Date(c.last_reshuffled_at).toISOString() : null,
      days,
    };
  });
  return { week_start: weekStart, campaigns: out };
}
