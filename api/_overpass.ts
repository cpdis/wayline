/**
 * Shared OpenStreetMap query client: Geofabrik Postpass (PostGIS SQL) first, the public
 * Overpass API as fallback. Used by /api/discover and the Worker's /api/pois.
 *
 * Both helpers throw on any failure (HTTP error, timeout, non-JSON body) so callers decide how to
 * degrade; neither swallows errors or returns an empty result on failure.
 */

export const POSTPASS_ENDPOINT = 'https://postpass.geofabrik.de/api/0.2/interpreter';
export const OVERPASS_FALLBACK_ENDPOINT = 'https://overpass-api.de/api/interpreter';

/** Identifies Wayline to the OSM services (Postpass, Overpass, FOSSGIS Valhalla), with a contact address as their usage policies ask. */
export const OSM_USER_AGENT = 'WaylineRouteStudio/1.0 (+https://wayline.run; hello@wayline.run)';

export const POSTPASS_TIMEOUT_MS = 7500;
export const OVERPASS_TIMEOUT_MS = 6500;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OsmQueryOptions {
  /** Override for tests and loopback smoke tests. Defaults to the public endpoint. */
  endpoint?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  /** Extra abort signal (e.g. the caller's overall deadline). */
  signal?: AbortSignal;
}

export interface PostpassFeature {
  geometry?: {
    type?: string;
    coordinates?: number[];
  };
  properties?: Record<string, string | null | undefined>;
}

export interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

/** Thrown for upstream failures; `status` is the upstream HTTP status when there was one. */
export class OsmUpstreamError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'OsmUpstreamError';
    this.status = status;
  }
}

function linkedSignal(timeoutMs: number, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
  };
}

/** Runs a Postpass SQL query and returns its GeoJSON features. */
export async function queryPostpassFeatures(
  sql: string,
  options: OsmQueryOptions = {}
): Promise<PostpassFeature[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { signal, done } = linkedSignal(options.timeoutMs ?? POSTPASS_TIMEOUT_MS, options.signal);
  try {
    const upstream = await fetchImpl(options.endpoint ?? POSTPASS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Referer: 'https://wayline.run',
        'User-Agent': OSM_USER_AGENT,
      },
      body: new URLSearchParams({ data: sql }).toString(),
      signal,
    });
    if (!upstream.ok) {
      throw new OsmUpstreamError(`Postpass HTTP ${upstream.status}`, upstream.status);
    }
    const json = (await upstream.json()) as { features?: PostpassFeature[] };
    if (!json || typeof json !== 'object') throw new OsmUpstreamError('Postpass malformed JSON');
    return Array.isArray(json.features) ? json.features : [];
  } finally {
    done();
  }
}

/** Runs an Overpass QL query and returns its elements. */
export async function queryOverpassElements(
  query: string,
  options: OsmQueryOptions = {}
): Promise<OverpassElement[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { signal, done } = linkedSignal(options.timeoutMs ?? OVERPASS_TIMEOUT_MS, options.signal);
  try {
    const upstream = await fetchImpl(options.endpoint ?? OVERPASS_FALLBACK_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': OSM_USER_AGENT,
      },
      body: `data=${encodeURIComponent(query)}`,
      signal,
    });
    if (!upstream.ok) {
      throw new OsmUpstreamError(`Overpass HTTP ${upstream.status}`, upstream.status);
    }
    const text = await upstream.text();
    if (!text.trimStart().startsWith('{')) {
      // Overpass answers overload and rate limiting with an HTML/XML page (sometimes as 200).
      throw new OsmUpstreamError('Overpass non-JSON response');
    }
    const json = JSON.parse(text) as { elements?: OverpassElement[] };
    return Array.isArray(json.elements) ? json.elements : [];
  } finally {
    done();
  }
}
