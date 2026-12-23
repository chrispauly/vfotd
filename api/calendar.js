// Vercel Edge Function for retrieving upcoming 4-day flavor calendar for a Culver's location

export const config = {
  runtime: 'edge'
};

const CULVERS_RESTAURANT_BASE = 'https://www.culvers.com/restaurants/';

function cleanUpcomingFlavor(rawTitle, slug) {
  const cleaned = String(rawTitle || '')
    .replace(/^z\s*\*+\s*/i, '')
    .replace(/^\*+\s*/, '')
    .trim();
  const isClosed =
    /restaurant-closed|store-closed|closed-today/i.test(String(slug || '')) ||
    /rest(?:au|ua)rant\s+closed|closed\s+today|store\s+closed/i.test(cleaned);
  return {
    title: isClosed ? 'Restaurant Closed' : (cleaned || 'Flavor of the Day'),
    isClosed
  };
}

function sanitizeCulversImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  return trimmed.startsWith('https://cdn.culvers.com/') ? trimmed : null;
}

export function extractVerifiedCalendar(html, expectedSlug, todayStr) {
  const nextDataMatch = String(html || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!nextDataMatch) {
    return { matched: false, actualSlug: null, today: null, upcoming: [] };
  }

  let json;
  try {
    json = JSON.parse(nextDataMatch[1]);
  } catch (parseErr) {
    console.warn('Failed to parse __NEXT_DATA__ JSON:', parseErr);
    return { matched: false, actualSlug: null, today: null, upcoming: [] };
  }

  const customData = json?.props?.pageProps?.page?.customData;
  const calendarSlug = String(customData?.restaurantCalendar?.restaurant?.slug || '').trim().toLowerCase();
  const detailsSlug = String(customData?.restaurantDetails?.urlSlug || '').trim().toLowerCase();
  const expectedLower = String(expectedSlug || '').trim().toLowerCase();

  const presentSlugs = [calendarSlug, detailsSlug].filter(Boolean);
  const allMatch = presentSlugs.length > 0 && presentSlugs.every((s) => s === expectedLower);

  if (!allMatch) {
    return {
      matched: false,
      actualSlug: calendarSlug || detailsSlug || null,
      today: null,
      upcoming: []
    };
  }

  const allFlavors = customData?.restaurantCalendar?.flavors || [];
  const detailsFlavors = customData?.restaurantDetails?.flavors || [];
  const todayEntry =
    allFlavors.find((f) => f.onDate && f.onDate.split('T')[0] === todayStr) ||
    detailsFlavors.find((f) => f.calendarDate && f.calendarDate.split('T')[0] === todayStr) ||
    null;

  let today = null;
  if (todayEntry) {
    const cleanedToday = cleanUpcomingFlavor(todayEntry.title || todayEntry.name, todayEntry.urlSlug);
    today = {
      date: todayStr,
      title: cleanedToday.isClosed ? 'Restaurant Closed Today' : cleanedToday.title,
      isClosed: cleanedToday.isClosed,
      image: sanitizeCulversImageUrl(todayEntry.image?.src || todayEntry.image?.imagePath)
    };
  }

  const upcoming = allFlavors
    .filter((f) => f.onDate && f.onDate.split('T')[0] > todayStr)
    .sort((a, b) => a.onDate.localeCompare(b.onDate))
    .slice(0, 4)
    .map((f) => {
      const rawDate = f.onDate.split('T')[0];
      const [year, month, day] = rawDate.split('-').map(Number);
      // Instantiate at noon UTC so calendar day never shifts across timezones
      const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
      const cleaned = cleanUpcomingFlavor(f.title || f.name, f.urlSlug);
      return {
        date: rawDate,
        dayName: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
        dateFormatted: d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', timeZone: 'UTC' }),
        title: cleaned.title,
        isClosed: cleaned.isClosed,
        slug: f.urlSlug || '',
        image: f.image?.src || f.image?.imagePath || null
      };
    });

  return { matched: true, actualSlug: expectedSlug, today, upcoming };
}

export default async function handler(request) {
  const url = new URL(request.url);
  const slug = (url.searchParams.get('slug') || '').trim();

  // Validate slug to prevent SSRF and injection
  if (!slug || !/^[a-z0-9-]+$/i.test(slug) || slug.length > 80) {
    return new Response(
      JSON.stringify({ error: 'Invalid or missing restaurant slug parameter' }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }
      }
    );
  }

  // Support client's local date param if provided, otherwise compute in Central Time
  const dateParam = (url.searchParams.get('date') || '').trim();
  const isValidDateParam = /^\d{4}-\d{2}-\d{2}$/.test(dateParam);
  const todayStr = isValidDateParam
    ? dateParam
    : new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date());

  const targetUrl = `${CULVERS_RESTAURANT_BASE}${encodeURIComponent(slug)}`;
  const MAX_ATTEMPTS = 3;

  try {
    let lastActualSlug = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const upstreamResponse = await fetch(targetUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'User-Agent': 'vfotd/2.1 (+https://github.com/chrispauly/vfotd)',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(7500)
      });

      if (!upstreamResponse.ok) {
        return new Response(
          JSON.stringify({ error: `Restaurant page returned status ${upstreamResponse.status}`, upcoming: [] }),
          {
            status: upstreamResponse.status === 404 ? 404 : 502,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff'
            }
          }
        );
      }

      const html = await upstreamResponse.text();
      const result = extractVerifiedCalendar(html, slug, todayStr);

      if (result.matched) {
        return new Response(
          JSON.stringify({ slug, today: result.today, upcoming: result.upcoming }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400',
              'X-Content-Type-Options': 'nosniff'
            }
          }
        );
      }

      lastActualSlug = result.actualSlug;
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 180));
      }
    }

    return new Response(
      JSON.stringify({
        error: `Upstream returned mismatched restaurant (${lastActualSlug || 'unknown'})`,
        upcoming: []
      }),
      {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      }
    );
  } catch (error) {
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    return new Response(
      JSON.stringify({
        error: isTimeout ? 'Request timed out' : 'Failed to fetch calendar',
        upcoming: []
      }),
      {
        status: isTimeout ? 504 : 502,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      }
    );
  }
}
