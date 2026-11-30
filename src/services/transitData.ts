import { getTransitLinesGeoJson, getTransitStopsGeoJson } from './gtfsApi';

function unwrapFeatureCollection(payload: unknown): { features?: unknown[] } | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const candidate =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : record;
  return Array.isArray(candidate.features) ? (candidate as { features: unknown[] }) : null;
}

/**
 * Load Klang Valley Rail Network GeoJSON data (lines and stops).
 * Uses the live backend GTFS API endpoints (/api/gtfs/geojson/lines, /api/gtfs/geojson/stops)
 * with graceful fallback to local data assets if offline or empty.
 */
export async function loadRailNetworkData(): Promise<{ lines: unknown; stops: unknown }> {
  let resolvedLines: { features?: unknown[] } | null = null;
  let resolvedStops: { features?: unknown[] } | null = null;

  try {
    const [lines, stops] = await Promise.all([
      getTransitLinesGeoJson(),
      getTransitStopsGeoJson(),
    ]);
    resolvedLines = unwrapFeatureCollection(lines);
    resolvedStops = unwrapFeatureCollection(stops);
  } catch (error) {
    console.warn('[transitData] Backend GTFS GeoJSON request failed, falling back to local files:', error);
  }

  const hasLines = Boolean(resolvedLines?.features && resolvedLines.features.length > 0);
  const hasStops = Boolean(resolvedStops?.features && resolvedStops.features.length > 0);

  if (hasLines && hasStops) {
    return { lines: resolvedLines, stops: resolvedStops };
  }

  const [fallbackLines, fallbackStops] = await Promise.all([
    hasLines
      ? Promise.resolve(resolvedLines)
      : fetch('/data/kl_rail_lines.json').then((res) => {
          if (!res.ok) throw new Error('Failed to fetch fallback GTFS lines data');
          return res.json();
        }),
    hasStops
      ? Promise.resolve(resolvedStops)
      : fetch('/data/kl_rail_stops.json').then((res) => {
          if (!res.ok) throw new Error('Failed to fetch fallback GTFS stops data');
          return res.json();
        }),
  ]);

  return { lines: fallbackLines, stops: fallbackStops };
}

/**
 * Load rail stops GeoJSON directly.
 */
export async function loadRailStops(): Promise<unknown> {
  try {
    return await getTransitStopsGeoJson();
  } catch (error) {
    console.warn('[transitData] Backend GTFS stops request failed, falling back to local file:', error);
    const response = await fetch('/data/kl_rail_stops.json');
    if (!response.ok) throw new Error('Failed to fetch rail stop data');
    return response.json();
  }
}
