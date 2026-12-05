import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/services/audit', () => ({ writeAudit: vi.fn(async () => {}) }));

import {
  pickSourceVersionId,
  alignRows,
  buildEffectiveTripContent,
  planTripDetailsSave,
  saveTripDetails,
  resetTripSections,
  updateOperationalFields,
  replaceFlightDetails,
  replaceDailyDetails,
  replaceTransfers,
  transitionStatus,
  statusAfterEdit,
  getInheritedQuotationData,
  type InheritedQuotationData,
  type ItineraryEditColumns,
} from '../detailed-itineraries';
import { getDetailedItineraryPdfData } from '../pdf-data';
import { editStatusNotice, type TripDetailsInput, type DetailedItineraryStatus } from '@/lib/validation/detailed-itinerary';

const ITIN_ID = '11111111-1111-4111-8111-111111111111';

// ---------------------------------------------------------------------------
// A tiny in-memory Supabase stand-in that records every write, so the tests
// can prove an edit only ever touches the itinerary's own tables.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown>;
function makeDb(tables: Record<string, Row[]>) {
  const writes: { table: string; op: 'update' | 'insert' | 'delete'; payload?: unknown }[] = [];
  const client = {
    from(table: string) {
      let rows = tables[table] ?? [];
      let pendingUpdate: unknown = null;
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (col: string, v: unknown) => ((rows = rows.filter((r) => r[col] === v)), q),
        is: () => q,
        in: () => q,
        order: () => q,
        limit: () => q,
        single: async () => ({ data: rows[0] ?? null, error: rows[0] ? null : { message: 'not found' } }),
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        update: (payload: unknown) => (writes.push({ table, op: 'update', payload }), (pendingUpdate = payload), q),
        insert: async (payload: unknown) => (writes.push({ table, op: 'insert', payload }), { error: null }),
        delete: () => (writes.push({ table, op: 'delete' }), q),
        then: (resolve: (v: unknown) => unknown) => {
          // Applies a pending update to the matched rows, so later reads see the new state.
          if (pendingUpdate) for (const r of rows) Object.assign(r, pendingUpdate as Row);
          return resolve({ data: rows, error: null });
        },
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { client, writes };
}

function baseTables(overrides: Record<string, Row[]> = {}): Record<string, Row[]> {
  return {
    bookings: [
      {
        id: 'bk1', booking_number: 'BK-2026-00011', status: 'confirmed', payment_status: 'paid', destination: 'Bangkok',
        travel_start_date: '2026-12-08', travel_end_date: '2026-12-11', total_amount: '221557.52',
        quotation_id: 'q1', quotation_version_id: 'v2', deleted_at: null,
        client: { id: 'c1', full_name: 'Amaury', email: null, mobile_number: null, whatsapp_number: null },
        agent: { id: 'a1', full_name: 'Agent', email: null, phone: null },
      },
    ],
    quotation_versions: [
      { id: 'v1', quotation_id: 'q1', version_number: 1, status: 'sent', hotel_name: 'Lucky Green View', destination: 'Bangkok', travel_start_date: '2026-12-08', travel_end_date: '2026-12-12', num_adults: 5, num_children: 0 },
      { id: 'v2', quotation_id: 'q1', version_number: 2, status: 'sent', hotel_name: 'Lucky Green View', destination: 'Bangkok', travel_start_date: '2026-12-08', travel_end_date: '2026-12-11', num_adults: 5, num_children: 0 },
      { id: 'v4', quotation_id: 'q1', version_number: 4, status: 'sent', hotel_name: 'Grand Alpine Hotel', destination: 'Bangkok', travel_start_date: '2026-12-08', travel_end_date: '2026-12-11', num_adults: 5, num_children: 0 },
      { id: 'v5', quotation_id: 'q1', version_number: 5, status: 'draft', hotel_name: 'UNSENT DRAFT HOTEL', destination: 'Bangkok', travel_start_date: '2026-12-08', travel_end_date: '2026-12-11', num_adults: 5, num_children: 0 },
    ],
    quotations: [{ id: 'q1', quotation_number: 'QT-2026-01515', package_id: null, package: null }],
    quotation_itinerary_days: [
      { id: 'd-v4-1', quotation_version_id: 'v4', day_number: 1, day_date: '2026-12-08', title: 'Arrival', description: 'Welcome', activities: ['Transfer'] },
      { id: 'd-v4-2', quotation_version_id: 'v4', day_number: 2, day_date: '2026-12-09', title: 'City tour', description: null, activities: ['Temple'] },
    ],
    quotation_inclusions: [
      { quotation_version_id: 'v4', item: 'Airfare', sort_order: 0 },
      { quotation_version_id: 'v4', item: 'Hotel', sort_order: 1 },
    ],
    quotation_exclusions: [{ quotation_version_id: 'v4', item: 'Tips', sort_order: 0 }],
    quotation_flight_segments: [
      { id: 'f-v4-1', quotation_version_id: 'v4', airline: '5J', flight_number: '5J 391', departure: 'MNL', arrival: 'BKK', departure_time: '08:00', arrival_time: '11:00', route: 'MNL-BKK', sort_order: 0 },
    ],
    detailed_itineraries: [
      { id: ITIN_ID, booking_id: 'bk1', status: 'draft', hotel_name_override: null, cabin_baggage: null, checked_baggage: null, inclusions_override: null, exclusions_override: null, flights_override: null, days_override: null, edited_source_version_id: null },
    ],
    ...overrides,
  };
}

async function inheritedFor(tables = baseTables()): Promise<InheritedQuotationData> {
  return getInheritedQuotationData(makeDb(tables).client, 'bk1');
}

const noEdits: ItineraryEditColumns = {
  hotel_name_override: null, cabin_baggage: null, checked_baggage: null, inclusions_override: null,
  exclusions_override: null, flights_override: null, days_override: null, edited_source_version_id: null,
};

function inputFrom(inherited: InheritedQuotationData, patch: Partial<TripDetailsInput> = {}): TripDetailsInput {
  return {
    detailedItineraryId: ITIN_ID,
    hotelName: inherited.trip.hotelName ?? '',
    cabinBaggage: '',
    checkedBaggage: '',
    inclusions: inherited.inclusions,
    exclusions: inherited.exclusions,
    flights: inherited.flightSegments.map((f) => ({ airline: f.airline, flightNumber: f.flightNumber, route: f.route, departure: f.departure, arrival: f.arrival, departureTime: f.departureTime, arrivalTime: f.arrivalTime, bookingReference: '', terminal: '', specialInstructions: '' })),
    days: inherited.itinerary.map((d) => ({ dayNumber: d.dayNumber, dayDate: d.dayDate, title: d.title, description: d.description ?? '', activities: d.activities, pickupTime: '', meetingPoint: '', meals: '', freeTime: '', operationalNotes: '' })),
    ...patch,
  };
}

describe('pickSourceVersionId — which quotation version an itinerary reads from', () => {
  const v = (id: string, n: number, status: string) => ({ id, version_number: n, status });

  it('uses the latest SENT version', () => {
    expect(pickSourceVersionId([v('a', 1, 'sent'), v('b', 2, 'sent'), v('c', 3, 'sent')], 'a')).toBe('c');
  });
  it('counts a CONFIRMED version too', () => {
    expect(pickSourceVersionId([v('a', 1, 'sent'), v('b', 2, 'confirmed')], 'a')).toBe('b');
  });
  it('never uses an unsent draft, even when it is the newest (BK-2026-00010 case)', () => {
    expect(pickSourceVersionId([v('booking', 1, 'sent'), v('draft', 2, 'draft')], 'booking')).toBe('booking');
  });
  it('skips a newer draft and uses the latest sent version below it', () => {
    expect(pickSourceVersionId([v('a', 1, 'sent'), v('b', 2, 'sent'), v('c', 3, 'draft')], 'a')).toBe('b');
  });
  it("falls back to the booking's own version when no version is sent or confirmed", () => {
    expect(pickSourceVersionId([v('a', 1, 'draft'), v('b', 2, 'draft')], 'booking-version')).toBe('booking-version');
    expect(pickSourceVersionId([], 'booking-version')).toBe('booking-version');
  });
  it('is not fooled by list order', () => {
    expect(pickSourceVersionId([v('c', 3, 'sent'), v('a', 1, 'sent'), v('b', 2, 'sent')], 'a')).toBe('c');
  });
});

describe('getInheritedQuotationData — applies the rule to real-shaped data', () => {
  it('reads the latest sent version (hotel follows the quotation revision) and ignores the unsent draft', async () => {
    const inherited = await inheritedFor();
    expect(inherited.sourceVersion).toEqual({ id: 'v4', versionNumber: 4, isBookingVersion: false });
    expect(inherited.trip.hotelName).toBe('Grand Alpine Hotel');
    expect(inherited.trip.hotelName).not.toBe('UNSENT DRAFT HOTEL');
  });
});

describe('alignRows — keeps saved operational details when the source version changes', () => {
  const stored = (id: string, key: string, position: number, row: string) => ({ id, key, position, row });

  it('matches by id when the version did not change', () => {
    const out = alignRows([stored('f1', 'AA1', 0, 'PNR-1')], [{ id: 'f1', key: 'AA1', position: 0 }]);
    expect(out.get('f1')).toBe('PNR-1');
  });
  it('re-keys to the new version by flight number even if the order changed', () => {
    const out = alignRows(
      [stored('old-1', '5J391', 0, 'PNR-A'), stored('old-2', '5J392', 1, 'PNR-B')],
      [{ id: 'new-1', key: '5J392', position: 0 }, { id: 'new-2', key: '5J391', position: 1 }]
    );
    expect(out.get('new-1')).toBe('PNR-B');
    expect(out.get('new-2')).toBe('PNR-A');
  });
  it('falls back to position when the flight number itself was changed', () => {
    const out = alignRows([stored('old-1', '5J391', 0, 'PNR-A')], [{ id: 'new-1', key: '5J999', position: 0 }]);
    expect(out.get('new-1')).toBe('PNR-A');
  });
  it('uses each saved row once', () => {
    const out = alignRows([stored('old', 'X', 0, 'only')], [{ id: 'n1', key: 'X', position: 0 }, { id: 'n2', key: 'X', position: 0 }]);
    expect([...out.values()]).toEqual(['only']);
  });
});

describe('buildEffectiveTripContent', () => {
  it('follows the quotation when nothing has been edited', async () => {
    const inherited = await inheritedFor();
    const e = buildEffectiveTripContent(inherited, noEdits, [], []);
    expect(e.hotelName).toBe('Grand Alpine Hotel');
    expect(e.inclusions).toEqual(['Airfare', 'Hotel']);
    expect(e.flights[0]).toMatchObject({ flightNumber: '5J 391', departureTime: '08:00' });
    expect(e.customized).toEqual({ hotelName: false, inclusions: false, exclusions: false, flights: false, days: false });
    expect(e.quotationChangedSinceEdit).toBe(false);
  });

  it("lays the agent's edits over the quotation, section by section, and keeps baggage", async () => {
    const inherited = await inheritedFor();
    const e = buildEffectiveTripContent(
      inherited,
      {
        ...noEdits,
        hotel_name_override: 'Edited Hotel',
        cabin_baggage: '7kg',
        checked_baggage: '20kg',
        inclusions_override: ['Only this'],
        flights_override: [{ airline: 'PR', flightNumber: 'PR 100', route: 'MNL-NRT', departure: 'MNL', arrival: 'NRT', departureTime: '09:00', arrivalTime: '14:00', bookingReference: 'ABC123' }],
        edited_source_version_id: 'v4',
      },
      [],
      []
    );
    expect(e.hotelName).toBe('Edited Hotel');
    expect([e.cabinBaggage, e.checkedBaggage]).toEqual(['7kg', '20kg']);
    expect(e.inclusions).toEqual(['Only this']);
    expect(e.exclusions).toEqual(['Tips']); // untouched section still follows the quotation
    expect(e.flights).toHaveLength(1);
    expect(e.flights[0]).toMatchObject({ flightNumber: 'PR 100', bookingReference: 'ABC123' });
    expect(e.days[0]!.title).toBe('Arrival');
    expect(e.customized).toMatchObject({ hotelName: true, inclusions: true, exclusions: false, flights: true, days: false });
  });

  it('keeps edits when the quotation is revised, and flags that it changed', async () => {
    const inherited = await inheritedFor(); // source is now v4
    const e = buildEffectiveTripContent(inherited, { ...noEdits, hotel_name_override: 'My hotel', edited_source_version_id: 'v2' }, [], []);
    expect(e.hotelName).toBe('My hotel'); // not overwritten by "Grand Alpine Hotel"
    expect(e.quotationChangedSinceEdit).toBe(true);
  });

  it('merges saved operational details for sections that still follow the quotation', async () => {
    const inherited = await inheritedFor();
    const e = buildEffectiveTripContent(
      inherited,
      noEdits,
      [{ quotation_flight_segment_id: 'f-v4-1', booking_reference: 'PNR9', terminal: 'T3', special_instructions: null }],
      [{ quotation_itinerary_day_id: 'd-v4-1', pickup_time: '06:00', meeting_point: 'Lobby', meals: null, free_time: null, operational_notes: null }]
    );
    expect(e.flights[0]).toMatchObject({ bookingReference: 'PNR9', terminal: 'T3' });
    expect(e.days[0]).toMatchObject({ pickupTime: '06:00', meetingPoint: 'Lobby' });
  });
});

describe('planTripDetailsSave — only real edits are stored', () => {
  it('saving without changes stores NO overrides (nothing freezes by accident)', async () => {
    const inherited = await inheritedFor();
    const plan = planTripDetailsSave(inputFrom(inherited), inherited);
    expect(plan).toMatchObject({ hotelNameOverride: null, inclusionsOverride: null, exclusionsOverride: null, flightsOverride: null, daysOverride: null });
    expect(plan.flightDetailRows).toHaveLength(1);
    expect(plan.dayDetailRows).toHaveLength(2);
  });

  it('stores only the sections that differ', async () => {
    const inherited = await inheritedFor();
    const plan = planTripDetailsSave(inputFrom(inherited, { hotelName: 'Another Hotel', inclusions: ['Airfare'], cabinBaggage: ' 7kg ', checkedBaggage: '' }), inherited);
    expect(plan.hotelNameOverride).toBe('Another Hotel');
    expect(plan.inclusionsOverride).toEqual(['Airfare']);
    expect(plan.exclusionsOverride).toBeNull();
    expect(plan.flightsOverride).toBeNull();
    expect(plan.cabinBaggage).toBe('7kg');
    expect(plan.checkedBaggage).toBeNull();
  });

  it('a changed flight number or schedule customizes flights and carries the operational fields with it', async () => {
    const inherited = await inheritedFor();
    const input = inputFrom(inherited);
    input.flights[0] = { ...input.flights[0]!, flightNumber: '5J 999', departureTime: '10:30', bookingReference: 'PNR1' };
    const plan = planTripDetailsSave(input, inherited);
    expect(plan.flightsOverride).toEqual([expect.objectContaining({ flightNumber: '5J 999', departureTime: '10:30', bookingReference: 'PNR1' })]);
    expect(plan.flightDetailRows).toBeNull();
  });

  it('an edited day description or activity customizes the daily itinerary', async () => {
    const inherited = await inheritedFor();
    const input = inputFrom(inherited);
    input.days[1] = { ...input.days[1]!, description: 'Added by agent', activities: ['Temple', 'Market'] };
    const plan = planTripDetailsSave(input, inherited);
    expect(plan.daysOverride).toHaveLength(2);
    expect(plan.daysOverride![1]).toMatchObject({ description: 'Added by agent', activities: ['Temple', 'Market'] });
    expect(plan.dayDetailRows).toBeNull();
  });

  it('editing the operational fields only (PNR, pickup time) does not freeze flights or days', async () => {
    const inherited = await inheritedFor();
    const input = inputFrom(inherited);
    input.flights[0] = { ...input.flights[0]!, bookingReference: 'PNR1' };
    input.days[0] = { ...input.days[0]!, pickupTime: '05:30' };
    const plan = planTripDetailsSave(input, inherited);
    expect(plan.flightsOverride).toBeNull();
    expect(plan.daysOverride).toBeNull();
    expect(plan.flightDetailRows![0]).toMatchObject({ quotationFlightSegmentId: 'f-v4-1', bookingReference: 'PNR1' });
    expect(plan.dayDetailRows![0]).toMatchObject({ quotationItineraryDayId: 'd-v4-1', pickupTime: '05:30' });
  });
});

describe('saving edits never touches quotations, quotation versions, bookings or payments', () => {
  const FORBIDDEN = ['quotations', 'quotation_versions', 'quotation_inclusions', 'quotation_exclusions', 'quotation_flight_segments', 'quotation_itinerary_days', 'bookings', 'payments'];

  it('saveTripDetails writes only to the itinerary tables and records the source version', async () => {
    const { client, writes } = makeDb(baseTables());
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel', cabinBaggage: '7kg', checkedBaggage: '23kg' }), 'user-1');

    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(FORBIDDEN).not.toContain(w.table);
      expect(w.table).toMatch(/^detailed_itinerar/);
    }
    const parentUpdate = writes.find((w) => w.table === 'detailed_itineraries' && w.op === 'update')!;
    expect(parentUpdate.payload).toMatchObject({
      hotel_name_override: 'Edited Hotel',
      cabin_baggage: '7kg',
      checked_baggage: '23kg',
      inclusions_override: null,
      edited_source_version_id: 'v4',
    });
  });

  it('a sent itinerary moves to "updated" when edited, exactly like the existing operational edits', async () => {
    const tables = baseTables({ detailed_itineraries: [{ id: ITIN_ID, booking_id: 'bk1', status: 'sent' }] });
    const { client, writes } = makeDb(tables);
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel' }), 'user-1');
    const parentUpdate = writes.find((w) => w.table === 'detailed_itineraries' && w.op === 'update')!;
    expect(parentUpdate.payload).toMatchObject({ status: 'updated' });
  });

  it('a draft keeps its status when edited (the workflow is unchanged)', async () => {
    const { client, writes } = makeDb(baseTables());
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel' }), 'user-1');
    const parentUpdate = writes.find((w) => w.table === 'detailed_itineraries' && w.op === 'update')!;
    expect(parentUpdate.payload).not.toHaveProperty('status');
  });

  it('resetTripSections clears only the chosen section and touches only the itinerary', async () => {
    const tables = baseTables({
      detailed_itineraries: [{ id: ITIN_ID, booking_id: 'bk1', status: 'draft', hotel_name_override: 'Mine', inclusions_override: ['x'], exclusions_override: null, flights_override: null, days_override: null }],
    });
    const { client, writes } = makeDb(tables);
    await resetTripSections(client, ITIN_ID, ['hotelName'], 'user-1');
    const parentUpdate = writes.find((w) => w.table === 'detailed_itineraries' && w.op === 'update')!;
    expect(parentUpdate.payload).toEqual({ hotel_name_override: null });
    expect(writes.every((w) => w.table === 'detailed_itineraries')).toBe(true);
  });
});

describe('the PDF data reflects the edited information', () => {
  it('uses the edited hotel, baggage, inclusions and flights — not the quotation values', async () => {
    const tables = baseTables({
      detailed_itineraries: [
        {
          id: ITIN_ID, booking_id: 'bk1', status: 'draft', sent_at: null,
          hotel_name_override: 'Edited Hotel', cabin_baggage: '7kg', checked_baggage: '20kg',
          inclusions_override: ['Edited inclusion'], exclusions_override: null,
          flights_override: [{ airline: 'PR', flightNumber: 'PR 100', route: 'MNL-NRT', departure: 'MNL', arrival: 'NRT', departureTime: '09:00', arrivalTime: '14:00' }],
          days_override: null, edited_source_version_id: 'v4',
        },
      ],
      agency_settings: [{ agency_name: 'Zenara' }],
    });
    const data = await getDetailedItineraryPdfData(makeDb(tables).client, ITIN_ID);
    expect(data.hotel.name).toBe('Edited Hotel');
    expect(data.baggage).toEqual({ cabin: '7kg', checked: '20kg' });
    expect(data.inclusions).toEqual(['Edited inclusion']);
    expect(data.exclusions).toEqual(['Tips']);
    expect(data.flightSegments).toHaveLength(1);
    expect(data.flightSegments[0]).toMatchObject({ flightNumber: 'PR 100', departureTime: '09:00' });
    expect(data.itinerary.map((d) => d.title)).toEqual(['Arrival', 'City tour']);
  });

  it('shows the quotation as-is (on the latest sent version) when nothing was edited', async () => {
    const tables = baseTables({
      detailed_itineraries: [{ id: ITIN_ID, booking_id: 'bk1', status: 'draft', sent_at: null }],
      agency_settings: [{ agency_name: 'Zenara' }],
    });
    const data = await getDetailedItineraryPdfData(makeDb(tables).client, ITIN_ID);
    expect(data.hotel.name).toBe('Grand Alpine Hotel');
    expect(data.baggage).toEqual({ cabin: null, checked: null });
    expect(data.inclusions).toEqual(['Airfare', 'Hotel']);
  });
});

// ---------------------------------------------------------------------------
// Approval workflow: editing an APPROVED itinerary sends it back for review;
// editing a SENT one marks it Updated; everything else is unchanged.
// ---------------------------------------------------------------------------
describe('editing and the approval workflow', () => {
  const ALL: DetailedItineraryStatus[] = ['draft', 'ready_for_review', 'approved', 'sent', 'updated'];

  it('statusAfterEdit: approved → ready_for_review, sent → updated, all others unchanged', () => {
    expect(statusAfterEdit('approved')).toBe('ready_for_review');
    expect(statusAfterEdit('sent')).toBe('updated');
    expect(statusAfterEdit('draft')).toBe('draft');
    expect(statusAfterEdit('ready_for_review')).toBe('ready_for_review');
    expect(statusAfterEdit('updated')).toBe('updated');
  });

  it('only approved and sent itineraries tell the agent that the status changed', () => {
    expect(editStatusNotice('approved')).toMatch(/back in Ready for Review.*Approve the updated version again/);
    expect(editStatusNotice('sent')).toMatch(/marked Updated/);
    for (const s of ['draft', 'ready_for_review', 'updated'] as const) expect(editStatusNotice(s)).toBeNull();
  });

  function itineraryWith(status: DetailedItineraryStatus) {
    const row: Row = { id: ITIN_ID, booking_id: 'bk1', status, approved_by: 'u-approver', approved_at: '2026-12-01T00:00:00Z' };
    return { row, tables: baseTables({ detailed_itineraries: [row] }) };
  }

  it.each(ALL)('saving trip details on a "%s" itinerary leaves it in the status the rule gives', async (status) => {
    const { row, tables } = itineraryWith(status);
    const { client } = makeDb(tables);
    const inherited = await inheritedFor();
    const result = await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel' }), 'user-1');
    expect(row.status).toBe(statusAfterEdit(status));
    expect(result.status).toBe(statusAfterEdit(status));
  });

  it('editing an APPROVED itinerary moves it back to Ready for Review', async () => {
    const { row, tables } = itineraryWith('approved');
    const { client } = makeDb(tables);
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { cabinBaggage: '7kg' }), 'user-1');
    expect(row.status).toBe('ready_for_review');
  });

  it('editing a SENT itinerary still marks it Updated (existing behaviour kept)', async () => {
    const { row, tables } = itineraryWith('sent');
    const { client } = makeDb(tables);
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { cabinBaggage: '7kg' }), 'user-1');
    expect(row.status).toBe('updated');
  });

  it('every other edit path obeys the same rule: operational fields, flights, days, transfers and reset', async () => {
    const operational = { detailedItineraryId: ITIN_ID, airportInstructions: 'Meet at T3' };
    const paths: [string, (c: SupabaseClient) => Promise<unknown>][] = [
      ['operational fields', (c) => updateOperationalFields(c, operational, 'u')],
      ['flight details', (c) => replaceFlightDetails(c, ITIN_ID, [], 'u')],
      ['daily details', (c) => replaceDailyDetails(c, ITIN_ID, [], 'u')],
      ['transfers', (c) => replaceTransfers(c, ITIN_ID, [], 'u')],
      ['reset to quotation', (c) => resetTripSections(c, ITIN_ID, ['hotelName'], 'u')],
    ];
    for (const [name, edit] of paths) {
      for (const [before, after] of [['approved', 'ready_for_review'], ['sent', 'updated'], ['draft', 'draft']] as const) {
        const { row, tables } = itineraryWith(before);
        await edit(makeDb(tables).client);
        expect(row.status, `${name}: ${before}`).toBe(after);
      }
    }
  });

  it('an edited itinerary cannot be sent until it is approved again', async () => {
    const { row, tables } = itineraryWith('approved');
    const { client } = makeDb(tables);
    const inherited = await inheritedFor();

    await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel' }), 'user-1');
    expect(row.status).toBe('ready_for_review');

    await expect(transitionStatus(client, ITIN_ID, 'sent', 'user-1')).rejects.toThrow(/Cannot move a Detailed Itinerary from "ready_for_review" to "sent"/);
    expect(row.status).toBe('ready_for_review');

    await transitionStatus(client, ITIN_ID, 'approved', 'user-1'); // the agent approves the updated version
    expect(row.status).toBe('approved');
    await transitionStatus(client, ITIN_ID, 'sent', 'user-1'); // now it can go out
    expect(row.status).toBe('sent');
  });

  it('a sent-then-edited itinerary also has to be approved before it can be re-sent', async () => {
    const { row, tables } = itineraryWith('sent');
    const { client } = makeDb(tables);
    const inherited = await inheritedFor();
    await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel' }), 'user-1');
    expect(row.status).toBe('updated');
    await expect(transitionStatus(client, ITIN_ID, 'sent', 'user-1')).rejects.toThrow(/Cannot move/);
  });

  it('editing never writes to a quotation, booking or payment table, whatever the status', async () => {
    const forbidden = ['quotations', 'quotation_versions', 'quotation_inclusions', 'quotation_exclusions', 'quotation_flight_segments', 'quotation_itinerary_days', 'bookings', 'payments'];
    for (const status of ALL) {
      const { tables } = itineraryWith(status);
      const { client, writes } = makeDb(tables);
      const inherited = await inheritedFor();
      await saveTripDetails(client, inputFrom(inherited, { hotelName: 'Edited Hotel', flights: [] }), 'u');
      await updateOperationalFields(client, { detailedItineraryId: ITIN_ID, airportInstructions: 'x' }, 'u');
      await resetTripSections(client, ITIN_ID, ['flights', 'days'], 'u');
      expect(writes.length).toBeGreaterThan(0);
      for (const w of writes) {
        expect(forbidden).not.toContain(w.table);
        expect(w.table).toMatch(/^detailed_itinerar/);
      }
    }
  });
});
