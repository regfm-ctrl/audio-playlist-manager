import { sql } from '@/lib/db';

// Adds the columns needed for business-category conflict checking.
// Safe to call on every request — IF NOT EXISTS makes it a no-op after
// the first run.
export async function ensureCampaignCategoryColumns() {
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS business_category TEXT`;
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS campaign_id INTEGER`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS booking_reference TEXT`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS booking_details TEXT`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS randomize_weekly BOOLEAN DEFAULT false`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS last_reshuffled_at TIMESTAMPTZ`;
  // When true, only breaks that start exactly on the hour (:00) may be used.
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS on_the_hour_only BOOLEAN DEFAULT false`;
  // Minimum hours between this campaign's spots on the same day (0 = no minimum).
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS min_gap_hours INTEGER DEFAULT 0`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS audio_files JSONB DEFAULT '[]'`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS go_live_time TEXT DEFAULT '06:00'`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS expiry_time TEXT DEFAULT '22:00'`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS reshuffle_lock_acquired_at TIMESTAMPTZ`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS position_type TEXT DEFAULT 'middle'`;
  await sql`ALTER TABLE schedules ADD COLUMN IF NOT EXISTS position_type TEXT DEFAULT 'middle'`;
  await sql`ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS details TEXT`;
  // System-triggered log entries (the scheduler, cron jobs) use user_id=0,
  // which isn't a real row in "users" — a strict foreign key here rejects
  // every single one of those inserts, silently, since logActivity()
  // deliberately swallows its own errors so a logging failure never
  // breaks the actual feature it's attached to. A log table shouldn't
  // require its "actor" to always be a real logged-in user.
  await sql`ALTER TABLE activity_logs DROP CONSTRAINT IF EXISTS activity_logs_user_id_fkey`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS reminders_sent JSONB DEFAULT '[]'`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS exclude_from_renewal_reminders BOOLEAN DEFAULT FALSE`;
  await sql`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `;
  // Links a campaign to its corresponding client record in the separate
  // Ad Approval Portal (SQLite, on the cPanel host) — portal_client_name
  // is a cached display copy so the UI can show it without an extra fetch,
  // refreshed whenever the link is set or changed.
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS portal_client_id TEXT`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS portal_client_name TEXT`;
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS portal_client_url TEXT`;
  // Set when a campaign was created automatically from a signed Sponsorship
  // Agreement in the Approval Portal. The unique index is what makes the
  // inbound endpoint safe to retry — the same agreement can never create
  // two campaigns, even if the Portal re-sends or two requests race.
  // (NULLs are distinct in a unique index, so ordinary campaigns are fine.)
  await sql`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS agreement_id TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS campaigns_agreement_id_uniq ON campaigns (agreement_id)`;
}
