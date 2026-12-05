import { z } from 'zod';

// Mirrors the enum stored in the database (0007_detailed_itineraries.sql).
// 'Not Created' is deliberately absent — the absence of a row IS that state.
export const DETAILED_ITINERARY_STATUSES = ['draft', 'ready_for_review', 'approved', 'sent', 'updated'] as const;
export type DetailedItineraryStatus = (typeof DETAILED_ITINERARY_STATUSES)[number];

export const operationalFieldsSchema = z.object({
  detailedItineraryId: z.string().uuid(),
  // Travel Reminders
  airportInstructions: z.string().trim().max(4000).optional().or(z.literal('')),
  contactInstructions: z.string().trim().max(4000).optional().or(z.literal('')),
  importantReminders: z.string().trim().max(4000).optional().or(z.literal('')),
  guideInstructions: z.string().trim().max(4000).optional().or(z.literal('')),
  // Hotel
  hotelAddress: z.string().trim().max(500).optional().or(z.literal('')),
  hotelPhone: z.string().trim().max(100).optional().or(z.literal('')),
  hotelCheckinInfo: z.string().trim().max(1000).optional().or(z.literal('')),
  hotelConfirmationNumber: z.string().trim().max(200).optional().or(z.literal('')),
  hotelBookingNumber: z.string().trim().max(200).optional().or(z.literal('')),
  hotelPin: z.string().trim().max(100).optional().or(z.literal('')),
  // Custom notes (shown on the PDF)
  customNotes: z.string().trim().max(4000).optional().or(z.literal('')),
});
export type OperationalFieldsInput = z.infer<typeof operationalFieldsSchema>;

export const flightDetailSchema = z.object({
  quotationFlightSegmentId: z.string().uuid(),
  bookingReference: z.string().trim().max(100).optional().or(z.literal('')),
  terminal: z.string().trim().max(100).optional().or(z.literal('')),
  specialInstructions: z.string().trim().max(2000).optional().or(z.literal('')),
});
export type FlightDetailInput = z.infer<typeof flightDetailSchema>;

export const dailyDetailSchema = z.object({
  quotationItineraryDayId: z.string().uuid(),
  pickupTime: z.string().trim().max(100).optional().or(z.literal('')),
  meetingPoint: z.string().trim().max(500).optional().or(z.literal('')),
  meals: z.string().trim().max(500).optional().or(z.literal('')),
  freeTime: z.string().trim().max(500).optional().or(z.literal('')),
  operationalNotes: z.string().trim().max(2000).optional().or(z.literal('')),
});
export type DailyDetailInput = z.infer<typeof dailyDetailSchema>;

export const transferSchema = z.object({
  pickupLocation: z.string().trim().max(500).optional().or(z.literal('')),
  pickupTime: z.string().trim().max(100).optional().or(z.literal('')),
  driverGuideName: z.string().trim().max(200).optional().or(z.literal('')),
  contactNumber: z.string().trim().max(100).optional().or(z.literal('')),
  meetingPoint: z.string().trim().max(500).optional().or(z.literal('')),
  vehicleInfo: z.string().trim().max(500).optional().or(z.literal('')),
});
export type TransferInput = z.infer<typeof transferSchema>;

export const statusTransitionSchema = z.object({
  detailedItineraryId: z.string().uuid(),
  nextStatus: z.enum(DETAILED_ITINERARY_STATUSES),
});

// ----------------------------------------------------------------------------
// Trip details an agent may edit on this one itinerary (migration 0066).
// The server decides which sections actually differ from the quotation and
// only stores those; see saveTripDetails() in the service.
// ----------------------------------------------------------------------------
const shortText = (max: number) => z.string().trim().max(max);

export const tripFlightSchema = z.object({
  airline: shortText(200),
  flightNumber: shortText(50),
  route: shortText(300),
  departure: shortText(200),
  arrival: shortText(200),
  departureTime: shortText(100),
  arrivalTime: shortText(100),
  // Operational fields that travel with the flight.
  bookingReference: shortText(100).optional().or(z.literal('')),
  terminal: shortText(100).optional().or(z.literal('')),
  specialInstructions: shortText(2000).optional().or(z.literal('')),
});
export type TripFlightInput = z.infer<typeof tripFlightSchema>;

export const tripDaySchema = z.object({
  dayNumber: z.number().int().min(1).max(100),
  dayDate: z.string().trim().max(20).nullable().optional(),
  title: shortText(300),
  description: shortText(4000).nullable().optional().or(z.literal('')),
  activities: z.array(shortText(1000)).max(50),
  pickupTime: shortText(100).optional().or(z.literal('')),
  meetingPoint: shortText(500).optional().or(z.literal('')),
  meals: shortText(500).optional().or(z.literal('')),
  freeTime: shortText(500).optional().or(z.literal('')),
  operationalNotes: shortText(2000).optional().or(z.literal('')),
});
export type TripDayInput = z.infer<typeof tripDaySchema>;

export const tripDetailsSchema = z.object({
  detailedItineraryId: z.string().uuid(),
  hotelName: shortText(300),
  cabinBaggage: shortText(500),
  checkedBaggage: shortText(500),
  inclusions: z.array(shortText(1000)).max(100),
  exclusions: z.array(shortText(1000)).max(100),
  flights: z.array(tripFlightSchema).max(30),
  days: z.array(tripDaySchema).max(60),
});
export type TripDetailsInput = z.infer<typeof tripDetailsSchema>;

export const TRIP_SECTIONS = ['hotelName', 'inclusions', 'exclusions', 'flights', 'days'] as const;
export const resetTripSectionsSchema = z.object({
  detailedItineraryId: z.string().uuid(),
  sections: z.array(z.enum(TRIP_SECTIONS)).min(1),
});

/** What to tell the agent after an edit changed the itinerary's status (see statusAfterEdit in the service). Null when the status is unaffected. */
export function editStatusNotice(statusBeforeEdit: DetailedItineraryStatus): string | null {
  if (statusBeforeEdit === 'approved') {
    return 'This itinerary was approved, so it is now back in Ready for Review. Approve the updated version again before sending it.';
  }
  if (statusBeforeEdit === 'sent') {
    return 'This itinerary was already sent, so it is now marked Updated. Review and approve the changes before sending it again.';
  }
  return null;
}
