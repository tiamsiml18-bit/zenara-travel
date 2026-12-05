import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;

// A small stateful in-memory stand-in for the three queries the cron runs, so
// the tests exercise the real filtering (status, payment, dates, deleted,
// existing itinerary) and the real createDraftForBooking() — not just the
// shape of the calls.
const db = vi.hoisted(() => ({ bookings: [] as Row[], itineraries: [] as Row[], inserts: 0 }));

vi.mock('@/lib/supabase/server-admin', () => {
  function bookingsQuery() {
    const filters: ((r: Row) => boolean)[] = [];
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (col: string, v: unknown) => (filters.push((r) => r[col] === v), q),
      gte: (col: string, v: string) => (filters.push((r) => (r[col] as string) >= v), q),
      lte: (col: string, v: string) => (filters.push((r) => (r[col] as string) <= v), q),
      is: (col: string, v: unknown) => (filters.push((r) => (r[col] ?? null) === v), q),
      order: async () => ({ data: db.bookings.filter((r) => filters.every((f) => f(r))), error: null }),
    };
    return q;
  }
  function itinerariesQuery() {
    let mode: 'list' | 'one' = 'list';
    let bookingId: string | undefined;
    let inIds: string[] | undefined;
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (_c: string, v: string) => ((bookingId = v), (mode = 'one'), q),
      in: async (_c: string, ids: string[]) => ((inIds = ids), { data: db.itineraries.filter((r) => inIds!.includes(r.booking_id as string)), error: null }),
      maybeSingle: async () => ({ data: db.itineraries.find((r) => r.booking_id === bookingId) ?? null, error: null }),
      single: async () => ({ data: db.itineraries.find((r) => r.booking_id === bookingId) ?? null, error: null }),
      insert: (row: Row) => ({
        select: () => ({
          single: async () => {
            // Mirrors the detailed_itineraries_one_per_booking unique constraint.
            if (db.itineraries.some((r) => r.booking_id === row.booking_id)) {
              return { data: null, error: { code: '23505', message: 'duplicate key' } };
            }
            db.inserts += 1;
            const created = { id: `di-${db.itineraries.length + 1}`, ...row };
            db.itineraries.push(created);
            return { data: { id: created.id }, error: null };
          },
        }),
      }),
    };
    return q;
  }
  return {
    createAdminClient: () => ({
      from: (table: string) => (table === 'bookings' ? bookingsQuery() : itinerariesQuery()),
    }),
  };
});

import { GET } from '../route';

const NOW = new Date('2026-12-05T02:00:00Z'); // the real cron slot: 02:00 UTC

function booking(overrides: Row): Row {
  return { id: `b-${overrides.booking_number}`, status: 'confirmed', payment_status: 'paid', deleted_at: null, ...overrides };
}

async function runCron() {
  const res = await GET(new NextRequest('http://localhost/api/cron/detailed-itineraries', { headers: { authorization: 'Bearer secret' } }));
  return { status: res.status, body: await res.json() };
}

describe('detailed-itineraries cron', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    process.env.CRON_SECRET = 'secret';
    db.bookings = [];
    db.itineraries = [];
    db.inserts = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects a request without the cron secret', async () => {
    const res = await GET(new NextRequest('http://localhost/api/cron/detailed-itineraries'));
    expect(res.status).toBe(401);
  });

  it('keeps the existing response format: targetDate is still today + 14 days', async () => {
    const { body } = await runCron();
    expect(body).toEqual({ checked: 0, targetDate: '2026-12-19', results: [] });
  });

  it('REGRESSION: drafts a booking that became fully paid after its original 14-day date (BK-2026-00008: departs in 7 days)', async () => {
    db.bookings = [booking({ booking_number: 'BK-2026-00008', travel_start_date: '2026-12-12' })];
    const { body } = await runCron();
    expect(body.results).toEqual([{ bookingId: 'b-BK-2026-00008', bookingNumber: 'BK-2026-00008', outcome: 'draft_created' }]);
    expect(db.itineraries).toHaveLength(1);
    expect(db.itineraries[0]).toMatchObject({ booking_id: 'b-BK-2026-00008', created_by: null });
  });

  it('still drafts a booking exactly 14 days out, and one departing today', async () => {
    db.bookings = [
      booking({ booking_number: 'BK-A', travel_start_date: '2026-12-19' }),
      booking({ booking_number: 'BK-B', travel_start_date: '2026-12-05' }),
    ];
    await runCron();
    expect(db.itineraries.map((r) => r.booking_id).sort()).toEqual(['b-BK-A', 'b-BK-B']);
  });

  it('does not draft a booking departing 15+ days out', async () => {
    db.bookings = [booking({ booking_number: 'BK-FAR', travel_start_date: '2026-12-20' })];
    await runCron();
    expect(db.itineraries).toHaveLength(0);
  });

  it('does not backfill past trips (departed yesterday, last week, two months ago)', async () => {
    db.bookings = [
      booking({ booking_number: 'BK-P1', travel_start_date: '2026-12-04' }),
      booking({ booking_number: 'BK-P2', travel_start_date: '2026-11-28' }),
      booking({ booking_number: 'BK-P3', travel_start_date: '2026-10-04' }),
    ];
    const { body } = await runCron();
    expect(db.itineraries).toHaveLength(0);
    expect(body.checked).toBe(0);
  });

  it('does not draft completed, cancelled, pending, unpaid, partially paid or deleted bookings', async () => {
    db.bookings = [
      booking({ booking_number: 'BK-C1', travel_start_date: '2026-12-10', status: 'completed' }),
      booking({ booking_number: 'BK-C2', travel_start_date: '2026-12-10', status: 'cancelled' }),
      booking({ booking_number: 'BK-C3', travel_start_date: '2026-12-10', status: 'pending' }),
      booking({ booking_number: 'BK-U', travel_start_date: '2026-12-10', payment_status: 'unpaid' }),
      booking({ booking_number: 'BK-PP', travel_start_date: '2026-12-10', payment_status: 'partial' }),
      booking({ booking_number: 'BK-D', travel_start_date: '2026-12-10', deleted_at: '2026-12-01T00:00:00Z' }),
    ];
    await runCron();
    expect(db.itineraries).toHaveLength(0);
  });

  it('never creates a duplicate: repeated runs leave exactly one itinerary per booking', async () => {
    db.bookings = [
      booking({ booking_number: 'BK-1', travel_start_date: '2026-12-08' }),
      booking({ booking_number: 'BK-2', travel_start_date: '2026-12-12' }),
    ];
    const first = await runCron();
    const second = await runCron();
    const third = await runCron();
    expect(first.body.results.map((r: { outcome: string }) => r.outcome)).toEqual(['draft_created', 'draft_created']);
    expect(second.body.results.map((r: { outcome: string }) => r.outcome)).toEqual(['already_existed', 'already_existed']);
    expect(third.body.results.map((r: { outcome: string }) => r.outcome)).toEqual(['already_existed', 'already_existed']);
    expect(db.itineraries).toHaveLength(2);
    expect(db.inserts).toBe(2);
  });

  it('leaves an existing itinerary alone whatever its status (e.g. already sent)', async () => {
    db.bookings = [booking({ booking_number: 'BK-S', travel_start_date: '2026-12-08' })];
    db.itineraries = [{ id: 'di-existing', booking_id: 'b-BK-S', status: 'sent' }];
    const { body } = await runCron();
    expect(body.results[0].outcome).toBe('already_existed');
    expect(db.itineraries).toEqual([{ id: 'di-existing', booking_id: 'b-BK-S', status: 'sent' }]);
    expect(db.inserts).toBe(0);
  });

  it('treats a unique-constraint race (another run inserted first) as success, not a failure', async () => {
    db.bookings = [booking({ booking_number: 'BK-R', travel_start_date: '2026-12-08' })];
    // The pre-check sees nothing, but the row appears before our insert — as in two overlapping runs.
    const realPush = db.itineraries.push.bind(db.itineraries);
    let injected = false;
    db.itineraries.push = (...rows: Row[]) => realPush(...rows);
    const originalFind = db.itineraries.find.bind(db.itineraries);
    db.itineraries.find = ((fn: (r: Row) => boolean) => {
      const hit = originalFind(fn);
      if (!injected && hit === undefined) {
        injected = true; // first lookup (inside createDraftForBooking) misses…
        realPush({ id: 'di-race', booking_id: 'b-BK-R' }); // …then the other run wins the insert
        return undefined;
      }
      return hit;
    }) as typeof db.itineraries.find;
    const { body } = await runCron();
    expect(body.results[0].outcome).toBe('already_existed');
    expect(db.itineraries).toHaveLength(1);
  });
});
