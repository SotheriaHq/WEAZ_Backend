export type DestinationCatalogEntry = Readonly<{
  id: string; countryCode: string; subdivisionCode: string;
  countryLabels: readonly string[]; subdivisionLabels: readonly string[];
  timeZones?: readonly string[];
}>;

const label = (value: unknown) => typeof value === 'string'
  ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '';
const safeText = (value: unknown) => typeof value === 'string' && !!value.trim() ? value.trim() : '';

export function resolveOwnedDeliveryDestination(
  persistedOwnerAddresses: unknown,
  addressId: string,
  destinationId: string,
  activeCatalog: readonly DestinationCatalogEntry[],
) {
  if (!safeText(addressId) || !safeText(destinationId) || !Array.isArray(persistedOwnerAddresses)) return null;
  const matches = persistedOwnerAddresses.filter(
    entry => entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === addressId,
  );
  const destinations = activeCatalog.filter(destination => destination.id === destinationId);
  if (matches.length !== 1 || destinations.length !== 1) return null;
  const entry = matches[0] as Record<string, unknown>;
  const destination = destinations[0];
  const country = label(entry.country);
  const state = label(entry.state);
  if (!country || !state || !safeText(entry.street) || !safeText(entry.city) ||
      !destination.countryLabels.some(name => label(name) === country) ||
      !destination.subdivisionLabels.some(name => label(name) === state)) return null;
  return {
    addressId, destinationId, countryCode: destination.countryCode,
    subdivisionCode: destination.subdivisionCode,
    addressVersion: {
      street: safeText(entry.street), apartment: safeText(entry.apartment),
      city: safeText(entry.city), state, country, postalCode: safeText(entry.postalCode),
    },
  };
}

export function configuredStandardDeliveryDestinations(raw: string | undefined): DestinationCatalogEntry[] {
  if (!raw || raw.length > 100000) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > 500) return [];
    const zoneValid = (zone: unknown) => {
      if (typeof zone !== 'string' || zone.length > 64 || !/^(?:[A-Za-z_]+\/)+[A-Za-z_+-]+$/.test(zone)) return false;
      try { return !!new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; }
      catch { return false; }
    };
    const ids = new Set<string>();
    const locations = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || !/^[a-z0-9-]{1,64}$/.test(item.id) ||
          !/^[A-Z]{2}$/.test(item.countryCode) || !/^[A-Z0-9]{1,6}$/.test(item.subdivisionCode) ||
          ![item.countryLabels, item.subdivisionLabels].every(values => Array.isArray(values) &&
            values.length > 0 && values.length <= 10 && values.every(value =>
              typeof value === 'string' && value.length <= 120 && label(value))) ||
          (item.timeZones !== undefined && (!Array.isArray(item.timeZones) || !item.timeZones.length ||
            item.timeZones.length > 5 || !item.timeZones.every(zoneValid) ||
            new Set(item.timeZones).size !== item.timeZones.length))) return [];
      const location = `${item.countryCode}:${item.subdivisionCode}`;
      if (ids.has(item.id) || locations.has(location)) return [];
      ids.add(item.id);
      locations.add(location);
    }
    return parsed as DestinationCatalogEntry[];
  } catch { return []; }
}
