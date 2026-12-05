import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server-admin';
import { createDraftForBooking } from '@/lib/services/detailed-itineraries';

export const dynamic = 'force-dynamic';

/** Departure dates the cron drafts for: today through today + 14, inclusive, ISO dates in UTC. The lower bound is what keeps trips that already departed from being backfilled. */
function getDraftWindow(now: Date): { from: string; to: string } {
  const from = now.toISOString().slice(0, 10);
  const end = new Date(`${from}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 14);
  return { from, to: end.toISOString().slice(0, 10) };
}

/**
 * Runs once daily (see vercel.json), same schedule slot as
 * payment-reminders. Creates a draft Detailed Itinerary for every booking
 * that is Confirmed + fully Paid, departs within the next 14 days (today
 * through today + 14, UTC) and does not have an itinerary yet — never sends
 * anything, never touches a booking that is unpaid, partially paid,
 * cancelled/completed, deleted, or already departed.
 *
 * Why a window and not an exact "14 days from today" match: a booking that
 * only became fully paid after its own 14-day date (e.g. BK-2026-00008,
 * paid in full 7 days before departure) would never match an exact-date
 * check again and would never get an itinerary. Every daily run now
 * re-evaluates everything still inside the 14-day window, so a late payer
 * gets a draft on the next run.
 *
 * Idempotency: safe to run any number of times. Bookings that already have
 * an itinerary are skipped up front, and createDraftForBooking() is itself
 * idempotent — backed by the `detailed_itineraries_one_per_booking` unique
 * constraint in the database, not just the "no existing row" check — so even
 * two overlapping runs end in the same state as one.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  if (process.env.CRON_SECRET) {
    if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  } else {
    // No secret configured — refuse to run rather than generate drafts
    // from an unauthenticated endpoint anyone could hit. Same posture as
    // payment-reminders.
    return NextResponse.json({ error: 'CRON_SECRET is not configured.' }, { status: 500 });
  }

  const supabase = createAdminClient();

  const { from, to } = getDraftWindow(new Date());

  // Only `status = 'confirmed'` AND `payment_status = 'paid'` — explicitly
  // excludes unpaid, partial, cancelled and completed bookings. Partially
  // paid bookings are deliberately NOT drafted. The lower bound (today)
  // means a trip that has already departed is never backfilled.
  const { data: bookings, error } = await supabase
    .from('bookings')
    .select('id, booking_number, travel_start_date')
    .eq('status', 'confirmed')
    .eq('payment_status', 'paid')
    .gte('travel_start_date', from)
    .lte('travel_start_date', to)
    .is('deleted_at', null)
    .order('travel_start_date', { ascending: true });

  if (error) {
    console.error('[detailed-itineraries cron] failed to load bookings', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Skip bookings that already have an itinerary (in any status) without
  // attempting an insert; createDraftForBooking() below remains the
  // race-safe backstop.
  const ids = (bookings ?? []).map((b) => b.id as string);
  const existingIds = new Set<string>();
  if (ids.length > 0) {
    const { data: existing, error: existingError } = await supabase
      .from('detailed_itineraries')
      .select('booking_id')
      .in('booking_id', ids);
    if (existingError) {
      console.error('[detailed-itineraries cron] failed to load existing itineraries', existingError);
      return NextResponse.json({ error: existingError.message }, { status: 500 });
    }
    for (const row of existing ?? []) existingIds.add(row.booking_id as string);
  }

  const results: { bookingId: string; bookingNumber: string; outcome: string }[] = [];

  for (const booking of bookings ?? []) {
    if (existingIds.has(booking.id as string)) {
      results.push({ bookingId: booking.id, bookingNumber: booking.booking_number, outcome: 'already_existed' });
      continue;
    }
    try {
      // actingUserId = null: this is a system-generated draft, not
      // attributable to a specific logged-in agent — createDraftForBooking
      // skips the audit-log write in that case (there's no user to blame
      // it on) but the row's own created_by stays null, which is itself
      // the signal that automation created it.
      const { created } = await createDraftForBooking(supabase, booking.id, null);
      results.push({
        bookingId: booking.id,
        bookingNumber: booking.booking_number,
        outcome: created ? 'draft_created' : 'already_existed',
      });
    } catch (err) {
      results.push({
        bookingId: booking.id,
        bookingNumber: booking.booking_number,
        outcome: `failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      });
    }
  }

  return NextResponse.json({ checked: bookings?.length ?? 0, targetDate: to, results });
}
