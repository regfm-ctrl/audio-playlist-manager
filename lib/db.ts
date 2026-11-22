import { neon } from '@neondatabase/serverless';

// Never let Next.js keep a saved copy of a database answer: every query must read the live data.
const sql = neon(process.env.DATABASE_URL!, { fetchOptions: { cache: 'no-store' } });
export { sql };
