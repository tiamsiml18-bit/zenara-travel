-- ============================================================================
-- Detailed Itinerary: agent edits to trip details (additive only)
--
-- Lets an agent edit the trip details shown on ONE itinerary — hotel name,
-- baggage, flights, inclusions/exclusions and the daily itinerary — without
-- touching the quotation, the booking or any payment record. Every column
-- is nullable and new; no existing column, constraint, policy or row is
-- changed, so this is safe to apply to a live database and a no-op for
-- every existing itinerary until an agent saves an edit.
--
-- "Override" columns hold a COMPLETE replacement for that section. NULL
-- means "follow the quotation". The application only stores an override
-- when the agent's version actually differs from the quotation, and never
-- overwrites one when the quotation is later revised.
-- ============================================================================

alter table detailed_itineraries
  add column hotel_name_override text,
  add column cabin_baggage text,
  add column checked_baggage text,
  add column inclusions_override jsonb,
  add column exclusions_override jsonb,
  add column flights_override jsonb,
  add column days_override jsonb,
  -- The quotation version the agent was looking at when the overrides were
  -- last saved; lets the page say "the quotation has changed since you edited".
  add column edited_source_version_id uuid references quotation_versions(id);

-- No new RLS policy is needed: detailed_itineraries_all (0007) already
-- covers every column of this table.
