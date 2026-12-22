// Vercel Edge Function for querying Culver's Flavor of the Day

export const config = {
  runtime: 'edge'
};

const CULVERS_API_BASE = 'https://www.culvers.com/api/locator/getLocations';

function haversineMiles(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

function cleanFlavorText(value) {
  return String(value || '')
    .replace(/^z\s*\*+\s*/i, '')
    .replace(/^\*+\s*/, '')
    .trim();
}

function isClosedFlavor(name, slug) {
  return (
    /restaurant-closed|store-closed|closed-today/i.test(String(slug || '')) ||
    /rest(?:au|ua)rant\s+closed|closed\s+today|store\s+closed/i.test(String(name || ''))
  );
}

function slimGeofence(loc, originLat, originLon) {
  const m = loc.metadata || {};
  const coords = loc.geometryCenter?.coordinates;
  const hasCoords = Array.isArray(coords) && coords.length === 2;
  const distanceMiles = hasCoords
    ? haversineMiles(originLat, originLon, coords[1], coords[0])
    : null;
  const storeLat = hasCoords && typeof coords[1] === 'number' ? Math.round(coords[1] * 1e5) / 1e5 : null;
  const storeLon = hasCoords && typeof coords[0] === 'number' ? Math.round(coords[0] * 1e5) / 1e5 : null;

  const cleanedName = cleanFlavorText(m.flavorOfDayName);
  const closed = isClosedFlavor(cleanedName, m.flavorOfDaySlug);
  const cleanedDesc = cleanFlavorText(m.flavorOfTheDayDescription);

  return {
    description: loc.description || '',
    distanceMiles,
    lat: storeLat,
    lon: storeLon,
    metadata: {
      name: m.name || '',
      slug: m.slug || '',
      street: m.street || '',
      city: m.city || '',
      state: m.state || '',
      postalCode: m.postalCode || '',
      driveThruHours: m.driveThruHours || '',
      dineInHours: m.dineInHours || '',
      flavorOfDayName: closed ? 'Restaurant Closed Today' : cleanedName,
      flavorOfDaySlug: m.flavorOfDaySlug || '',
      flavorOfTheDayDescription: cleanedDesc
    }
  };
}

export default async function handler(request) {
  const url = new URL(request.url);
  const searchParams = url.searchParams;

  // Extract latitude and longitude from query params or fallback to Vercel Edge IP-Geo headers
  const usedEdgeGeo = !searchParams.get('lat') && !(searchParams.get('long') || searchParams.get('lon'));
  const latStr = searchParams.get('lat') || request.headers.get('x-vercel-ip-latitude');
  const lonStr = searchParams.get('long') || searchParams.get('lon') || request.headers.get('x-vercel-ip-longitude');
  const city = request.headers.get('x-vercel-ip-city') || '';
  const region = request.headers.get('x-vercel-ip-country-region') || '';

  if (!latStr || !lonStr) {
    return new Response(
      JSON.stringify({
        error: 'Missing coordinates',
        message: 'Please provide valid lat and lon query parameters, or enable location services.'
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff'
        }
      }
    );
  }

  const lat = parseFloat(latStr);
  const lon = parseFloat(lonStr);

  // Validate coordinate ranges
  if (Number.isNaN(lat) || Number.isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return new Response(
      JSON.stringify({ error: 'Invalid coordinates. Latitude must be between -90 and 90, longitude between -180 and 180.' }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff'
        }
      }
    );
  }

  // Parse radius and limit with safe boundaries
  let radius = parseInt(searchParams.get('radius') || '40233', 10);
  if (Number.isNaN(radius) || radius <= 0 || radius > 200000) {
    radius = 40233; // ~25 miles
  }

  let limit = parseInt(searchParams.get('limit') || '10', 10);
  if (Number.isNaN(limit) || limit <= 0 || limit > 30) {
    limit = 10;
  }

  // Round to ~110m precision to improve upstream & edge cache efficiency
  const qLat = Math.round(lat * 1000) / 1000;
  const qLon = Math.round(lon * 1000) / 1000;
  const upstreamUrl = `${CULVERS_API_BASE}?lat=${qLat}&long=${qLon}&radius=${radius}&limit=${limit}`;

  try {
    const upstreamResponse = await fetch(upstreamUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'vfotd/2.1 (+https://github.com/chrispauly/vfotd)',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: AbortSignal.timeout(7500)
    });

    if (!upstreamResponse.ok) {
      return new Response(
        JSON.stringify({ error: `Upstream service returned status ${upstreamResponse.status}` }),
        {
          status: 502,
          headers: {
            'Content-Type': 'application/json',
            'X-Content-Type-Options': 'nosniff'
          }
        }
      );
    }

    const raw = await upstreamResponse.json();
    const rawGeofences = raw?.data?.geofences || [];
    const geofences = rawGeofences.map((loc) => slimGeofence(loc, lat, lon));

    // Only read/expose Vercel IP-geo city headers when actually falling back to IP-geo
    const decodedCity = usedEdgeGeo && city ? decodeURIComponent(city) : null;
    const decodedRegion = usedEdgeGeo && region ? decodeURIComponent(region) : null;

    // Only edge-cache explicit coordinate requests; vary IP-geo fallback responses by client
    const cacheHeader = usedEdgeGeo
      ? 'private, max-age=300'
      : 'public, max-age=300, s-maxage=1800, stale-while-revalidate=86400';

    const responseHeaders = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': cacheHeader,
      'X-Content-Type-Options': 'nosniff',
      'X-Edge-Cache': usedEdgeGeo ? 'PRIVATE-GEO' : 'HIT-ELIGIBLE'
    });

    if (decodedCity) responseHeaders.set('X-Edge-City', decodedCity);
    if (decodedRegion) responseHeaders.set('X-Edge-Region', decodedRegion);

    return new Response(
      JSON.stringify({
        data: { geofences },
        meta: {
          lat: qLat,
          lon: qLon,
          city: decodedCity,
          region: decodedRegion,
          source: usedEdgeGeo ? 'ip' : 'coords'
        }
      }),
      {
        status: 200,
        headers: responseHeaders
      }
    );
  } catch (error) {
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    return new Response(
      JSON.stringify({
        error: isTimeout ? 'Upstream request timed out' : "Failed to reach Culver's locator service"
      }),
      {
        status: isTimeout ? 504 : 502,
        headers: {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff'
        }
      }
    );
  }
}
