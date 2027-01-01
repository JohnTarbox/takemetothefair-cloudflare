// Google Maps Geocoding and Places API (server-side fetch, edge-compatible)
import { fetchWithTimeout } from "@/lib/fetch-timeout";
import { guardedFetch } from "@takemetothefair/site-fetch";

/**
 * OPE-1988 (SSRF1) — what kind of Google Maps link `raw` is, decided on the
 * PARSED hostname, never a substring. `url.includes("maps.app.goo.gl")` let
 * `http://<any-host>/?maps.app.goo.gl` through to a redirect-following fetch.
 *
 * - "short": a link that must be followed to find the place
 *   (maps.app.goo.gl, goo.gl/maps/…, share.google)
 * - "full": a google.com/maps or maps.google.com link, parsed without a fetch
 * - null: anything else, including non-http(s) schemes
 */
export function classifyGoogleMapsUrl(raw: string): "short" | "full" | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (host === "maps.app.goo.gl" || host === "share.google") return "short";
  if (host === "goo.gl" && u.pathname.startsWith("/maps")) return "short";
  if (host === "maps.google.com") return "full";
  if ((host === "google.com" || host === "www.google.com") && u.pathname.startsWith("/maps")) {
    return "full";
  }
  return null;
}

/**
 * Result type for resolveGoogleMapsUrl that can indicate partial matches.
 * When a share.google link can't determine the exact location, suggestedQuery
 * is set so the client can prompt the user to search by name.
 */
export interface ResolveResult {
  place: PlaceLookupResult | null;
  suggestedQuery?: string;
}

interface GeocodeResult {
  lat: number;
  lng: number;
  zip: string | null;
  placeId: string;
}

export interface PlaceLookupResult {
  name: string | null;
  phone: string | null;
  website: string | null;
  lat: number | null;
  lng: number | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  formattedAddress: string | null;
  photoUrl: string | null;
  googlePlaceId: string | null;
  googleMapsUrl: string | null;
  openingHours: string | null;
  googleRating: number | null;
  googleRatingCount: number | null;
  googleTypes: string | null;
  accessibility: string | null;
  parking: string | null;
  description: string | null;
  businessStatus: string | null;
  outdoorSeating: boolean | null;
}

export interface AutocompleteSuggestion {
  placeId: string;
  mainText: string;
  secondaryText: string;
  fullText: string;
}

interface GeocodingResponse {
  status: string;
  results: Array<{
    geometry: {
      location: { lat: number; lng: number };
      /**
       * ROOFTOP | RANGE_INTERPOLATED | GEOMETRIC_CENTER | APPROXIMATE.
       * APPROXIMATE means Google fell back to a city-level centroid rather
       * than locating the address — see GeocodeDetail.
       */
      location_type?: string;
    };
    place_id: string;
    formatted_address?: string;
    /** Google matched only part of the query — the rest was guessed. */
    partial_match?: boolean;
    address_components: Array<{
      long_name: string;
      short_name: string;
      types: string[];
    }>;
  }>;
}

// Shared shape for a single place object from the Places API (New)
interface PlaceObject {
  id: string;
  displayName?: { text: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  nationalPhoneNumber?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  photos?: Array<{ name: string }>;
  addressComponents?: Array<{
    longText: string;
    shortText: string;
    types: string[];
  }>;
  regularOpeningHours?: unknown;
  rating?: number;
  userRatingCount?: number;
  types?: string[];
  accessibilityOptions?: unknown;
  parkingOptions?: unknown;
  editorialSummary?: { text: string };
  businessStatus?: string;
  outdoorSeating?: boolean;
}

interface PlacesSearchResponse {
  places?: PlaceObject[];
}

interface AutocompleteResponse {
  suggestions?: Array<{
    placePrediction?: {
      placeId: string;
      text?: { text: string };
      structuredFormat?: {
        mainText?: { text: string };
        secondaryText?: { text: string };
      };
    };
  }>;
}

// Field mask shared between getPlaceById and lookupPlace
const PLACE_FIELD_MASK =
  "id,displayName,formattedAddress,location,nationalPhoneNumber,websiteUri,googleMapsUri,addressComponents,photos,regularOpeningHours,rating,userRatingCount,types,accessibilityOptions,parkingOptions,editorialSummary,businessStatus,outdoorSeating";

const SEARCH_FIELD_MASK = PLACE_FIELD_MASK.split(",")
  .map((f) => `places.${f}`)
  .join(",");

/**
 * Parse a PlaceObject from the Google Places API (New) into our PlaceLookupResult.
 * Shared by lookupPlace and getPlaceById to avoid duplication.
 */
async function parsePlaceObject(place: PlaceObject, apiKey: string): Promise<PlaceLookupResult> {
  // OPE-228 — a component with no `types` array must not crash the walk. Google
  // has returned typeless components; `c.types.includes` on one throws "Cannot
  // read properties of undefined (reading 'includes')". Guard the array access.
  const getComponent = (type: string) =>
    place.addressComponents?.find((c) => c.types?.includes(type));
  const streetNumber = getComponent("street_number")?.longText || "";
  const route = getComponent("route")?.longText || "";
  const streetAddress = [streetNumber, route].filter(Boolean).join(" ") || null;
  const cityComponent = getComponent("locality")?.longText || null;
  const stateComponent = getComponent("administrative_area_level_1")?.shortText || null;
  const zipComponent = getComponent("postal_code");

  // Fetch photo URL if available
  let photoUrl: string | null = null;
  if (place.photos?.length) {
    try {
      const photoName = place.photos[0].name;
      const photoRes = await fetchWithTimeout(
        `https://places.googleapis.com/v1/${photoName}/media?maxWidthPx=800&key=${apiKey}&skipHttpRedirect=true`,
        { timeoutMs: 5000 }
      );
      if (photoRes.ok) {
        const photoData = (await photoRes.json()) as { photoUri?: string };
        photoUrl = photoData.photoUri || null;
      }
    } catch {
      // Photo fetch failed, continue without it
    }
  }

  return {
    name: place.displayName?.text || null,
    phone: place.nationalPhoneNumber || null,
    website: place.websiteUri || null,
    lat: place.location?.latitude ?? null,
    lng: place.location?.longitude ?? null,
    address: streetAddress,
    city: cityComponent,
    state: stateComponent,
    zip: zipComponent?.shortText || null,
    formattedAddress: place.formattedAddress || null,
    photoUrl,
    googlePlaceId: place.id || null,
    googleMapsUrl: place.googleMapsUri || null,
    openingHours: place.regularOpeningHours ? JSON.stringify(place.regularOpeningHours) : null,
    googleRating: place.rating ?? null,
    googleRatingCount: place.userRatingCount ?? null,
    googleTypes: place.types ? JSON.stringify(place.types) : null,
    accessibility: place.accessibilityOptions ? JSON.stringify(place.accessibilityOptions) : null,
    parking: place.parkingOptions ? JSON.stringify(place.parkingOptions) : null,
    description: place.editorialSummary?.text || null,
    businessStatus: place.businessStatus || null,
    outdoorSeating: place.outdoorSeating ?? null,
  };
}

/**
 * OPE-207 — the same geocode, plus the signals needed to judge whether the pin
 * is trustworthy enough to store on a venue.
 *
 * `geocodeAddress` (below) intentionally throws these away and returns the top
 * hit; that's fine for the interactive admin form where a human eyeballs the
 * pin on a map. It is NOT fine for an unattended tool writing coordinates that
 * OPE-203 then uses to attribute photos to a fair within a 1.5-mile radius — a
 * city-centroid pin there means silently matching the wrong venue, or none.
 */
export interface GeocodeDetail extends GeocodeResult {
  formattedAddress: string | null;
  /** How many results Google returned. >1 means the query was ambiguous. */
  candidateCount: number;
  /** Google matched only part of the query and guessed the rest. */
  partialMatch: boolean;
  /**
   * ROOFTOP (best) | RANGE_INTERPOLATED | GEOMETRIC_CENTER | APPROXIMATE.
   * APPROXIMATE = a city/region centroid, which can sit miles from a rural
   * fairground's actual gate.
   */
  locationType: string | null;
  /** OPE-1290 — the TOP result's `street_number` ("5"). Null when it has none. */
  streetNumber: string | null;
  /** OPE-1290 — the top result's `route`, long and short form ("Park Street", "Park St"). */
  routeNames: string[];
}

export async function geocodeAddressDetailed(
  address: string,
  city: string,
  state: string,
  zip?: string,
  apiKey?: string | null
): Promise<GeocodeDetail | null> {
  if (!apiKey) return null;

  const parts = [address, city, state, zip].filter(Boolean).join(", ");
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(parts)}&key=${apiKey}`;

  try {
    const res = await fetchWithTimeout(url, { timeoutMs: 8000 });
    if (!res.ok) return null;

    const data = (await res.json()) as GeocodingResponse;
    if (data.status !== "OK" || !data.results.length) return null;

    const result = data.results[0];
    // OPE-228 — guard both the array and each component's `types` (a typeless
    // component from Google would otherwise throw on `.includes`).
    const component = (type: string) =>
      result.address_components?.find((c) => c.types?.includes(type));
    const zipComponent = component("postal_code");
    const route = component("route");

    return {
      lat: result.geometry.location.lat,
      lng: result.geometry.location.lng,
      zip: zipComponent?.short_name || null,
      placeId: result.place_id,
      formattedAddress: result.formatted_address ?? null,
      candidateCount: data.results.length,
      partialMatch: result.partial_match === true,
      locationType: result.geometry.location_type ?? null,
      streetNumber: component("street_number")?.long_name || null,
      routeNames: [route?.long_name, route?.short_name].filter((n): n is string => Boolean(n)),
    };
  } catch {
    return null;
  }
}

/**
 * Top-hit geocode. Delegates to `geocodeAddressDetailed` so there is exactly
 * one HTTP + parse path to keep correct; callers that don't care about match
 * quality keep the original narrow shape.
 */
export async function geocodeAddress(
  address: string,
  city: string,
  state: string,
  zip?: string,
  apiKey?: string | null
): Promise<GeocodeResult | null> {
  const detail = await geocodeAddressDetailed(address, city, state, zip, apiKey);
  if (!detail) return null;
  return { lat: detail.lat, lng: detail.lng, zip: detail.zip, placeId: detail.placeId };
}

export async function lookupPlace(
  name: string,
  city: string,
  state: string,
  apiKey?: string | null,
  options?: { address?: string; lat?: number; lng?: number }
): Promise<PlaceLookupResult | null> {
  if (!apiKey) return null;

  const address = options?.address;
  const textQuery = address ? `${name} ${address} ${city} ${state}` : `${name} ${city} ${state}`;
  const url = "https://places.googleapis.com/v1/places:searchText";

  const headers = {
    "Content-Type": "application/json",
    "X-Goog-Api-Key": apiKey,
    "X-Goog-FieldMask": SEARCH_FIELD_MASK,
  };

  const buildBody = (query: string) => {
    const body: Record<string, unknown> = { textQuery: query };
    if (options?.lat != null && options?.lng != null) {
      body.locationBias = {
        circle: {
          center: { latitude: options.lat, longitude: options.lng },
          radius: 5000.0,
        },
      };
    }
    return body;
  };

  try {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers,
      body: JSON.stringify(buildBody(textQuery)),
      timeoutMs: 8000,
    });

    if (!res.ok) return null;

    let data = (await res.json()) as PlacesSearchResponse;

    // Retry with address-only query if no results and address was provided
    if (!data.places?.length && address) {
      const fallbackQuery = `${address} ${city} ${state}`;
      const retryRes = await fetchWithTimeout(url, {
        method: "POST",
        headers,
        body: JSON.stringify(buildBody(fallbackQuery)),
        timeoutMs: 8000,
      });
      if (retryRes.ok) {
        data = (await retryRes.json()) as PlacesSearchResponse;
      }
    }

    if (!data.places?.length) return null;

    return parsePlaceObject(data.places[0], apiKey);
  } catch {
    return null;
  }
}

/**
 * Autocomplete place names using the Places API (New) autocomplete endpoint.
 * Returns lightweight suggestions suitable for typeahead UI.
 */
export async function autocompletePlace(
  input: string,
  apiKey: string
): Promise<AutocompleteSuggestion[]> {
  const url = "https://places.googleapis.com/v1/places:autocomplete";

  try {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
      },
      body: JSON.stringify({ input }),
      timeoutMs: 5000,
    });

    if (!res.ok) return [];

    const data = (await res.json()) as AutocompleteResponse;
    if (!data.suggestions?.length) return [];

    return data.suggestions
      .filter((s) => s.placePrediction?.placeId)
      .map((s) => {
        const p = s.placePrediction!;
        return {
          placeId: p.placeId,
          mainText: p.structuredFormat?.mainText?.text || p.text?.text || "",
          secondaryText: p.structuredFormat?.secondaryText?.text || "",
          fullText: p.text?.text || "",
        };
      });
  } catch {
    return [];
  }
}

/**
 * Fetch full place details by placeId using the Places API (New).
 */
export async function getPlaceById(
  placeId: string,
  apiKey: string
): Promise<PlaceLookupResult | null> {
  const url = `https://places.googleapis.com/v1/places/${placeId}`;

  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": PLACE_FIELD_MASK,
      },
      timeoutMs: 8000,
    });

    if (!res.ok) return null;

    const place = (await res.json()) as PlaceObject;
    if (!place.id) return null;

    return parsePlaceObject(place, apiKey);
  } catch {
    return null;
  }
}

/**
 * Resolve a Google Maps URL (including short links like maps.app.goo.gl)
 * to a PlaceLookupResult by following redirects and extracting place info.
 */
export async function resolveGoogleMapsUrl(url: string, apiKey: string): Promise<ResolveResult> {
  try {
    // Follow redirects to get the final URL
    let finalUrl = url;
    const kind = classifyGoogleMapsUrl(url);
    if (kind === null) return { place: null };
    if (kind === "short") {
      // OPE-1988 (SSRF1): every redirect hop is re-checked by the OPE-1370
      // guard; only the final URL is used, so the body is discarded unread.
      const res = await guardedFetch(url, { maxBytes: 64 * 1024, timeoutMs: 8000 });
      res.cancel();
      finalUrl = res.url;

      // Google may block datacenter IPs with 429 → redirect to google.com/sorry.
      // The sorry page's "continue" param contains the original target URL.
      if (finalUrl.includes("google.com/sorry")) {
        try {
          const sorryUrl = new URL(finalUrl);
          const continueUrl = sorryUrl.searchParams.get("continue");
          if (continueUrl) {
            finalUrl = decodeURIComponent(continueUrl);
          }
        } catch {
          // couldn't parse sorry URL, continue with what we have
        }
      }
    }

    // Handle share.google links that redirect to Google Search with kgmid + q params
    // e.g. https://www.google.com/search?...&q=Place+Name&kgmid=/g/xxx
    // The kgmid uniquely identifies a specific location, but Google's APIs don't
    // accept it directly. Server-side resolution via Maps page scraping is unreliable:
    // Google either blocks datacenter IPs (429) or returns the data center's location
    // coordinates instead of the venue's. We return the query name so the client can
    // prompt the user to search by name (which uses the Places Autocomplete API).
    if (finalUrl.includes("google.com/search") || finalUrl.includes("google.com/share.google")) {
      const parsed = new URL(finalUrl);
      const query = parsed.searchParams.get("q");
      const kgmid = parsed.searchParams.get("kgmid");

      if (query && kgmid) {
        return { place: null, suggestedQuery: query };
      }

      // Non-kgmid search URLs: use just the query
      if (query) {
        const place = await lookupPlace(query, "", "", apiKey);
        return { place };
      }
    }

    // Try to extract placeId from the URL
    // Pattern: /place/.../@.../data=...!1s<placeId>  or  ?ftid=<placeId>
    const placeIdPatterns = [
      /[!?&]ftid=(0x[a-f0-9]+:0x[a-f0-9]+)/i,
      /data=.*!1s(0x[a-f0-9]+:0x[a-f0-9]+)/i,
      /place_id[=:]([A-Za-z0-9_-]+)/i,
    ];

    for (const pattern of placeIdPatterns) {
      const match = finalUrl.match(pattern);
      if (match?.[1]) {
        const place = await getPlaceById(match[1], apiKey);
        if (place) return { place };
      }
    }

    // Try to extract place name and coordinates from the URL
    // Pattern: /place/Place+Name/@lat,lng,...
    const placeNameMatch = finalUrl.match(/\/place\/([^/@]+)\/@(-?[\d.]+),(-?[\d.]+)/);
    if (placeNameMatch) {
      const placeName = decodeURIComponent(placeNameMatch[1]).replace(/\+/g, " ");
      const lat = parseFloat(placeNameMatch[2]);
      const lng = parseFloat(placeNameMatch[3]);
      const place = await lookupPlace(placeName, "", "", apiKey, { lat, lng });
      return { place };
    }

    // Try directions URL: /dir//Destination/@lat,lng or /dir/Origin/Destination/@lat,lng
    const dirMatch = finalUrl.match(/\/dir\/[^/]*\/([^/@]+)(?:\/@(-?[\d.]+),(-?[\d.]+))?/);
    if (dirMatch) {
      const destination = decodeURIComponent(dirMatch[1]).replace(/\+/g, " ");
      const lat = dirMatch[2] ? parseFloat(dirMatch[2]) : undefined;
      const lng = dirMatch[3] ? parseFloat(dirMatch[3]) : undefined;
      const place = await lookupPlace(destination, "", "", apiKey, { lat, lng });
      return { place };
    }

    // Try just coordinates pattern: /@lat,lng
    const coordMatch = finalUrl.match(/\/@(-?[\d.]+),(-?[\d.]+)/);

    // Try to extract a search query: /search/query
    const searchMatch = finalUrl.match(/\/search\/([^/@?]+)/);
    if (searchMatch) {
      const query = decodeURIComponent(searchMatch[1]).replace(/\+/g, " ");
      const lat = coordMatch ? parseFloat(coordMatch[1]) : undefined;
      const lng = coordMatch ? parseFloat(coordMatch[2]) : undefined;
      const place = await lookupPlace(query, "", "", apiKey, { lat, lng });
      return { place };
    }

    // Last resort: extract any place name from /place/Name
    const simplePlaceMatch = finalUrl.match(/\/place\/([^/@?]+)/);
    if (simplePlaceMatch) {
      const placeName = decodeURIComponent(simplePlaceMatch[1]).replace(/\+/g, " ");
      const place = await lookupPlace(placeName, "", "", apiKey);
      return { place };
    }

    return { place: null };
  } catch {
    return { place: null };
  }
}

/**
 * OPE-1480 — just the two Google fields the event page's "Visiting" box shows
 * (OPE-1479), by Place id, with a NARROW field mask so the call bills only what
 * it reads. `{}` means Google answered and holds none ("Google has none"); null
 * means the call failed and nothing may be written from it.
 */
export async function fetchPlaceAccessParking(
  placeId: string,
  apiKey: string
): Promise<{ accessibility: string; parking: string } | null> {
  try {
    const res = await fetchWithTimeout(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      {
        headers: {
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "id,accessibilityOptions,parkingOptions",
        },
        timeoutMs: 8000,
      }
    );
    if (!res.ok) return null;
    const place = (await res.json()) as PlaceObject;
    if (!place.id) return null;
    return {
      accessibility: JSON.stringify(place.accessibilityOptions ?? {}),
      parking: JSON.stringify(place.parkingOptions ?? {}),
    };
  } catch {
    return null;
  }
}
