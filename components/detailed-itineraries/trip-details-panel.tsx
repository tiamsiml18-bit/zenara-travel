'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { saveTripDetailsAction, resetTripSectionsAction } from '@/app/(app)/detailed-itineraries/actions';
import type { EffectiveFlight, EffectiveDay, EffectiveTripContent, TripSection } from '@/lib/services/detailed-itineraries';
import { editStatusNotice, type DetailedItineraryStatus } from '@/lib/validation/detailed-itinerary';

const inputClass = 'w-full rounded-md border border-sand-200 bg-surface px-3 py-2 text-sm';
const labelClass = 'mb-1 block text-xs font-medium uppercase tracking-wide text-ink-500';

function Field({ label, value, onChange, textarea, rows }: { label: string; value: string; onChange: (v: string) => void; textarea?: boolean; rows?: number }) {
  return (
    <div>
      <label className={labelClass}>{label}</label>
      {textarea ? (
        <textarea className={inputClass} rows={rows ?? 2} value={value} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

function ReadRow({ label, value }: { label: string; value: string }) {
  if (!value.trim()) return null;
  return (
    <p className="text-sm">
      <span className="text-ink-500">{label}:</span> <span className="text-ink-900">{value}</span>
    </p>
  );
}

const EMPTY_FLIGHT: EffectiveFlight = {
  airline: '',
  flightNumber: '',
  route: '',
  departure: '',
  arrival: '',
  departureTime: '',
  arrivalTime: '',
  bookingReference: '',
  terminal: '',
  specialInstructions: '',
};

const SECTION_LABEL: Record<TripSection, string> = {
  hotelName: 'Hotel name',
  inclusions: 'Inclusions',
  exclusions: 'Exclusions',
  flights: 'Flights',
  days: 'Daily itinerary',
};

interface DayRow extends EffectiveDay {
  activitiesText: string;
}

export interface TripDetailsPanelProps {
  detailId: string;
  status: DetailedItineraryStatus;
  effective: EffectiveTripContent;
  source: { quotationNumber: string | null; versionNumber: number | null; isBookingVersion: boolean };
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  /**
   * The result message lives in the parent: saving refreshes the page and the
   * panel is re-keyed to the new content, so state kept here would be wiped
   * before the agent could read it (including "approve the updated version again").
   */
  message: TripMessage | null;
  onMessage: (message: TripMessage | null) => void;
}

export type TripMessage = { type: 'ok' | 'error'; text: string };

/**
 * The quotation-sourced trip details of ONE itinerary (hotel name, baggage,
 * flights, inclusions/exclusions, daily itinerary). Read-only until the agent
 * presses "Edit Trip Details"; saving stores the edits on this itinerary only
 * — never on the quotation or booking — and they survive later quotation revisions.
 */
export function TripDetailsPanel({ detailId, status, effective, source, editing, onEditingChange, message, onMessage: setMessage }: TripDetailsPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirmReset, setConfirmReset] = useState<TripSection | null>(null);

  const [hotelName, setHotelName] = useState(effective.hotelName);
  const [cabinBaggage, setCabinBaggage] = useState(effective.cabinBaggage);
  const [checkedBaggage, setCheckedBaggage] = useState(effective.checkedBaggage);
  const [inclusionsText, setInclusionsText] = useState(effective.inclusions.join('\n'));
  const [exclusionsText, setExclusionsText] = useState(effective.exclusions.join('\n'));
  const [flights, setFlights] = useState<EffectiveFlight[]>(effective.flights);
  const [days, setDays] = useState<DayRow[]>(effective.days.map((d) => ({ ...d, activitiesText: d.activities.join('\n') })));

  const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const updateFlight = (i: number, patch: Partial<EffectiveFlight>) => setFlights((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const updateDay = (i: number, patch: Partial<DayRow>) => setDays((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  function cancelEditing() {
    setHotelName(effective.hotelName);
    setCabinBaggage(effective.cabinBaggage);
    setCheckedBaggage(effective.checkedBaggage);
    setInclusionsText(effective.inclusions.join('\n'));
    setExclusionsText(effective.exclusions.join('\n'));
    setFlights(effective.flights);
    setDays(effective.days.map((d) => ({ ...d, activitiesText: d.activities.join('\n') })));
    setMessage(null);
    onEditingChange(false);
  }

  function handleSave() {
    setMessage(null);
    startTransition(async () => {
      const result = await saveTripDetailsAction({
        detailedItineraryId: detailId,
        hotelName,
        cabinBaggage,
        checkedBaggage,
        inclusions: lines(inclusionsText),
        exclusions: lines(exclusionsText),
        flights,
        days: days.map(({ activitiesText, ...d }) => ({ ...d, activities: lines(activitiesText) })),
      });
      if (!result.ok) {
        setMessage({ type: 'error', text: result.error });
        return;
      }
      const notice = editStatusNotice(status);
      setMessage({
        type: 'ok',
        text: `Trip details saved to this itinerary. The quotation and booking were not changed.${notice ? ` ${notice}` : ''}`,
      });
      onEditingChange(false);
      router.refresh();
    });
  }

  function handleReset(section: TripSection) {
    setMessage(null);
    setConfirmReset(null);
    startTransition(async () => {
      const result = await resetTripSectionsAction({ detailedItineraryId: detailId, sections: [section] });
      if (!result.ok) {
        setMessage({ type: 'error', text: result.error });
        return;
      }
      const notice = editStatusNotice(status);
      setMessage({ type: 'ok', text: `${SECTION_LABEL[section]} now follows the quotation again.${notice ? ` ${notice}` : ''}` });
      router.refresh();
    });
  }

  const customizedSections = (Object.keys(SECTION_LABEL) as TripSection[]).filter((s) => effective.customized[s]);

  return (
    <section id="trip-details" className="rounded-lg border border-sand-200 bg-surface p-5">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-base font-semibold text-ink-900">Trip Details</h2>
        {!editing ? (
          <button
            type="button"
            onClick={() => onEditingChange(true)}
            className="rounded-md bg-harbor-600 px-4 py-2 text-sm font-medium text-sand-50 hover:bg-harbor-700"
          >
            Edit Trip Details
          </button>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleSave}
              disabled={isPending}
              className="rounded-md bg-harbor-600 px-4 py-2 text-sm font-medium text-sand-50 hover:bg-harbor-700 disabled:opacity-60"
            >
              {isPending ? 'Saving…' : 'Save Trip Details'}
            </button>
            <button
              type="button"
              onClick={cancelEditing}
              disabled={isPending}
              className="rounded-md border border-sand-200 px-4 py-2 text-sm font-medium text-ink-700 hover:bg-sand-100 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
      <p className="mb-3 text-xs text-ink-500">
        Based on quotation {source.quotationNumber ?? '—'}
        {source.versionNumber ? ` (Rev ${source.versionNumber})` : ''}
        {source.isBookingVersion ? '' : ' — the latest sent version'}. Edits here apply to this itinerary only; the quotation and booking are never changed.
      </p>

      {effective.quotationChangedSinceEdit && (
        <div className="mb-3 rounded-md border border-warning-500/40 bg-warning-100 px-3 py-2 text-sm text-warning-700">
          The quotation has been revised since you edited this itinerary. Your edits are kept ({customizedSections.map((s) => SECTION_LABEL[s].toLowerCase()).join(', ')}). Use
          &ldquo;Reset to quotation&rdquo; on a section if you want the new quotation content instead.
        </div>
      )}

      {message && (
        <div
          className={`mb-3 rounded-md border px-3 py-2 text-sm ${
            message.type === 'ok' ? 'border-success-100 bg-success-100/50 text-success-700' : 'border-coral-500/30 bg-coral-500/5 text-coral-600'
          }`}
        >
          {message.text}
        </div>
      )}

      {!editing ? (
        <ReadOnlyView effective={effective} onReset={(s) => setConfirmReset(s)} confirmReset={confirmReset} onConfirm={handleReset} onCancelConfirm={() => setConfirmReset(null)} disabled={isPending} />
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field label="Hotel Name" value={hotelName} onChange={setHotelName} />
            <Field label="Cabin Baggage" value={cabinBaggage} onChange={setCabinBaggage} />
            <Field label="Checked Baggage" value={checkedBaggage} onChange={setCheckedBaggage} />
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink-900">Flights</h3>
              <button
                type="button"
                onClick={() => setFlights((rows) => [...rows, { ...EMPTY_FLIGHT }])}
                className="rounded-md border border-sand-200 px-3 py-1.5 text-xs font-medium text-ink-700 hover:bg-sand-100"
              >
                + Add Flight
              </button>
            </div>
            <div className="space-y-3">
              {flights.map((f, i) => (
                <div key={i} className="rounded-md border border-sand-100 p-3">
                  <div className="mb-2 flex justify-end">
                    <button type="button" onClick={() => setFlights((rows) => rows.filter((_, idx) => idx !== i))} className="text-xs font-medium text-coral-600 hover:underline">
                      Remove
                    </button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label="Airline" value={f.airline} onChange={(v) => updateFlight(i, { airline: v })} />
                    <Field label="Flight Number" value={f.flightNumber} onChange={(v) => updateFlight(i, { flightNumber: v })} />
                    <Field label="Route" value={f.route} onChange={(v) => updateFlight(i, { route: v })} />
                    <Field label="Departure" value={f.departure} onChange={(v) => updateFlight(i, { departure: v })} />
                    <Field label="Arrival" value={f.arrival} onChange={(v) => updateFlight(i, { arrival: v })} />
                    <span className="hidden sm:block" />
                    <Field label="Departure Time" value={f.departureTime} onChange={(v) => updateFlight(i, { departureTime: v })} />
                    <Field label="Arrival Time" value={f.arrivalTime} onChange={(v) => updateFlight(i, { arrivalTime: v })} />
                    <span className="hidden sm:block" />
                    <Field label="Booking Reference / PNR" value={f.bookingReference} onChange={(v) => updateFlight(i, { bookingReference: v })} />
                    <Field label="Terminal" value={f.terminal} onChange={(v) => updateFlight(i, { terminal: v })} />
                    <Field label="Special Instructions" value={f.specialInstructions} onChange={(v) => updateFlight(i, { specialInstructions: v })} />
                  </div>
                </div>
              ))}
              {flights.length === 0 && <p className="text-sm text-ink-500">No flights.</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Inclusions (one per line)" value={inclusionsText} onChange={setInclusionsText} textarea rows={8} />
            <Field label="Exclusions (one per line)" value={exclusionsText} onChange={setExclusionsText} textarea rows={8} />
          </div>

          <div>
            <h3 className="mb-2 text-sm font-semibold text-ink-900">Daily Itinerary</h3>
            <div className="space-y-3">
              {days.map((d, i) => (
                <div key={i} className="rounded-md border border-sand-100 p-3">
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-harbor-700">Day {d.dayNumber}</p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Title" value={d.title} onChange={(v) => updateDay(i, { title: v })} />
                    <Field label="Date (YYYY-MM-DD)" value={d.dayDate ?? ''} onChange={(v) => updateDay(i, { dayDate: v || null })} />
                    <Field label="Description" value={d.description} onChange={(v) => updateDay(i, { description: v })} textarea />
                    <Field label="Activities (one per line)" value={d.activitiesText} onChange={(v) => updateDay(i, { activitiesText: v })} textarea rows={4} />
                    <Field label="Pickup Time" value={d.pickupTime} onChange={(v) => updateDay(i, { pickupTime: v })} />
                    <Field label="Meeting Point" value={d.meetingPoint} onChange={(v) => updateDay(i, { meetingPoint: v })} />
                    <Field label="Meals" value={d.meals} onChange={(v) => updateDay(i, { meals: v })} />
                    <Field label="Free Time" value={d.freeTime} onChange={(v) => updateDay(i, { freeTime: v })} />
                    <Field label="Operational Notes" value={d.operationalNotes} onChange={(v) => updateDay(i, { operationalNotes: v })} textarea />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function ResetControl({
  section,
  customized,
  confirmReset,
  onReset,
  onConfirm,
  onCancelConfirm,
  disabled,
}: {
  section: TripSection;
  customized: boolean;
  confirmReset: TripSection | null;
  onReset: (s: TripSection) => void;
  onConfirm: (s: TripSection) => void;
  onCancelConfirm: () => void;
  disabled: boolean;
}) {
  if (!customized) return null;
  if (confirmReset === section) {
    return (
      <span className="ml-2 inline-flex items-center gap-2 text-xs">
        <span className="text-ink-700">Discard your edits to this section?</span>
        <button type="button" disabled={disabled} onClick={() => onConfirm(section)} className="font-medium text-coral-600 hover:underline">
          Yes, reset
        </button>
        <button type="button" onClick={onCancelConfirm} className="font-medium text-ink-500 hover:underline">
          Keep
        </button>
      </span>
    );
  }
  return (
    <span className="ml-2 inline-flex items-center gap-2 text-xs">
      <span className="rounded bg-harbor-100 px-1.5 py-0.5 font-medium text-harbor-700">Edited</span>
      <button type="button" onClick={() => onReset(section)} className="font-medium text-ink-500 hover:underline">
        Reset to quotation
      </button>
    </span>
  );
}

function ReadOnlyView({
  effective,
  onReset,
  confirmReset,
  onConfirm,
  onCancelConfirm,
  disabled,
}: {
  effective: EffectiveTripContent;
  onReset: (s: TripSection) => void;
  confirmReset: TripSection | null;
  onConfirm: (s: TripSection) => void;
  onCancelConfirm: () => void;
  disabled: boolean;
}) {
  const reset = (section: TripSection) => (
    <ResetControl
      section={section}
      customized={effective.customized[section]}
      confirmReset={confirmReset}
      onReset={onReset}
      onConfirm={onConfirm}
      onCancelConfirm={onCancelConfirm}
      disabled={disabled}
    />
  );

  return (
    <div className="space-y-5 text-sm">
      <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-3">
        <p>
          <span className="text-ink-500">Hotel:</span> <span className="text-ink-900">{effective.hotelName || '—'}</span>
          {reset('hotelName')}
        </p>
        <p>
          <span className="text-ink-500">Cabin baggage:</span> <span className="text-ink-900">{effective.cabinBaggage || '—'}</span>
        </p>
        <p>
          <span className="text-ink-500">Checked baggage:</span> <span className="text-ink-900">{effective.checkedBaggage || '—'}</span>
        </p>
      </div>

      <div>
        <h3 className="mb-1 font-semibold text-ink-900">Flights{reset('flights')}</h3>
        {effective.flights.length === 0 && <p className="text-ink-500">No flights.</p>}
        <div className="space-y-2">
          {effective.flights.map((f, i) => (
            <div key={i} className="rounded-md border border-sand-100 p-2">
              <p className="text-ink-900">
                {f.airline} {f.flightNumber} — {f.route} <span className="text-ink-500">({f.departureTime} → {f.arrivalTime})</span>
              </p>
              <ReadRow label="Booking Ref" value={f.bookingReference} />
              <ReadRow label="Terminal" value={f.terminal} />
              <ReadRow label="Special Instructions" value={f.specialInstructions} />
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <h3 className="mb-1 font-semibold text-ink-900">Inclusions{reset('inclusions')}</h3>
          <ul className="list-disc space-y-0.5 pl-5 text-ink-700">
            {effective.inclusions.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          {effective.inclusions.length === 0 && <p className="text-ink-500">None listed.</p>}
        </div>
        <div>
          <h3 className="mb-1 font-semibold text-ink-900">Exclusions{reset('exclusions')}</h3>
          <ul className="list-disc space-y-0.5 pl-5 text-ink-700">
            {effective.exclusions.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          {effective.exclusions.length === 0 && <p className="text-ink-500">None listed.</p>}
        </div>
      </div>

      <div>
        <h3 className="mb-1 font-semibold text-ink-900">Daily Itinerary{reset('days')}</h3>
        <div className="space-y-2">
          {effective.days.map((d, i) => (
            <div key={i} className="rounded-md border border-sand-100 p-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-harbor-700">Day {d.dayNumber}</p>
              <p className="font-medium text-ink-900">{d.title}</p>
              {d.description && <p className="text-ink-700">{d.description}</p>}
              {d.activities.length > 0 && (
                <ul className="list-disc pl-5 text-ink-700">
                  {d.activities.map((a, j) => (
                    <li key={j}>{a}</li>
                  ))}
                </ul>
              )}
              <ReadRow label="Pickup Time" value={d.pickupTime} />
              <ReadRow label="Meeting Point" value={d.meetingPoint} />
              <ReadRow label="Meals" value={d.meals} />
              <ReadRow label="Free Time" value={d.freeTime} />
              <ReadRow label="Notes" value={d.operationalNotes} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
