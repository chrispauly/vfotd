import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import middleware from '../middleware.js';
import fotdHandler from '../api/fotd.js';
import geoHandler from '../api/geo.js';
import geocodeHandler from '../api/geocode.js';
import proxyHandler from '../api/proxy.js';
import calendarHandler, { extractVerifiedCalendar } from '../api/calendar.js';

const clientScript = fs.readFileSync(new URL('../public/assets/fotd.js', import.meta.url), 'utf8');
const sandbox = { globalThis: {} };
vm.runInNewContext(clientScript, sandbox);
const { calculateClosingStatus, normalizeFlavorDisplay, computeMiniMapTiles } = sandbox.globalThis.__vfotdHelpers;

console.log('🧪 Starting vfotd Edge Security & API Tests...\n');

async function runTests() {
  let passed = 0;
  let total = 0;

  function test(name, fn) {
    total++;
    try {
      fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`, err);
    }
  }

  async function testAsync(name, fn) {
    total++;
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`, err);
    }
  }

  // --- 1. Middleware Security Tests ---
  console.log('--- 1. Middleware Origin & Method Security ---');

  test('Blocks cross-site fetch requests', () => {
    const req = new Request('http://localhost:3000/api/fotd', {
      headers: {
        'host': 'localhost:3000',
        'sec-fetch-site': 'cross-site'
      }
    });
    const res = middleware(req);
    assert.strictEqual(res.status, 403, 'Should return 403 for cross-site requests');
  });

  test('Blocks mismatching origin header (CORS attack prevention)', () => {
    const req = new Request('http://localhost:3000/api/fotd', {
      headers: {
        'host': 'localhost:3000',
        'origin': 'https://evil-attacker-site.com'
      }
    });
    const res = middleware(req);
    assert.strictEqual(res.status, 403, 'Should return 403 for mismatched origin');
  });

  test('Allows same-origin requests', () => {
    const req = new Request('http://localhost:3000/api/fotd', {
      headers: {
        'host': 'localhost:3000',
        'origin': 'http://localhost:3000',
        'sec-fetch-site': 'same-origin'
      }
    });
    const res = middleware(req);
    assert.strictEqual(res, undefined, 'Should pass through middleware (undefined)');
  });

  test('Rejects unsupported HTTP methods (e.g. POST, DELETE)', () => {
    const req = new Request('http://localhost:3000/api/fotd', {
      method: 'POST',
      headers: { 'host': 'localhost:3000' }
    });
    const res = middleware(req);
    assert.strictEqual(res.status, 405, 'Should return 405 Method Not Allowed');
  });

  // --- 2. Input Validation Tests ---
  console.log('\n--- 2. Input Validation & Coordinate Sanitization ---');

  await testAsync('Rejects out-of-bounds coordinates (latitude > 90)', async () => {
    const req = new Request('http://localhost:3000/api/fotd?lat=999.0&lon=-89.4');
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 400, 'Should reject lat > 90 with 400');
  });

  await testAsync('Rejects invalid coordinate strings (non-numeric)', async () => {
    const req = new Request('http://localhost:3000/api/fotd?lat=DROP_TABLE&lon=abc');
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 400, 'Should reject invalid coordinates with 400');
  });

  await testAsync('Rejects missing coordinates when headers are absent', async () => {
    const req = new Request('http://localhost:3000/api/fotd');
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 400, 'Should return 400 when no coordinates are supplied');
  });

  // --- 3. SSRF Prevention Tests ---
  console.log('\n--- 3. SSRF & Open Proxy Prevention ---');

  await testAsync('Blocks proxying to unauthorized external domains', async () => {
    const req = new Request('http://localhost:3000/api/proxy?url=https://internal-metadata-service.local/secret');
    const res = await proxyHandler(req);
    assert.strictEqual(res.status, 403, 'Should block non-Culver targets with 403');
  });

  await testAsync('Blocks proxying to unauthorized paths on Culver domain', async () => {
    const req = new Request('http://localhost:3000/api/proxy?url=https://www.culvers.com/admin/login');
    const res = await proxyHandler(req);
    assert.strictEqual(res.status, 403, 'Should block non-locator paths with 403');
  });

  // --- 4. Live API & Edge Caching Tests ---
  console.log('\n--- 4. Live Culver Locator Query & Edge Caching ---');

  await testAsync('Fetches slim live Flavor of the Day data for valid coordinates (Madison, WI)', async () => {
    const req = new Request('http://localhost:3000/api/fotd?lat=43.0731&lon=-89.4012&limit=5');
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 200, 'Should return status 200');

    const cacheControl = res.headers.get('cache-control');
    assert.ok(cacheControl && cacheControl.includes('s-maxage=1800'), 'Should contain Edge Cache-Control headers');

    const data = await res.json();
    assert.ok(data?.data?.geofences?.length > 0, 'Should return geofences list');

    const firstLoc = data.data.geofences[0];
    console.log(`      Sample location found: ${firstLoc.description} (${firstLoc.distanceMiles} mi) -> Flavor: ${firstLoc.metadata.flavorOfDayName}`);
    assert.ok(firstLoc.metadata.flavorOfDayName, 'Should have flavor of the day name');
    assert.strictEqual(firstLoc.geometry, undefined, 'Should strip bloated polygon geometry');
    assert.strictEqual(typeof firstLoc.distanceMiles, 'number', 'Should compute distance in miles');
    assert.strictEqual(typeof firstLoc.lat, 'number', 'Should expose numeric store latitude');
    assert.strictEqual(typeof firstLoc.lon, 'number', 'Should expose numeric store longitude');
  });

  await testAsync('Returns edge geo fallback correctly', async () => {
    const req = new Request('http://localhost:3000/api/geo', {
      headers: {
        'x-vercel-ip-city': 'Madison',
        'x-vercel-ip-country-region': 'WI',
        'x-vercel-ip-country': 'US',
        'x-vercel-ip-latitude': '43.0731',
        'x-vercel-ip-longitude': '-89.4012'
      }
    });
    const res = await geoHandler(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.city, 'Madison');
    assert.strictEqual(data.latitude, 43.0731);
    assert.strictEqual(data.hasGeo, true);
  });

  await testAsync('Omits IP-geo city headers when explicit lat/lon are supplied', async () => {
    const req = new Request('http://localhost:3000/api/fotd?lat=43.0731&lon=-89.4012&limit=2', {
      headers: {
        'x-vercel-ip-city': 'Chicago',
        'x-vercel-ip-country-region': 'IL'
      }
    });
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('x-edge-city'), null, 'Should not emit X-Edge-City on explicit coords');
    assert.strictEqual(res.headers.get('x-edge-region'), null, 'Should not emit X-Edge-Region on explicit coords');
    const data = await res.json();
    assert.strictEqual(data.meta.city, null);
    assert.strictEqual(data.meta.region, null);
    assert.strictEqual(data.meta.source, 'coords');
  });

  await testAsync('Returns IP-geo city and source="ip" when falling back to edge headers', async () => {
    const req = new Request('http://localhost:3000/api/fotd?limit=2', {
      headers: {
        'x-vercel-ip-city': 'Madison',
        'x-vercel-ip-country-region': 'WI',
        'x-vercel-ip-latitude': '43.0731',
        'x-vercel-ip-longitude': '-89.4012'
      }
    });
    const res = await fotdHandler(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.meta.city, 'Madison');
    assert.strictEqual(data.meta.region, 'WI');
    assert.strictEqual(data.meta.source, 'ip');
  });

  // --- 4b. Geocoding & Reverse Geocoding Endpoint Tests ---
  console.log('\n--- 4b. Geocoding & Reverse Geocoding Endpoint ---');

  await testAsync('Rejects missing parameters on /api/geocode', async () => {
    const req = new Request('http://localhost:3000/api/geocode');
    const res = await geocodeHandler(req);
    assert.strictEqual(res.status, 400);
  });

  await testAsync('Rejects invalid coordinates on /api/geocode', async () => {
    const req = new Request('http://localhost:3000/api/geocode?lat=120&lon=-89.4');
    const res = await geocodeHandler(req);
    assert.strictEqual(res.status, 400);
  });

  await testAsync('Rejects 1-character and control-character queries on /api/geocode', async () => {
    const resShort = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=a'));
    assert.strictEqual(resShort.status, 400);
    const resCtrl = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=Madison%00WI'));
    assert.strictEqual(resCtrl.status, 400);
  });

  await testAsync('Reverse geocodes Verona, WI and cleans "City of Fitchburg"', async () => {
    const veronaRes = await geocodeHandler(new Request('http://localhost:3000/api/geocode?lat=42.9908&lon=-89.5332'));
    assert.strictEqual(veronaRes.status, 200);
    const verona = await veronaRes.json();
    assert.strictEqual(verona.label, 'Verona, WI');

    const fitchburgRes = await geocodeHandler(new Request('http://localhost:3000/api/geocode?lat=43.0056&lon=-89.4237'));
    assert.strictEqual(fitchburgRes.status, 200);
    const fitchburg = await fitchburgRes.json();
    assert.strictEqual(fitchburg.label, 'Fitchburg, WI');
  });

  await testAsync('Forward geocodes ZIP codes (53717, 02116)', async () => {
    const res53717 = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=53717'));
    assert.strictEqual(res53717.status, 200);
    const d53717 = await res53717.json();
    assert.strictEqual(d53717.results.length, 1);
    assert.strictEqual(d53717.results[0].name, 'Madison');
    assert.strictEqual(d53717.results[0].state, 'WI');
    assert.ok(Math.abs(d53717.results[0].lon - (-89.508)) < 0.05, `Expected 53717 centroid near -89.508, got ${d53717.results[0].lon}`);

    const res02116 = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=02116'));
    assert.strictEqual(res02116.status, 200);
    const d02116 = await res02116.json();
    assert.strictEqual(d02116.results.length, 1);
    assert.strictEqual(d02116.results[0].name, 'Boston');
    assert.strictEqual(d02116.results[0].state, 'MA');
  });

  await testAsync('Forward geocodes "Green Bay WI" and ambiguous "Verona"', async () => {
    const gbRes = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=Green%20Bay%20WI'));
    assert.strictEqual(gbRes.status, 200);
    const gb = await gbRes.json();
    assert.ok(gb.results.length > 0, 'Expected results for Green Bay WI');
    assert.strictEqual(gb.results[0].label, 'Green Bay, WI');

    const vRes = await geocodeHandler(new Request('http://localhost:3000/api/geocode?q=Verona'));
    assert.strictEqual(vRes.status, 200);
    const v = await vRes.json();
    assert.ok(v.results.length >= 2, 'Expected multiple US matches for Verona');
    assert.ok(v.results.some((r) => r.label === 'Verona, WI'), 'Expected Verona, WI among results');
  });

  // --- 5. Hours & Midnight Status Tests (testing real frontend export) ---
  console.log('\n--- 5. Closing Hours & Midnight Calculation ---');

  test('Correctly shows Open at 4:15 PM when closing time is 12:00 AM midnight', () => {
    const midnightHours = JSON.stringify({
      SaO: '10:00 AM', SaC: '12:00 AM',
      SuO: '10:00 AM', SuC: '12:00 AM'
    });
    const status = calculateClosingStatus(midnightHours, new Date(2026, 7, 15, 16, 15));
    assert.strictEqual(status.isOpen, true);
    assert.strictEqual(status.text, 'Open · Closes at midnight');
  });

  // --- 5b. Closed Flavor & Sort Prefix Normalization ---
  console.log('\n--- 5b. Flavor Display Normalization ---');

  test('Cleans "z *Restaurant Closed Today" and "z *Restuarant Closed Today" for Today and Upcoming', () => {
    const todayClosed = normalizeFlavorDisplay({
      name: 'z *Restaurant Closed Today',
      description: '',
      slug: 'restaurant-closed',
      isToday: true
    });
    assert.strictEqual(todayClosed.isClosed, true);
    assert.strictEqual(todayClosed.title, 'Restaurant Closed Today');
    assert.strictEqual(todayClosed.badge, 'Closed');
    assert.ok(todayClosed.description.includes('closed today'), 'Should supply friendly closed description');

    const typoClosed = normalizeFlavorDisplay({
      name: 'z *Restuarant Closed Today',
      slug: '',
      isToday: false
    });
    assert.strictEqual(typoClosed.isClosed, true);
    assert.strictEqual(typoClosed.title, 'Restaurant Closed');
  });

  test('Detects closed flavor from slug and preserves normal flavors starting with Z', () => {
    const bySlug = normalizeFlavorDisplay({
      name: 'Closed',
      slug: 'restaurant-closed',
      isToday: false
    });
    assert.strictEqual(bySlug.isClosed, true);
    assert.strictEqual(bySlug.title, 'Restaurant Closed');

    const zesty = normalizeFlavorDisplay({
      name: 'Zesty Lemon Swirl',
      description: 'Bright lemon custard',
      slug: 'zesty-lemon-swirl',
      isToday: true
    });
    assert.strictEqual(zesty.isClosed, false);
    assert.strictEqual(zesty.title, 'Zesty Lemon Swirl');
    assert.strictEqual(zesty.badge, 'Today');
  });

  // --- 5c. Desktop Mini Map Tile Math ---
  console.log('\n--- 5c. Desktop Mini Map Tile Math ---');

  test('computeMiniMapTiles returns 4 centered tiles with pin inside [128, 384)', () => {
    const res = computeMiniMapTiles(43.03608, -89.41502, 15);
    assert.ok(res, 'Expected tile calculation result');
    assert.strictEqual(res.zoom, 15);
    assert.strictEqual(res.tiles.length, 4);
    assert.ok(res.pinX >= 128 && res.pinX < 384, `Expected pinX in [128, 384), got ${res.pinX}`);
    assert.ok(res.pinY >= 128 && res.pinY < 384, `Expected pinY in [128, 384), got ${res.pinY}`);
  });

  test('computeMiniMapTiles returns null for invalid or out-of-range coordinates', () => {
    assert.strictEqual(computeMiniMapTiles(null, -89.4), null);
    assert.strictEqual(computeMiniMapTiles(90, -89.4), null);
    assert.strictEqual(computeMiniMapTiles(43.0, 200), null);
    assert.strictEqual(computeMiniMapTiles(NaN, -89.4), null);
  });

  // --- 6. Calendar Endpoint Tests ---
  console.log('\n--- 6. Upcoming 4-Day Calendar Endpoint ---');

  await testAsync('Rejects invalid slug characters', async () => {
    const req = new Request('http://localhost:3000/api/calendar?slug=bad/slug$injection');
    const res = await calendarHandler(req);
    assert.strictEqual(res.status, 400);
  });

  await testAsync('Fetches upcoming 4-day calendar for valid restaurant slug', async () => {
    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());

    const req = new Request(`http://localhost:3000/api/calendar?slug=madison-todd-drive&date=${todayStr}`);
    const res = await calendarHandler(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.slug, 'madison-todd-drive');
    assert.ok(data.today === null || typeof data.today.title === 'string', 'today should be null or have string title');
    assert.ok(Array.isArray(data.upcoming), 'Should return upcoming array');
    assert.strictEqual(data.upcoming.length, 4);
    assert.ok(data.upcoming[0].date > todayStr, 'First upcoming date should be after today');
    for (const day of data.upcoming) {
      assert.ok(!/^z\s*\*/i.test(day.title), `Upcoming title should not start with CMS sort prefix: ${day.title}`);
      if (day.isClosed) {
        assert.strictEqual(day.title, 'Restaurant Closed');
      }
    }
    if (data.today?.image) {
      console.log(`      Today image verified: ${data.today.image}`);
    }
    console.log(`      Upcoming days retrieved: ${data.upcoming.length}`);
    console.log(`      First upcoming day: ${data.upcoming[0].dayName} (${data.upcoming[0].dateFormatted}) -> ${data.upcoming[0].title}`);
  });

  test('extractVerifiedCalendar accepts matching slug and rejects mismatched upstream payloads', () => {
    const makeHtml = (calSlug, detailsSlug, todayImg = 'https://cdn.culvers.com/menu-item-detail/oreo-reeses-cheesecake.png') =>
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            page: {
              customData: {
                restaurantDetails: { urlSlug: detailsSlug },
                restaurantCalendar: {
                  restaurant: { slug: calSlug },
                  flavors: [
                    {
                      onDate: '2026-12-22T00:00:00',
                      title: "OREO® REESE'S Cheesecake",
                      urlSlug: 'oreo-reeses-cheesecake',
                      image: { src: todayImg }
                    },
                    { onDate: '2026-12-23T00:00:00', title: 'z *Restaurant Closed Today', urlSlug: 'restaurant-closed' },
                    { onDate: '2026-12-24T00:00:00', title: 'Caramel Pecan', urlSlug: 'caramel-pecan' }
                  ]
                }
              }
            }
          }
        }
      })}</script>`;

    const ok = extractVerifiedCalendar(makeHtml('verona', 'verona'), 'verona', '2026-12-22');
    assert.strictEqual(ok.matched, true);
    assert.strictEqual(ok.today?.title, "OREO® REESE'S Cheesecake");
    assert.strictEqual(ok.today?.image, 'https://cdn.culvers.com/menu-item-detail/oreo-reeses-cheesecake.png');
    assert.strictEqual(ok.upcoming.length, 2);
    assert.strictEqual(ok.upcoming[0].title, 'Restaurant Closed');
    assert.strictEqual(ok.upcoming[0].isClosed, true);
    assert.strictEqual(ok.upcoming[1].title, 'Caramel Pecan');

    const badImg = extractVerifiedCalendar(
      makeHtml('verona', 'verona', 'https://evil.example.com/fake.png'),
      'verona',
      '2026-12-22'
    );
    assert.strictEqual(badImg.matched, true);
    assert.strictEqual(badImg.today?.image, null, 'Should strip non-Culver CDN image URLs');

    const wrongStore = extractVerifiedCalendar(
      makeHtml('madison-wi-mineral-point-rd', 'madison-wi-mineral-point-rd'),
      'verona',
      '2026-12-22'
    );
    assert.strictEqual(wrongStore.matched, false);
    assert.strictEqual(wrongStore.actualSlug, 'madison-wi-mineral-point-rd');
    assert.strictEqual(wrongStore.today, null);
    assert.strictEqual(wrongStore.upcoming.length, 0);

    const splitMismatch = extractVerifiedCalendar(
      makeHtml('madison-wi-mineral-point-rd', 'verona'),
      'verona',
      '2026-12-22'
    );
    assert.strictEqual(splitMismatch.matched, false);
    assert.strictEqual(splitMismatch.today, null);
    assert.strictEqual(splitMismatch.upcoming.length, 0);
  });

  console.log(`\n========================================`);
  console.log(`Tests finished: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
