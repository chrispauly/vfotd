// Vercel Edge Function for reverse geocoding GPS coordinates and searching US cities/ZIP codes

export const config = {
  runtime: 'edge'
};

const CACHE_CONTROL_PUBLIC = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';

const US_STATES = {
  'Alabama': 'AL',
  'Alaska': 'AK',
  'Arizona': 'AZ',
  'Arkansas': 'AR',
  'California': 'CA',
  'Colorado': 'CO',
  'Connecticut': 'CT',
  'Delaware': 'DE',
  'District of Columbia': 'DC',
  'Florida': 'FL',
  'Georgia': 'GA',
  'Hawaii': 'HI',
  'Idaho': 'ID',
  'Illinois': 'IL',
  'Indiana': 'IN',
  'Iowa': 'IA',
  'Kansas': 'KS',
  'Kentucky': 'KY',
  'Louisiana': 'LA',
  'Maine': 'ME',
  'Maryland': 'MD',
  'Massachusetts': 'MA',
  'Michigan': 'MI',
  'Minnesota': 'MN',
  'Mississippi': 'MS',
  'Missouri': 'MO',
  'Montana': 'MT',
  'Nebraska': 'NE',
  'Nevada': 'NV',
  'New Hampshire': 'NH',
  'New Jersey': 'NJ',
  'New Mexico': 'NM',
  'New York': 'NY',
  'North Carolina': 'NC',
  'North Dakota': 'ND',
  'Ohio': 'OH',
  'Oklahoma': 'OK',
  'Oregon': 'OR',
  'Pennsylvania': 'PA',
  'Rhode Island': 'RI',
  'South Carolina': 'SC',
  'South Dakota': 'SD',
  'Tennessee': 'TN',
  'Texas': 'TX',
  'Utah': 'UT',
  'Vermont': 'VT',
  'Virginia': 'VA',
  'Washington': 'WA',
  'West Virginia': 'WV',
  'Wisconsin': 'WI',
  'Wyoming': 'WY'
};

const US_STATE_CODES = new Set(Object.values(US_STATES));

function jsonResponse(body, status = 200, cacheControl = null) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff'
  };
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  return new Response(JSON.stringify(body), { status, headers });
}

function cleanLocalityName(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/^(?:City|Town|Village|Borough)\s+of\s+/i, '').trim();
}

function normalizeQuery(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  if (collapsed.length < 2 || collapsed.length > 80) return null;

  // Rewrite "Madison WI" / "Green Bay WI" -> "Madison, WI" / "Green Bay, WI" for Open-Meteo
  if (!collapsed.includes(',')) {
    const match = /^(.+?)\s+([A-Za-z]{2})$/.exec(collapsed);
    if (match) {
      const code = match[2].toUpperCase();
      if (US_STATE_CODES.has(code)) {
        return `${match[1].trim()}, ${code}`;
      }
    }
  }

  return collapsed;
}

async function handleReverse(latStr, lonStr) {
  const lat = parseFloat(latStr);
  const lon = parseFloat(lonStr);

  if (
    Number.isNaN(lat) ||
    Number.isNaN(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return jsonResponse(
      { error: 'Invalid coordinates. Latitude must be between -90 and 90, longitude between -180 and 180.' },
      400
    );
  }

  const qLat = Math.round(lat * 1000) / 1000;
  const qLon = Math.round(lon * 1000) / 1000;
  const upstreamUrl = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${qLat}&longitude=${qLon}&localityLanguage=en`;

  try {
    const res = await fetch(upstreamUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'vfotd/2.2 (+https://fotd.chrispauly.com)',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(4500)
    });

    if (!res.ok) {
      return jsonResponse({ error: `Reverse geocoding failed with status ${res.status}` }, 502);
    }

    const data = await res.json();
    const rawCity = data?.city || data?.locality || '';
    const city = cleanLocalityName(rawCity) || null;

    let state = null;
    const subCode = data?.principalSubdivisionCode || '';
    if (subCode.startsWith('US-') && subCode.length === 5) {
      state = subCode.slice(3);
    } else if (data?.principalSubdivision) {
      state = US_STATES[data.principalSubdivision] || data.principalSubdivision;
    }

    const label = city && state ? `${city}, ${state}` : (city || state || null);

    return jsonResponse(
      {
        mode: 'reverse',
        city,
        state,
        label,
        lat: qLat,
        lon: qLon
      },
      200,
      CACHE_CONTROL_PUBLIC
    );
  } catch (error) {
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    return jsonResponse(
      { error: isTimeout ? 'Reverse geocoding timed out' : 'Failed to reach reverse geocoding service' },
      isTimeout ? 504 : 502
    );
  }
}

async function lookupZipCentroid(zip5) {
  try {
    const res = await fetch(`https://api.zippopotam.us/us/${encodeURIComponent(zip5)}`, {
      method: 'GET',
      headers: {
        'User-Agent': 'vfotd/2.2 (+https://fotd.chrispauly.com)',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const place = data?.places?.[0];
    if (!place) return null;

    const lat = parseFloat(place.latitude);
    const lon = parseFloat(place.longitude);
    if (Number.isNaN(lat) || Number.isNaN(lon)) return null;

    const name = place['place name'] || zip5;
    const state = place['state abbreviation'] || '';
    const label = state ? `${name}, ${state} ${zip5}` : `${name} ${zip5}`;

    return [
      {
        name,
        state,
        postalCode: zip5,
        label,
        lat,
        lon
      }
    ];
  } catch {
    return null;
  }
}

async function searchOpenMeteo(searchName) {
  const upstreamUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(searchName)}&count=10&language=en&format=json&countryCode=US`;
  const res = await fetch(upstreamUrl, {
    method: 'GET',
    headers: {
      'User-Agent': 'vfotd/2.2 (+https://fotd.chrispauly.com)',
      'Accept': 'application/json'
    },
    signal: AbortSignal.timeout(5000)
  });

  if (!res.ok) {
    throw new Error(`Geocoding service returned status ${res.status}`);
  }

  const data = await res.json();
  const rawResults = Array.isArray(data?.results) ? data.results : [];
  if (rawResults.length === 0) return [];

  const populated = rawResults.filter(
    (item) =>
      typeof item.feature_code === 'string' &&
      (item.feature_code.startsWith('PPL') || item.feature_code.startsWith('ADM'))
  );
  const candidates = populated.length > 0 ? populated : rawResults;

  // Deduplicate by lowercase city|state, keeping highest population
  const deduped = new Map();
  for (const item of candidates) {
    const name = (item.name || '').trim();
    if (!name || typeof item.latitude !== 'number' || typeof item.longitude !== 'number') continue;
    const state = US_STATES[item.admin1] || item.admin1 || '';
    const key = `${name.toLowerCase()}|${state.toLowerCase()}`;
    const population = typeof item.population === 'number' ? item.population : 0;

    const existing = deduped.get(key);
    if (!existing || population > existing.population) {
      deduped.set(key, {
        name,
        state,
        lat: item.latitude,
        lon: item.longitude,
        label: state ? `${name}, ${state}` : name,
        population
      });
    }
  }

  return Array.from(deduped.values())
    .sort((a, b) => b.population - a.population)
    .slice(0, 5)
    .map(({ population: _pop, ...rest }) => rest);
}

async function handleForward(rawQuery) {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) {
    return jsonResponse(
      { error: 'Please enter a valid US city name or 5-digit ZIP code (2-80 characters).' },
      400
    );
  }

  const isZip = /^\d{5}(?:-\d{4})?$/.test(normalized);
  const searchName = isZip ? normalized.slice(0, 5) : normalized;

  try {
    let results = null;
    if (isZip) {
      results = await lookupZipCentroid(searchName);
    }
    if (!results) {
      results = await searchOpenMeteo(searchName);
    }

    return jsonResponse(
      {
        mode: 'search',
        query: rawQuery.trim(),
        results
      },
      200,
      CACHE_CONTROL_PUBLIC
    );
  } catch (error) {
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    return jsonResponse(
      { error: isTimeout ? 'Location search timed out' : 'Failed to reach geocoding service' },
      isTimeout ? 504 : 502
    );
  }
}

export default async function handler(request) {
  const url = new URL(request.url);
  const q = url.searchParams.get('q');
  const latStr = url.searchParams.get('lat');
  const lonStr = url.searchParams.get('lon') || url.searchParams.get('long');

  if (q !== null) {
    return handleForward(q);
  }

  if (latStr !== null && lonStr !== null) {
    return handleReverse(latStr, lonStr);
  }

  return jsonResponse(
    { error: 'Provide either a q search query or both lat and lon parameters.' },
    400
  );
}
