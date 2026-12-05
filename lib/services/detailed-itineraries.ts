import type { SupabaseClient } from '@supabase/supabase-js';
import { writeAudit } from './audit';
import { unwrapToOne } from '@/lib/utils/unwrap-embed';
import type {
  DetailedItineraryStatus,
  OperationalFieldsInput,
  FlightDetailInput,
  DailyDetailInput,
  TransferInput,
  TripDetailsInput,
} from '@/lib/validation/detailed-itinerary';

// ============================================================================
// New, standalone feature. Nothing in this file writes to quotations,
// quotation_versions, bookings, or payments — it only ever reads them.
//
// Source-version rule: every read of quotation content goes through
// getInheritedQuotationData(), the ONLY place that resolves which
// quotation version an itinerary is built from. That version is the
// quotation's latest SENT or CONFIRMED version — never an unsent draft —
// falling back to the booking's own version (bookings.quotation_version_id)
// when the quotation has no sent/confirmed version. An agent's edits to a
// single itinerary (migration 0066) are stored on the itinerary itself and
// are never written back to any quotation or booking.
// ============================================================================

const ELIGIBLE_BOOKING_STATUS = 'confirmed';
const ELIGIBLE_PAYMENT_STATUS = 'paid';

export function isBookingEligibleForDraft(booking: { status: string; payment_status: string }): boolean {
  return booking.status === ELIGIBLE_BOOKING_STATUS && booking.payment_status === ELIGIBLE_PAYMENT_STATUS;
}

/** 14 days before travel_start_date, in UTC, as an ISO date (YYYY-MM-DD) — same math as computeDefaultPaymentDueDate in lib/services/payments.ts, applied to a different field for a different purpose. */
export function computeDraftGenerationDate(travelStartDate: string): string {
  const d = new Date(`${travelStartDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 14);
  return d.toISOString().slice(0, 10);
}

/** Quotation version statuses an itinerary may be built from. An unsent draft is never one of them. */
export const SOURCE_VERSION_STATUSES = ['sent', 'confirmed'] as const;

/**
 * Chooses the quotation version an itinerary reads from: the highest-numbered
 * version whose status is sent or confirmed, else the booking's own version.
 */
export function pickSourceVersionId(
  versions: { id: string; version_number: number; status: string }[],
  bookingVersionId: string
): string {
  const eligible = versions.filter((v) => (SOURCE_VERSION_STATUSES as readonly string[]).includes(v.status));
  if (eligible.length === 0) return bookingVersionId;
  return eligible.reduce((best, v) => (v.version_number > best.version_number ? v : best)).id;
}

/**
 * Every quotation-sourced field a Detailed Itinerary can show, resolved
 * through the booking's frozen quotation_version_id. Read-only — never
 * writes anything. Throws if the booking (or its frozen version) can't be
 * found; callers decide how to surface that.
 */
export async function getInheritedQuotationData(supabase: SupabaseClient, bookingId: string) {
  const { data: booking, error: bError } = await supabase
    .from('bookings')
    .select(
      `id, booking_number, status, payment_status, destination, travel_start_date, travel_end_date, total_amount,
       quotation_id, quotation_version_id,
       client:clients ( id, full_name, email, mobile_number, whatsapp_number ),
       agent:users!bookings_assigned_agent_id_fkey ( id, full_name, email, phone )`
    )
    .eq('id', bookingId)
    .is('deleted_at', null)
    .single();
  if (bError || !booking) throw new Error('Booking not found.');

  // Latest sent/confirmed version, else the booking's own — see the file header.
  const { data: versionRows } = await supabase
    .from('quotation_versions')
    .select('id, version_number, status')
    .eq('quotation_id', booking.quotation_id);
  const sourceVersionId = pickSourceVersionId(
    (versionRows ?? []) as { id: string; version_number: number; status: string }[],
    booking.quotation_version_id as string
  );

  const { data: version, error: vError } = await supabase
    .from('quotation_versions')
    .select(
      `id, quotation_id, version_label, version_number, client_name_snapshot, destination, travel_start_date, travel_end_date,
       num_adults, num_children, num_seniors, num_infants, num_pwd,
       hotel_name, num_bedrooms, consultant_name_snapshot`
    )
    .eq('id', sourceVersionId)
    .single();
  if (vError || !version) throw new Error("The itinerary's quotation version could not be found.");

  const { data: quotation } = await supabase
    .from('quotations')
    .select('id, quotation_number, package_id, package:packages ( name )')
    .eq('id', booking.quotation_id)
    .single();

  const [{ data: itinerary }, { data: inclusions }, { data: exclusions }, { data: flightSegments }] = await Promise.all([
    supabase
      .from('quotation_itinerary_days')
      .select('id, day_number, day_date, title, description, activities')
      .eq('quotation_version_id', version.id)
      .order('day_number'),
    supabase.from('quotation_inclusions').select('item').eq('quotation_version_id', version.id).order('sort_order'),
    supabase.from('quotation_exclusions').select('item').eq('quotation_version_id', version.id).order('sort_order'),
    supabase
      .from('quotation_flight_segments')
      .select('id, airline, flight_number, departure, arrival, departure_time, arrival_time, route')
      .eq('quotation_version_id', version.id)
      .order('sort_order'),
  ]);

  const client = unwrapToOne(booking.client) as {
    id: string;
    full_name: string;
    email: string | null;
    mobile_number: string | null;
    whatsapp_number: string | null;
  } | null;
  const agent = unwrapToOne(booking.agent) as { id: string; full_name: string; email: string | null; phone: string | null } | null;
  const linkedPackage = quotation ? (unwrapToOne(quotation.package) as { name: string } | null) : null;

  return {
    booking: {
      id: booking.id as string,
      bookingNumber: booking.booking_number as string,
      status: booking.status as string,
      paymentStatus: booking.payment_status as string,
      destination: booking.destination as string,
      travelStartDate: booking.travel_start_date as string,
      travelEndDate: booking.travel_end_date as string,
      totalAmount: Number(booking.total_amount),
    },
    quotationNumber: (quotation?.quotation_number as string) ?? null,
    sourceVersion: {
      id: version.id as string,
      versionNumber: (version.version_number as number | null) ?? null,
      isBookingVersion: version.id === booking.quotation_version_id,
    },
    packageName: linkedPackage?.name ?? null,
    client: client
      ? { name: client.full_name, email: client.email, mobileNumber: client.mobile_number, whatsappNumber: client.whatsapp_number }
      : null,
    // Consultant snapshot on the version takes precedence, same precedence
    // rule already proven in getQuotationPdfData() — falls back to the
    // assigned agent for quotations created before per-trip consultant
    // selection existed.
    consultant: {
      name: (version.consultant_name_snapshot as string | null) ?? agent?.full_name ?? null,
      email: agent?.email ?? null,
      phone: agent?.phone ?? null,
    },
    trip: {
      destination: version.destination as string,
      travelStartDate: version.travel_start_date as string,
      travelEndDate: version.travel_end_date as string,
      numAdults: version.num_adults as number,
      numChildren: version.num_children as number,
      numSeniors: (version.num_seniors as number) ?? 0,
      numInfants: (version.num_infants as number) ?? 0,
      numPwd: (version.num_pwd as number) ?? 0,
      hotelName: version.hotel_name as string | null,
      numBedrooms: version.num_bedrooms as number | null,
    },
    itinerary: (itinerary ?? []).map((d) => ({
      id: d.id as string,
      dayNumber: d.day_number as number,
      dayDate: d.day_date as string | null,
      title: d.title as string,
      description: d.description as string | null,
      activities: (d.activities as string[]) ?? [],
    })),
    inclusions: (inclusions ?? []).map((i) => i.item as string),
    exclusions: (exclusions ?? []).map((e) => e.item as string),
    flightSegments: (flightSegments ?? []).map((f) => ({
      id: f.id as string,
      airline: f.airline as string,
      flightNumber: f.flight_number as string,
      departure: f.departure as string,
      arrival: f.arrival as string,
      departureTime: f.departure_time as string,
      arrivalTime: f.arrival_time as string,
      route: f.route as string,
    })),
  };
}

export type InheritedQuotationData = Awaited<ReturnType<typeof getInheritedQuotationData>>;

// ============================================================================
// Agent edits to one itinerary (migration 0066). Everything below only ever
// reads quotations/bookings; edits are written to detailed_itineraries alone.
// A section (hotel name, inclusions, exclusions, flights, days) is either
// "following the quotation" (override column is NULL) or "customized" (the
// override column holds the complete agent-edited list). Customized sections
// are never overwritten when the quotation is revised.
// ============================================================================

export interface EffectiveFlight {
  airline: string;
  flightNumber: string;
  route: string;
  departure: string;
  arrival: string;
  departureTime: string;
  arrivalTime: string;
  bookingReference: string;
  terminal: string;
  specialInstructions: string;
}

export interface EffectiveDay {
  dayNumber: number;
  dayDate: string | null;
  title: string;
  description: string;
  activities: string[];
  pickupTime: string;
  meetingPoint: string;
  meals: string;
  freeTime: string;
  operationalNotes: string;
}

export type TripSection = 'hotelName' | 'inclusions' | 'exclusions' | 'flights' | 'days';

export interface EffectiveTripContent {
  hotelName: string;
  cabinBaggage: string;
  checkedBaggage: string;
  inclusions: string[];
  exclusions: string[];
  flights: EffectiveFlight[];
  days: EffectiveDay[];
  customized: Record<TripSection, boolean>;
  /** True when at least one section is customized AND the quotation's source version has changed since the agent last saved. */
  quotationChangedSinceEdit: boolean;
}

/** The itinerary columns the merge needs (a subset of PARENT_SELECT). */
export interface ItineraryEditColumns {
  hotel_name_override: string | null;
  cabin_baggage: string | null;
  checked_baggage: string | null;
  inclusions_override: unknown;
  exclusions_override: unknown;
  flights_override: unknown;
  days_override: unknown;
  edited_source_version_id: string | null;
}

export interface FlightOperationalRow {
  quotation_flight_segment_id: string;
  booking_reference: string | null;
  terminal: string | null;
  special_instructions: string | null;
}
export interface DayOperationalRow {
  quotation_itinerary_day_id: string;
  pickup_time: string | null;
  meeting_point: string | null;
  meals: string | null;
  free_time: string | null;
  operational_notes: string | null;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const trimmed = (v: unknown): string => text(v).trim();
const cleanList = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((x) => trimmed(x)).filter((x) => x.length > 0) : [];
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const asStringList = (v: unknown): string[] | null => (Array.isArray(v) ? v.map((x) => text(x)) : null);

function normalizeFlight(raw: unknown): EffectiveFlight {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    airline: text(r.airline),
    flightNumber: text(r.flightNumber),
    route: text(r.route),
    departure: text(r.departure),
    arrival: text(r.arrival),
    departureTime: text(r.departureTime),
    arrivalTime: text(r.arrivalTime),
    bookingReference: text(r.bookingReference),
    terminal: text(r.terminal),
    specialInstructions: text(r.specialInstructions),
  };
}

function normalizeDay(raw: unknown): EffectiveDay {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    dayNumber: typeof r.dayNumber === 'number' ? r.dayNumber : 0,
    dayDate: typeof r.dayDate === 'string' && r.dayDate !== '' ? r.dayDate : null,
    title: text(r.title),
    description: text(r.description),
    activities: Array.isArray(r.activities) ? r.activities.map((a) => text(a)) : [],
    pickupTime: text(r.pickupTime),
    meetingPoint: text(r.meetingPoint),
    meals: text(r.meals),
    freeTime: text(r.freeTime),
    operationalNotes: text(r.operationalNotes),
  };
}

// --- Matching saved operational rows to the current source version ---------
//
// Operational rows (PNR, terminal, pickup time, …) are keyed to the id of a
// quotation flight segment / itinerary day. A revised quotation version has
// NEW ids for the same flights and days, so rows saved against the old
// version are matched to the current one — by id first, then by flight number
// / day number, then by position — instead of being silently dropped.

export interface AlignTarget {
  id: string;
  key: string;
  position: number;
}
export interface AlignSource<T> {
  id: string;
  key: string;
  position: number;
  row: T;
}

export function alignRows<T>(stored: AlignSource<T>[], current: AlignTarget[]): Map<string, T> {
  const result = new Map<string, T>();
  const used = new Set<number>();
  const passes: ((s: AlignSource<T>, c: AlignTarget) => boolean)[] = [
    (s, c) => s.id === c.id,
    (s, c) => s.key !== '' && s.key === c.key,
    (s, c) => s.position === c.position,
  ];
  for (const matches of passes) {
    for (const c of current) {
      if (result.has(c.id)) continue;
      const i = stored.findIndex((s, idx) => !used.has(idx) && matches(s, c));
      if (i >= 0) {
        used.add(i);
        result.set(c.id, stored[i]!.row);
      }
    }
  }
  return result;
}

const flightKey = (n: unknown) => text(n).replace(/\s+/g, '').toUpperCase();

/** Saved flight/day operational rows, re-keyed to the CURRENT source version's segment and day ids. */
export async function loadAlignedOperationalDetails(supabase: SupabaseClient, detailedItineraryId: string, inherited: InheritedQuotationData) {
  const [{ data: flightRows }, { data: dayRows }] = await Promise.all([
    supabase
      .from('detailed_itinerary_flight_details')
      .select(
        'quotation_flight_segment_id, booking_reference, terminal, special_instructions, segment:quotation_flight_segments ( flight_number, sort_order )'
      )
      .eq('detailed_itinerary_id', detailedItineraryId),
    supabase
      .from('detailed_itinerary_daily_details')
      .select(
        'quotation_itinerary_day_id, pickup_time, meeting_point, meals, free_time, operational_notes, day:quotation_itinerary_days ( day_number )'
      )
      .eq('detailed_itinerary_id', detailedItineraryId),
  ]);

  const flightMap = alignRows<FlightOperationalRow>(
    (flightRows ?? []).map((r) => {
      const seg = unwrapToOne(r.segment) as { flight_number: string; sort_order: number } | null;
      return {
        id: r.quotation_flight_segment_id as string,
        key: flightKey(seg?.flight_number),
        position: seg?.sort_order ?? -1,
        row: r as unknown as FlightOperationalRow,
      };
    }),
    inherited.flightSegments.map((seg, i) => ({ id: seg.id, key: flightKey(seg.flightNumber), position: i }))
  );

  const dayMap = alignRows<DayOperationalRow>(
    (dayRows ?? []).map((r) => {
      const d = unwrapToOne(r.day) as { day_number: number } | null;
      return {
        id: r.quotation_itinerary_day_id as string,
        key: d ? String(d.day_number) : '',
        position: d?.day_number ?? -1,
        row: r as unknown as DayOperationalRow,
      };
    }),
    inherited.itinerary.map((day) => ({ id: day.id, key: String(day.dayNumber), position: day.dayNumber }))
  );

  const flightDetails = [...flightMap.entries()].map(([segmentId, r]) => ({
    quotation_flight_segment_id: segmentId,
    booking_reference: r.booking_reference,
    terminal: r.terminal,
    special_instructions: r.special_instructions,
  }));
  const dailyDetails = [...dayMap.entries()].map(([dayId, r]) => ({
    quotation_itinerary_day_id: dayId,
    pickup_time: r.pickup_time,
    meeting_point: r.meeting_point,
    meals: r.meals,
    free_time: r.free_time,
    operational_notes: r.operational_notes,
  }));
  return { flightDetails, dailyDetails };
}

/**
 * What the itinerary, the editor and the PDF all show: the quotation's content
 * (from the source version) with the agent's per-itinerary edits laid on top.
 * Pure — no database access.
 */
export function buildEffectiveTripContent(
  inherited: InheritedQuotationData,
  parent: ItineraryEditColumns,
  flightDetails: FlightOperationalRow[],
  dailyDetails: DayOperationalRow[]
): EffectiveTripContent {
  const flightsOverride = Array.isArray(parent.flights_override) ? (parent.flights_override as unknown[]) : null;
  const daysOverride = Array.isArray(parent.days_override) ? (parent.days_override as unknown[]) : null;
  const inclusionsOverride = asStringList(parent.inclusions_override);
  const exclusionsOverride = asStringList(parent.exclusions_override);

  const flightById = new Map(flightDetails.map((f) => [f.quotation_flight_segment_id, f]));
  const dayById = new Map(dailyDetails.map((d) => [d.quotation_itinerary_day_id, d]));

  const flights: EffectiveFlight[] = flightsOverride
    ? flightsOverride.map(normalizeFlight)
    : inherited.flightSegments.map((seg) => {
        const d = flightById.get(seg.id);
        return {
          airline: seg.airline,
          flightNumber: seg.flightNumber,
          route: seg.route,
          departure: seg.departure,
          arrival: seg.arrival,
          departureTime: seg.departureTime,
          arrivalTime: seg.arrivalTime,
          bookingReference: d?.booking_reference ?? '',
          terminal: d?.terminal ?? '',
          specialInstructions: d?.special_instructions ?? '',
        };
      });

  const days: EffectiveDay[] = daysOverride
    ? daysOverride.map(normalizeDay)
    : inherited.itinerary.map((day) => {
        const d = dayById.get(day.id);
        return {
          dayNumber: day.dayNumber,
          dayDate: day.dayDate,
          title: day.title,
          description: day.description ?? '',
          activities: day.activities,
          pickupTime: d?.pickup_time ?? '',
          meetingPoint: d?.meeting_point ?? '',
          meals: d?.meals ?? '',
          freeTime: d?.free_time ?? '',
          operationalNotes: d?.operational_notes ?? '',
        };
      });

  const customized: Record<TripSection, boolean> = {
    hotelName: parent.hotel_name_override !== null && parent.hotel_name_override !== undefined,
    inclusions: inclusionsOverride !== null,
    exclusions: exclusionsOverride !== null,
    flights: flightsOverride !== null,
    days: daysOverride !== null,
  };
  const anyCustomized = Object.values(customized).some(Boolean);

  return {
    hotelName: customized.hotelName ? (parent.hotel_name_override as string) : (inherited.trip.hotelName ?? ''),
    cabinBaggage: parent.cabin_baggage ?? '',
    checkedBaggage: parent.checked_baggage ?? '',
    inclusions: inclusionsOverride ?? inherited.inclusions,
    exclusions: exclusionsOverride ?? inherited.exclusions,
    flights,
    days,
    customized,
    quotationChangedSinceEdit:
      anyCustomized && parent.edited_source_version_id !== null && parent.edited_source_version_id !== inherited.sourceVersion.id,
  };
}

/** Everything one save will write, worked out from the agent's input and the quotation. Pure. */
export interface TripDetailsPlan {
  hotelNameOverride: string | null;
  cabinBaggage: string | null;
  checkedBaggage: string | null;
  inclusionsOverride: string[] | null;
  exclusionsOverride: string[] | null;
  flightsOverride: EffectiveFlight[] | null;
  /** Operational rows to write when flights still follow the quotation; null when flights are customized. */
  flightDetailRows: FlightDetailInput[] | null;
  daysOverride: EffectiveDay[] | null;
  dayDetailRows: DailyDetailInput[] | null;
}

export function planTripDetailsSave(input: TripDetailsInput, inherited: InheritedQuotationData): TripDetailsPlan {
  // A section is stored as an override only if it actually differs from the
  // quotation — saving without changing a section never freezes it.
  const hotelName = input.hotelName.trim();
  const hotelNameOverride = hotelName === (inherited.trip.hotelName ?? '').trim() ? null : hotelName;

  const inclusions = cleanList(input.inclusions);
  const exclusions = cleanList(input.exclusions);

  const flights = input.flights.map((f) => normalizeFlight(f));
  const flightsSame =
    flights.length === inherited.flightSegments.length &&
    flights.every((f, i) => {
      const q = inherited.flightSegments[i]!;
      return (
        f.airline.trim() === q.airline.trim() &&
        f.flightNumber.trim() === q.flightNumber.trim() &&
        f.route.trim() === q.route.trim() &&
        f.departure.trim() === q.departure.trim() &&
        f.arrival.trim() === q.arrival.trim() &&
        f.departureTime.trim() === q.departureTime.trim() &&
        f.arrivalTime.trim() === q.arrivalTime.trim()
      );
    });

  const days = input.days.map((d) => normalizeDay(d));
  const daysSame =
    days.length === inherited.itinerary.length &&
    days.every((d, i) => {
      const q = inherited.itinerary[i]!;
      return (
        d.dayNumber === q.dayNumber &&
        (d.dayDate ?? '') === (q.dayDate ?? '') &&
        d.title.trim() === q.title.trim() &&
        d.description.trim() === (q.description ?? '').trim() &&
        sameList(cleanList(d.activities), cleanList(q.activities))
      );
    });

  return {
    hotelNameOverride,
    cabinBaggage: input.cabinBaggage.trim() || null,
    checkedBaggage: input.checkedBaggage.trim() || null,
    inclusionsOverride: sameList(inclusions, cleanList(inherited.inclusions)) ? null : inclusions,
    exclusionsOverride: sameList(exclusions, cleanList(inherited.exclusions)) ? null : exclusions,
    flightsOverride: flightsSame ? null : flights.map((f) => ({ ...f, bookingReference: f.bookingReference.trim(), terminal: f.terminal.trim(), specialInstructions: f.specialInstructions.trim() })),
    flightDetailRows: flightsSame
      ? flights.map((f, i) => ({
          quotationFlightSegmentId: inherited.flightSegments[i]!.id,
          bookingReference: f.bookingReference,
          terminal: f.terminal,
          specialInstructions: f.specialInstructions,
        }))
      : null,
    daysOverride: daysSame ? null : days.map((d) => ({ ...d, activities: cleanList(d.activities) })),
    dayDetailRows: daysSame
      ? days.map((d, i) => ({
          quotationItineraryDayId: inherited.itinerary[i]!.id,
          pickupTime: d.pickupTime,
          meetingPoint: d.meetingPoint,
          meals: d.meals,
          freeTime: d.freeTime,
          operationalNotes: d.operationalNotes,
        }))
      : null,
  };
}

const PARENT_SELECT = `
  id, booking_id, status, generated_at, approved_by, approved_at, sent_at,
  airport_instructions, contact_instructions, important_reminders, guide_instructions,
  hotel_address, hotel_phone, hotel_checkin_info, hotel_confirmation_number, hotel_booking_number, hotel_pin,
  custom_notes, created_by, created_at, updated_at,
  hotel_name_override, cabin_baggage, checked_baggage,
  inclusions_override, exclusions_override, flights_override, days_override, edited_source_version_id
`;

export async function getDetailedItineraryByBooking(supabase: SupabaseClient, bookingId: string) {
  const { data, error } = await supabase.from('detailed_itineraries').select(PARENT_SELECT).eq('booking_id', bookingId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

export async function getDetailedItineraryById(supabase: SupabaseClient, id: string) {
  const { data, error } = await supabase.from('detailed_itineraries').select(PARENT_SELECT).eq('id', id).single();
  if (error || !data) throw new Error('Detailed itinerary not found.');
  return data;
}

/** Full detail view: the operational record, its child rows, and everything inherited from the quotation — the one call the detail page needs. */
export async function getDetailedItineraryDetail(supabase: SupabaseClient, id: string) {
  const parent = await getDetailedItineraryById(supabase, id);

  const [{ data: transfers }, inherited] = await Promise.all([
    supabase
      .from('detailed_itinerary_transfers')
      .select('id, sort_order, pickup_location, pickup_time, driver_guide_name, contact_number, meeting_point, vehicle_info')
      .eq('detailed_itinerary_id', id)
      .order('sort_order'),
    getInheritedQuotationData(supabase, parent.booking_id as string),
  ]);

  // Saved flight/day operational rows, re-keyed to the current source version.
  const { flightDetails, dailyDetails } = await loadAlignedOperationalDetails(supabase, id, inherited);
  const effective = buildEffectiveTripContent(inherited, parent as unknown as ItineraryEditColumns, flightDetails, dailyDetails);

  return {
    ...parent,
    inherited,
    effective,
    flightDetails,
    dailyDetails,
    transfers: transfers ?? [],
  };
}

export interface DetailedItineraryListFilters {
  status?: DetailedItineraryStatus;
  page?: number;
  pageSize?: number;
}

/** List view data — one row per Detailed Itinerary, joined to its booking for destination/client/dates/payment status. */
export async function listDetailedItineraries(supabase: SupabaseClient, filters: DetailedItineraryListFilters = {}) {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 25;
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  let query = supabase
    .from('detailed_itineraries')
    .select(
      `id, status, generated_at, sent_at,
       booking:bookings ( id, booking_number, destination, travel_start_date, travel_end_date,
         client:clients ( full_name ) )`,
      { count: 'exact' }
    )
    .order('generated_at', { ascending: false })
    .range(from, to);

  if (filters.status) query = query.eq('status', filters.status);

  const { data, error, count } = await query;
  if (error) throw new Error(`Failed to load detailed itineraries: ${error.message}`);

  const rows = (data ?? []).map((row) => {
    const booking = unwrapToOne(row.booking) as {
      id: string;
      booking_number: string;
      destination: string;
      travel_start_date: string;
      travel_end_date: string;
      client: { full_name: string } | { full_name: string }[] | null;
    } | null;
    const client = booking ? unwrapToOne(booking.client) : null;
    return {
      id: row.id as string,
      status: row.status as DetailedItineraryStatus,
      generatedAt: row.generated_at as string,
      sentAt: row.sent_at as string | null,
      booking: booking
        ? {
            id: booking.id,
            bookingNumber: booking.booking_number,
            destination: booking.destination,
            travelStartDate: booking.travel_start_date,
            travelEndDate: booking.travel_end_date,
            clientName: client?.full_name ?? null,
          }
        : null,
    };
  });

  return { itineraries: rows, total: count ?? 0, page, pageSize };
}

/**
 * Creates a draft Detailed Itinerary for a booking, if one doesn't already
 * exist. Used by both the 14-day cron job (system-generated) and an
 * agent's manual "create now" action, if offered. Idempotent by
 * construction: the unique constraint on detailed_itineraries.booking_id
 * (0007_detailed_itineraries.sql) is what actually prevents a duplicate,
 * not application-level logic alone — a 23505 (unique_violation) here
 * means another call already created one, which is treated as success,
 * not an error.
 */
export async function createDraftForBooking(supabase: SupabaseClient, bookingId: string, actingUserId: string | null) {
  const { data: existing } = await supabase.from('detailed_itineraries').select('id').eq('booking_id', bookingId).maybeSingle();
  if (existing) return { id: existing.id as string, created: false };

  const { data, error } = await supabase
    .from('detailed_itineraries')
    .insert({ booking_id: bookingId, created_by: actingUserId })
    .select('id')
    .single();

  if (error) {
    // 23505 = unique_violation — a concurrent call (e.g. the cron job
    // running twice) already created the row; that's success, not failure.
    if (error.code === '23505') {
      const { data: raceWinner } = await supabase.from('detailed_itineraries').select('id').eq('booking_id', bookingId).single();
      if (raceWinner) return { id: raceWinner.id as string, created: false };
    }
    throw new Error(`Failed to create detailed itinerary: ${error.message}`);
  }

  if (actingUserId) {
    await writeAudit(supabase, {
      userId: actingUserId,
      action: 'detailed_itinerary.created',
      entityType: 'detailed_itinerary',
      entityId: data.id as string,
      metadata: { bookingId },
    });
  }

  return { id: data.id as string, created: true };
}

/**
 * Updates the agent-editable operational fields (Travel Reminders, Hotel,
 * custom notes). If the record was already `sent`, editing it afterward
 * moves it to `updated`, and if it was `approved` it goes back to
 * `ready_for_review` (see statusAfterEdit) — a side effect of the edit
 * itself, not a status the agent picks from a menu, so an itinerary can
 * never be sent in a state nobody approved, nor silently drift out of sync
 * with what the client received.
 */
export async function updateOperationalFields(
  supabase: SupabaseClient,
  input: OperationalFieldsInput,
  actingUserId: string
): Promise<{ status: DetailedItineraryStatus }> {
  const { data: current, error: fetchError } = await supabase
    .from('detailed_itineraries')
    .select('status')
    .eq('id', input.detailedItineraryId)
    .single();
  if (fetchError || !current) throw new Error('Detailed itinerary not found.');

  const patch: Record<string, unknown> = {
    airport_instructions: input.airportInstructions || null,
    contact_instructions: input.contactInstructions || null,
    important_reminders: input.importantReminders || null,
    guide_instructions: input.guideInstructions || null,
    hotel_address: input.hotelAddress || null,
    hotel_phone: input.hotelPhone || null,
    hotel_checkin_info: input.hotelCheckinInfo || null,
    hotel_confirmation_number: input.hotelConfirmationNumber || null,
    hotel_booking_number: input.hotelBookingNumber || null,
    hotel_pin: input.hotelPin || null,
    custom_notes: input.customNotes || null,
  };
  const nextStatus = statusAfterEdit(current.status as DetailedItineraryStatus);
  if (nextStatus !== current.status) patch.status = nextStatus;

  const { error } = await supabase.from('detailed_itineraries').update(patch).eq('id', input.detailedItineraryId);
  if (error) throw new Error(`Failed to save operational details: ${error.message}`);

  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.operational_fields_updated',
    entityType: 'detailed_itinerary',
    entityId: input.detailedItineraryId,
    metadata: { movedToUpdated: current.status === 'sent', movedToReadyForReview: current.status === 'approved' },
  });
  return { status: nextStatus };
}

/**
 * The status an itinerary takes when an agent edits it:
 *  - sent     → updated          (the client already has the old version)
 *  - approved → ready_for_review (the approved version no longer exists; the
 *                                 agent must approve the edited one before it can be sent)
 *  - anything else is unchanged.
 * Every edit path (operational fields, flights, days, transfers, trip details,
 * reset) goes through this one rule.
 */
export function statusAfterEdit(status: DetailedItineraryStatus): DetailedItineraryStatus {
  if (status === 'sent') return 'updated';
  if (status === 'approved') return 'ready_for_review';
  return status;
}

async function applyEditStatusRule(supabase: SupabaseClient, detailedItineraryId: string) {
  const { data } = await supabase.from('detailed_itineraries').select('status').eq('id', detailedItineraryId).single();
  if (!data) return;
  const next = statusAfterEdit(data.status as DetailedItineraryStatus);
  if (next !== data.status) {
    await supabase.from('detailed_itineraries').update({ status: next }).eq('id', detailedItineraryId);
  }
}

/** Replaces all flight operational rows for this itinerary — same delete-then-insert pattern as the quotation child tables. Every row must reference a flight segment that actually belongs to this booking's frozen quotation version; the caller (the server action) is responsible for only ever submitting segment ids taken from getInheritedQuotationData() for the same booking. */
export async function replaceFlightDetails(supabase: SupabaseClient, detailedItineraryId: string, rows: FlightDetailInput[], actingUserId: string) {
  await supabase.from('detailed_itinerary_flight_details').delete().eq('detailed_itinerary_id', detailedItineraryId);
  if (rows.length > 0) {
    const { error } = await supabase.from('detailed_itinerary_flight_details').insert(
      rows.map((r) => ({
        detailed_itinerary_id: detailedItineraryId,
        quotation_flight_segment_id: r.quotationFlightSegmentId,
        booking_reference: r.bookingReference || null,
        terminal: r.terminal || null,
        special_instructions: r.specialInstructions || null,
      }))
    );
    if (error) throw new Error(`Failed to save flight details: ${error.message}`);
  }
  await applyEditStatusRule(supabase, detailedItineraryId);
  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.flight_details_updated',
    entityType: 'detailed_itinerary',
    entityId: detailedItineraryId,
  });
}

export async function replaceDailyDetails(supabase: SupabaseClient, detailedItineraryId: string, rows: DailyDetailInput[], actingUserId: string) {
  await supabase.from('detailed_itinerary_daily_details').delete().eq('detailed_itinerary_id', detailedItineraryId);
  if (rows.length > 0) {
    const { error } = await supabase.from('detailed_itinerary_daily_details').insert(
      rows.map((r) => ({
        detailed_itinerary_id: detailedItineraryId,
        quotation_itinerary_day_id: r.quotationItineraryDayId,
        pickup_time: r.pickupTime || null,
        meeting_point: r.meetingPoint || null,
        meals: r.meals || null,
        free_time: r.freeTime || null,
        operational_notes: r.operationalNotes || null,
      }))
    );
    if (error) throw new Error(`Failed to save daily details: ${error.message}`);
  }
  await applyEditStatusRule(supabase, detailedItineraryId);
  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.daily_details_updated',
    entityType: 'detailed_itinerary',
    entityId: detailedItineraryId,
  });
}

export async function replaceTransfers(supabase: SupabaseClient, detailedItineraryId: string, rows: TransferInput[], actingUserId: string) {
  await supabase.from('detailed_itinerary_transfers').delete().eq('detailed_itinerary_id', detailedItineraryId);
  if (rows.length > 0) {
    const { error } = await supabase.from('detailed_itinerary_transfers').insert(
      rows.map((r, i) => ({
        detailed_itinerary_id: detailedItineraryId,
        sort_order: i,
        pickup_location: r.pickupLocation || null,
        pickup_time: r.pickupTime || null,
        driver_guide_name: r.driverGuideName || null,
        contact_number: r.contactNumber || null,
        meeting_point: r.meetingPoint || null,
        vehicle_info: r.vehicleInfo || null,
      }))
    );
    if (error) throw new Error(`Failed to save transfers: ${error.message}`);
  }
  await applyEditStatusRule(supabase, detailedItineraryId);
  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.transfers_updated',
    entityType: 'detailed_itinerary',
    entityId: detailedItineraryId,
  });
}

/**
 * Saves the agent's edits to this ONE itinerary's trip details. Writes only to
 * detailed_itineraries (and its own flight/day operational rows) — never to a
 * quotation, quotation version or booking. Sections that match the quotation
 * are stored as "follow the quotation" (NULL), so only real edits are kept.
 */
export async function saveTripDetails(
  supabase: SupabaseClient,
  input: TripDetailsInput,
  actingUserId: string
): Promise<{ status: DetailedItineraryStatus }> {
  const { data: current, error: fetchError } = await supabase
    .from('detailed_itineraries')
    .select('status, booking_id')
    .eq('id', input.detailedItineraryId)
    .single();
  if (fetchError || !current) throw new Error('Detailed itinerary not found.');

  const inherited = await getInheritedQuotationData(supabase, current.booking_id as string);
  const plan = planTripDetailsSave(input, inherited);

  const anyOverride =
    plan.hotelNameOverride !== null ||
    plan.inclusionsOverride !== null ||
    plan.exclusionsOverride !== null ||
    plan.flightsOverride !== null ||
    plan.daysOverride !== null;

  const patch: Record<string, unknown> = {
    hotel_name_override: plan.hotelNameOverride,
    cabin_baggage: plan.cabinBaggage,
    checked_baggage: plan.checkedBaggage,
    inclusions_override: plan.inclusionsOverride,
    exclusions_override: plan.exclusionsOverride,
    flights_override: plan.flightsOverride,
    days_override: plan.daysOverride,
    edited_source_version_id: anyOverride ? inherited.sourceVersion.id : null,
  };
  const nextStatus = statusAfterEdit(current.status as DetailedItineraryStatus);
  if (nextStatus !== current.status) patch.status = nextStatus;

  const { error } = await supabase.from('detailed_itineraries').update(patch).eq('id', input.detailedItineraryId);
  if (error) throw new Error(`Failed to save trip details: ${error.message}`);

  // Flights/days that still follow the quotation keep their operational
  // rows in the existing tables. Customized ones carry them inside the
  // override, and their old rows are left untouched so "Reset to quotation"
  // brings them back.
  if (plan.flightDetailRows) await replaceFlightDetails(supabase, input.detailedItineraryId, plan.flightDetailRows, actingUserId);
  if (plan.dayDetailRows) await replaceDailyDetails(supabase, input.detailedItineraryId, plan.dayDetailRows, actingUserId);

  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.trip_details_updated',
    entityType: 'detailed_itinerary',
    entityId: input.detailedItineraryId,
    metadata: {
      customized: {
        hotelName: plan.hotelNameOverride !== null,
        inclusions: plan.inclusionsOverride !== null,
        exclusions: plan.exclusionsOverride !== null,
        flights: plan.flightsOverride !== null,
        days: plan.daysOverride !== null,
      },
      sourceVersionId: inherited.sourceVersion.id,
      movedToUpdated: current.status === 'sent',
      movedToReadyForReview: current.status === 'approved',
    },
  });
  return { status: nextStatus };
}

const SECTION_COLUMN: Record<TripSection, string> = {
  hotelName: 'hotel_name_override',
  inclusions: 'inclusions_override',
  exclusions: 'exclusions_override',
  flights: 'flights_override',
  days: 'days_override',
};

/** Drops the agent's edits for the given sections so they follow the quotation again. Edits to other sections and all baggage text are kept. */
export async function resetTripSections(
  supabase: SupabaseClient,
  detailedItineraryId: string,
  sections: TripSection[],
  actingUserId: string
): Promise<{ status: DetailedItineraryStatus }> {
  const { data: current, error: fetchError } = await supabase
    .from('detailed_itineraries')
    .select('status, hotel_name_override, inclusions_override, exclusions_override, flights_override, days_override')
    .eq('id', detailedItineraryId)
    .single();
  if (fetchError || !current) throw new Error('Detailed itinerary not found.');

  const patch: Record<string, unknown> = {};
  for (const section of sections) patch[SECTION_COLUMN[section]] = null;

  const remaining = (Object.keys(SECTION_COLUMN) as TripSection[])
    .filter((section) => !sections.includes(section))
    .some((section) => (current as Record<string, unknown>)[SECTION_COLUMN[section]] != null);
  if (!remaining) patch.edited_source_version_id = null;
  const nextStatus = statusAfterEdit(current.status as DetailedItineraryStatus);
  if (nextStatus !== current.status) patch.status = nextStatus;

  const { error } = await supabase.from('detailed_itineraries').update(patch).eq('id', detailedItineraryId);
  if (error) throw new Error(`Failed to reset trip details: ${error.message}`);

  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.trip_details_reset',
    entityType: 'detailed_itinerary',
    entityId: detailedItineraryId,
    metadata: { sections },
  });
  return { status: nextStatus };
}

// Explicit, one-directional-by-default transitions. 'sent' is only ever
// reached through this function, from 'approved', via a deliberate agent
// action — there is no automated path anywhere in this feature that can
// set a record to 'sent'.
const ALLOWED_TRANSITIONS: Record<DetailedItineraryStatus, DetailedItineraryStatus[]> = {
  draft: ['ready_for_review'],
  ready_for_review: ['draft', 'approved'],
  approved: ['ready_for_review', 'sent'],
  sent: [],
  updated: ['ready_for_review', 'approved'],
};

/**
 * Moves a Detailed Itinerary to the next status in its agent-driven review
 * workflow. Every transition is an explicit, logged action by a named
 * agent — nothing in this feature calls this function to reach `sent`
 * except a real person clicking "Send to Client".
 */
export async function transitionStatus(
  supabase: SupabaseClient,
  detailedItineraryId: string,
  nextStatus: DetailedItineraryStatus,
  actingUserId: string
) {
  const { data: current, error: fetchError } = await supabase
    .from('detailed_itineraries')
    .select('status')
    .eq('id', detailedItineraryId)
    .single();
  if (fetchError || !current) throw new Error('Detailed itinerary not found.');

  const currentStatus = current.status as DetailedItineraryStatus;
  if (!ALLOWED_TRANSITIONS[currentStatus].includes(nextStatus)) {
    throw new Error(`Cannot move a Detailed Itinerary from "${currentStatus}" to "${nextStatus}".`);
  }

  const patch: Record<string, unknown> = { status: nextStatus };
  if (nextStatus === 'approved') {
    patch.approved_by = actingUserId;
    patch.approved_at = new Date().toISOString();
  }
  if (nextStatus === 'sent') {
    patch.sent_at = new Date().toISOString();
  }

  const { error } = await supabase.from('detailed_itineraries').update(patch).eq('id', detailedItineraryId);
  if (error) throw new Error(`Failed to update status: ${error.message}`);

  await writeAudit(supabase, {
    userId: actingUserId,
    action: 'detailed_itinerary.status_changed',
    entityType: 'detailed_itinerary',
    entityId: detailedItineraryId,
    metadata: { from: currentStatus, to: nextStatus },
  });
}
