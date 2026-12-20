// Culver's Flavor of the Day — Slim Client Script
(function () {
  'use strict';

  const CACHE_KEY = 'vfotd_last_location';
  const MANUAL_SESSION_KEY = 'vfotd_manual_location';
  const CACHE_SCHEMA_VERSION = 2;
  const CACHE_TTL_MS = 30 * 60 * 1000;
  const MOVE_THRESHOLD_DEG = 0.003; // ~300m
  const NEAREST_CITY_FALLBACK_MILES = 15;

  function parseTimeToMinutes(timeStr) {
    if (!timeStr) return null;
    const match = /^(?<hr>\d{1,2}):(?<min>\d{1,2})\s*(?<ampm>AM|PM)$/i.exec(timeStr.trim());
    if (!match) return null;
    let hr = parseInt(match.groups.hr, 10);
    const min = parseInt(match.groups.min, 10);
    const isPM = match.groups.ampm.toUpperCase() === 'PM';
    if (isPM && hr !== 12) hr += 12;
    if (!isPM && hr === 12) hr = 0;
    return hr * 60 + min;
  }

  function calculateClosingStatus(hoursString, now = new Date()) {
    if (!hoursString) return { text: '', isOpen: false };

    let hoursObj;
    try {
      hoursObj = typeof hoursString === 'string' ? JSON.parse(hoursString) : hoursString;
    } catch {
      return { text: '', isOpen: false };
    }

    const dayPrefixes = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
    const todayIdx = now.getDay();
    const yestIdx = (todayIdx + 6) % 7;

    const todayKey = dayPrefixes[todayIdx];
    const yestKey = dayPrefixes[yestIdx];

    const todayOpenRaw = hoursObj[`${todayKey}O`] || '10:00 AM';
    const todayCloseRaw = hoursObj[`${todayKey}C`];
    const yestOpenRaw = hoursObj[`${yestKey}O`] || '10:00 AM';
    const yestCloseRaw = hoursObj[`${yestKey}C`];

    if (!todayCloseRaw) return { text: '', isOpen: false };

    const todayOpenMins = parseTimeToMinutes(todayOpenRaw) ?? 600;
    const todayCloseMins = parseTimeToMinutes(todayCloseRaw) ?? 1320;
    const yestOpenMins = parseTimeToMinutes(yestOpenRaw) ?? 600;
    const yestCloseMins = parseTimeToMinutes(yestCloseRaw) ?? 1320;
    const nowMins = now.getHours() * 60 + now.getMinutes();

    const fmt = (raw) => (raw === '12:00 AM' ? 'midnight' : raw);

    if (yestCloseMins <= yestOpenMins && nowMins < yestCloseMins) {
      return { text: `Open · Closes at ${fmt(yestCloseRaw)}`, isOpen: true };
    }

    if (nowMins < todayOpenMins) {
      return { text: `Closed · Opens at ${todayOpenRaw}`, isOpen: false };
    }

    const effectiveCloseMins = todayCloseMins <= todayOpenMins ? todayCloseMins + 1440 : todayCloseMins;
    if (nowMins < effectiveCloseMins) {
      return { text: `Open · Closes at ${fmt(todayCloseRaw)}`, isOpen: true };
    }

    return { text: `Closed today at ${fmt(todayCloseRaw)}`, isOpen: false };
  }

  // Expose pure helpers for Node test runner without ESM exports
  if (typeof globalThis !== 'undefined') {
    globalThis.__vfotdHelpers = { parseTimeToMinutes, calculateClosingStatus };
  }

  if (typeof document === 'undefined') return;

  // Initialize Vercel Web Analytics queue (no inline script required)
  window.va = window.va || function (...args) {
    (window.vaq = window.vaq || []).push(args);
  };

  const container = document.getElementById('cards-container');
  const locationBtn = document.getElementById('location-btn');
  const locationPopover = document.getElementById('location-popover');
  const locationBadge = document.getElementById('heading-location');
  const locationSearchForm = document.getElementById('location-search-form');
  const locationInput = document.getElementById('location-input');
  const locationSubmitBtn = document.getElementById('location-submit-btn');
  const locationErrorEl = document.getElementById('location-error');
  const locationResultsEl = document.getElementById('location-results');
  const useGpsBtn = document.getElementById('use-gps-btn');
  const locationSourceNote = document.getElementById('location-source-note');
  const fetchTimeEl = document.getElementById('fetch-time');
  const refreshBtn = document.getElementById('refresh-btn');
  const announcer = document.getElementById('status-announcer');

  const calendarCache = new Map();
  const supportsNativePopover = Object.hasOwn(HTMLElement.prototype, 'popover');
  let calendarObserver = null;
  let activeFetchId = 0;
  let lastGpsTimestamp = 0;
  let currentLocation = null; // { lat, lon, cityName, source: 'gps' | 'ip' | 'manual' }
  let isResolvingLocation = false;

  function el(tag, className, textContent) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (textContent) node.textContent = textContent;
    return node;
  }

  function svgEl(viewBox, paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const [shape, attrs] of paths) {
      const child = document.createElementNS('http://www.w3.org/2000/svg', shape);
      for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
      svg.appendChild(child);
    }
    return svg;
  }

  function isGenericCity(name) {
    return !name || ['Current Location', 'Your Location', 'Your Area'].includes(name);
  }

  function extractCityFromLocations(locations, maxDistanceMiles = Infinity) {
    const first = locations?.[0];
    if (
      Number.isFinite(maxDistanceMiles) &&
      typeof first?.distanceMiles === 'number' &&
      first.distanceMiles > maxDistanceMiles
    ) {
      return null;
    }
    const firstMeta = first?.metadata;
    if (firstMeta?.city && firstMeta?.state) return `${firstMeta.city}, ${firstMeta.state}`;
    return firstMeta?.city || null;
  }

  function updateSourceNote(source) {
    if (!locationSourceNote) return;
    if (source === 'gps') {
      locationSourceNote.textContent = 'Using device GPS';
    } else if (source === 'ip') {
      locationSourceNote.textContent = 'Approximate location (network IP)';
    } else if (source === 'manual') {
      locationSourceNote.textContent = 'Custom search location';
    } else {
      locationSourceNote.textContent = '';
    }
  }

  function readManualLocation() {
    try {
      const raw = sessionStorage.getItem(MANUAL_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        typeof parsed?.lat === 'number' &&
        typeof parsed?.lon === 'number' &&
        typeof parsed?.cityName === 'string' &&
        parsed.cityName.trim()
      ) {
        return {
          lat: parsed.lat,
          lon: parsed.lon,
          cityName: parsed.cityName,
          source: 'manual'
        };
      }
    } catch {
      // Storage unavailable
    }
    return null;
  }

  function writeManualLocation(place) {
    try {
      sessionStorage.setItem(
        MANUAL_SESSION_KEY,
        JSON.stringify({
          lat: place.lat,
          lon: place.lon,
          cityName: place.label,
          source: 'manual',
          timestamp: Date.now()
        })
      );
    } catch {
      // Storage unavailable
    }
  }

  function clearManualLocation() {
    try {
      sessionStorage.removeItem(MANUAL_SESSION_KEY);
    } catch {
      // Storage unavailable
    }
  }

  function showLocationError(msg) {
    if (!locationErrorEl || !locationInput) return;
    locationErrorEl.textContent = msg;
    locationErrorEl.hidden = false;
    locationInput.setAttribute('aria-invalid', 'true');
  }

  function clearLocationError() {
    if (!locationErrorEl || !locationInput) return;
    locationErrorEl.textContent = '';
    locationErrorEl.hidden = true;
    locationInput.removeAttribute('aria-invalid');
  }

  function clearLocationResults() {
    if (!locationResultsEl) return;
    locationResultsEl.replaceChildren();
    locationResultsEl.hidden = true;
  }

  function isLocationPopoverOpen() {
    if (!locationPopover) return false;
    return supportsNativePopover
      ? locationPopover.matches(':popover-open')
      : locationPopover.classList.contains(':popover-open');
  }

  function openLocationPopover() {
    if (!locationPopover) return;
    clearLocationError();
    if (supportsNativePopover) {
      if (!isLocationPopoverOpen()) locationPopover.showPopover();
    } else {
      locationPopover.classList.add(':popover-open');
      locationBtn?.setAttribute('aria-expanded', 'true');
      locationInput?.focus();
      locationInput?.select();
    }
  }

  function closeLocationPopover(returnFocus = false) {
    if (!locationPopover) return;
    if (supportsNativePopover) {
      if (isLocationPopoverOpen()) locationPopover.hidePopover();
    } else {
      locationPopover.classList.remove(':popover-open');
      locationBtn?.setAttribute('aria-expanded', 'false');
    }
    if (returnFocus) locationBtn?.focus();
  }

  function getLocalTodayStr() {
    return new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  }

  function buildStateCard({ title, message, buttonText, href, iconPaths, onClick, secondaryButtonText, onSecondaryClick }) {
    const box = el('div', 'empty-state');
    const iconImg = document.createElement('img');
    iconImg.className = 'empty-state-icon';
    iconImg.src = '/ice-cream.svg';
    iconImg.alt = '';
    iconImg.width = 48;
    iconImg.height = 48;
    box.appendChild(iconImg);

    box.appendChild(el('h2', '', title));
    box.appendChild(el('p', '', message));

    if (buttonText || secondaryButtonText) {
      const actions = el('div', 'empty-state-actions');
      if (buttonText) {
        const cta = el(href ? 'a' : 'button', 'empty-cta-btn');
        if (href) {
          cta.href = href;
          cta.target = '_blank';
          cta.rel = 'noopener noreferrer';
        } else {
          cta.type = 'button';
          cta.addEventListener('click', onClick);
        }
        if (iconPaths) cta.appendChild(svgEl('0 0 24 24', iconPaths));
        cta.appendChild(el('span', '', buttonText));
        actions.appendChild(cta);
      }
      if (secondaryButtonText) {
        const sec = el('button', 'empty-cta-btn secondary', secondaryButtonText);
        sec.type = 'button';
        sec.addEventListener('click', onSecondaryClick);
        actions.appendChild(sec);
      }
      box.appendChild(actions);
    }
    return box;
  }

  function renderUpcomingFlavors(upcomingList, containerEl, slug, storeName) {
    if (!upcomingList || upcomingList.length === 0) {
      containerEl.hidden = true;
      return;
    }

    const headerRow = el('div', 'calendar-header');
    headerRow.appendChild(el('span', 'calendar-title', 'Next 4 Days'));

    const moreLink = el('a', 'calendar-link-more');
    moreLink.href = `https://www.culvers.com/restaurants/${encodeURIComponent(slug)}#view-calendar`;
    moreLink.target = '_blank';
    moreLink.rel = 'noopener noreferrer';
    moreLink.append('Full Month →');
    moreLink.appendChild(el('span', 'visually-hidden', ` for ${storeName}`));
    headerRow.appendChild(moreLink);

    const grid = el('div', 'upcoming-grid');
    for (const item of upcomingList) {
      const dayCard = el('div', 'upcoming-day-card');
      dayCard.appendChild(el('span', 'upcoming-date-pill', `${item.dayName} ${item.dateFormatted}`));

      const img = document.createElement('img');
      img.className = 'upcoming-img';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.width = 40;
      img.height = 40;
      img.src = item.image || '/ice-cream.svg';
      img.addEventListener('error', () => {
        if (!img.src.endsWith('/ice-cream.svg')) img.src = '/ice-cream.svg';
      }, { once: true });
      dayCard.appendChild(img);

      dayCard.appendChild(el('span', 'upcoming-flavor-name', item.title));
      grid.appendChild(dayCard);
    }

    containerEl.replaceChildren(headerRow, grid);
  }

  async function loadUpcomingCalendar(slug, containerEl, storeName) {
    if (!slug || !containerEl) return;

    const localToday = getLocalTodayStr();
    const cacheKey = `${slug}_${localToday}`;
    if (calendarCache.has(cacheKey)) {
      renderUpcomingFlavors(calendarCache.get(cacheKey), containerEl, slug, storeName);
      return;
    }

    try {
      const res = await fetch(`/api/calendar?slug=${encodeURIComponent(slug)}&date=${localToday}`, {
        priority: 'low'
      });
      if (!res.ok) throw new Error('Calendar fetch failed');
      const data = await res.json();
      const upcoming = data.upcoming || [];
      calendarCache.set(cacheKey, upcoming);
      renderUpcomingFlavors(upcoming, containerEl, slug, storeName);
    } catch {
      containerEl.hidden = true;
    }
  }

  function resetCalendarObserver() {
    if (calendarObserver) calendarObserver.disconnect();
    if (!('IntersectionObserver' in window)) {
      calendarObserver = null;
      return;
    }
    calendarObserver = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target;
          obs.unobserve(target);
          loadUpcomingCalendar(target.dataset.slug, target, target.dataset.storeName);
        }
      },
      { rootMargin: '250px 0px' }
    );
  }

  function renderLocations(locations, cityName) {
    if (cityName) locationBadge.textContent = cityName;
    resetCalendarObserver();

    const validLocations = (locations || []).filter((loc) => loc?.metadata?.flavorOfDayName);

    if (validLocations.length === 0) {
      const areaLabel = isGenericCity(cityName) ? 'near me' : `in ${cityName}`;
      const msgText = isGenericCity(cityName)
        ? "No Culver's locations with active daily flavors were found in your current area."
        : `No Culver's locations with active daily flavors were found near ${cityName}.`;
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(`best custard or ice cream shops ${areaLabel}`)}`;

      container.replaceChildren(
        buildStateCard({
          title: "No Culver's Locations Found Nearby",
          message: msgText,
          buttonText: 'Find Custard & Ice Cream on Google',
          href: searchUrl,
          iconPaths: [
            ['circle', { cx: '11', cy: '11', r: '8' }],
            ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }]
          ],
          secondaryButtonText: 'Search Another City or ZIP',
          onSecondaryClick: () => openLocationPopover()
        })
      );
      announcer.textContent = msgText;
      return;
    }

    const fragment = document.createDocumentFragment();

    validLocations.forEach((loc, index) => {
      const meta = loc.metadata || {};
      const storeName = loc.description || meta.name || "Culver's";
      const card = el('article', index === 0 ? 'card is-nearest' : 'card');

      // 1. Compact Store Header
      const storeHeader = el('header', 'card-store');
      const topRow = el('div', 'store-top');
      const headingGroup = el('div', 'store-heading-group');

      headingGroup.appendChild(el('h2', 'card-title', storeName));

      if (typeof loc.distanceMiles === 'number') {
        const distLabel = index === 0 ? `Nearest · ${loc.distanceMiles} mi` : `${loc.distanceMiles} mi`;
        headingGroup.appendChild(el('span', 'distance-pill', distLabel));
      } else if (index === 0) {
        headingGroup.appendChild(el('span', 'distance-pill', 'Nearest'));
      }

      topRow.appendChild(headingGroup);

      const addressParts = [meta.street, meta.city, meta.state, meta.postalCode].filter(Boolean);
      const fullAddress = addressParts.join(', ');

      const directionsLink = el('a', 'action-link');
      directionsLink.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(fullAddress)}`;
      directionsLink.target = '_blank';
      directionsLink.rel = 'noopener noreferrer';
      directionsLink.appendChild(
        svgEl('0 0 24 24', [
          ['polygon', { points: '3 11 22 2 13 21 11 13 3 11' }]
        ])
      );
      directionsLink.append('Directions');
      directionsLink.appendChild(el('span', 'visually-hidden', ` to ${storeName}`));
      topRow.appendChild(directionsLink);

      storeHeader.appendChild(topRow);

      const metaRow = el('div', 'store-meta-row');
      const hoursStatus = calculateClosingStatus(meta.driveThruHours || meta.dineInHours);
      if (hoursStatus.text) {
        const pill = el('span', `status-pill ${hoursStatus.isOpen ? 'open' : 'closed'}`);
        const dot = el('span', 'status-dot');
        dot.setAttribute('aria-hidden', 'true');
        pill.appendChild(dot);
        pill.append(hoursStatus.text);
        metaRow.appendChild(pill);
      }
      if (fullAddress) {
        metaRow.appendChild(el('span', 'card-address', fullAddress));
      }
      storeHeader.appendChild(metaRow);
      card.appendChild(storeHeader);

      // 2. Prominent Today's Flavor Hero
      const hasSlug = Boolean(meta.slug);
      const flavorCard = el(hasSlug ? 'a' : 'div', 'card-flavor');
      if (hasSlug) {
        flavorCard.href = `https://www.culvers.com/restaurants/${encodeURIComponent(meta.slug)}#view-calendar`;
        flavorCard.target = '_blank';
        flavorCard.rel = 'noopener noreferrer';
      }

      flavorCard.appendChild(el('span', 'flavor-badge', 'Today'));

      const img = document.createElement('img');
      img.className = 'flavor-img';
      img.alt = meta.flavorOfDayName;
      img.width = 176;
      img.height = 164;
      img.decoding = 'async';
      if (index === 0) {
        img.fetchPriority = 'high';
      } else if (index >= 2) {
        img.loading = 'lazy';
      }
      img.src = meta.flavorOfDaySlug
        ? `https://cdn.culvers.com/menu-item-detail/${encodeURIComponent(meta.flavorOfDaySlug)}`
        : '/ice-cream.svg';
      img.addEventListener('error', () => {
        if (!img.src.endsWith('/ice-cream.svg')) img.src = '/ice-cream.svg';
      }, { once: true });
      flavorCard.appendChild(img);

      const details = el('div', 'flavor-details');
      details.appendChild(el('span', 'flavor-name', meta.flavorOfDayName));
      if (meta.flavorOfTheDayDescription) {
        details.appendChild(el('p', 'flavor-desc', meta.flavorOfTheDayDescription));
      }
      flavorCard.appendChild(details);
      card.appendChild(flavorCard);

      // 3. Compact 4-Day Upcoming Flavor Strip
      if (hasSlug) {
        const calendarBox = el('div', 'card-calendar');
        calendarBox.dataset.slug = meta.slug;
        calendarBox.dataset.storeName = storeName;

        const calHeader = el('div', 'calendar-header');
        calHeader.appendChild(el('span', 'calendar-title', 'Next 4 Days'));
        const calMore = el('a', 'calendar-link-more');
        calMore.href = `https://www.culvers.com/restaurants/${encodeURIComponent(meta.slug)}#view-calendar`;
        calMore.target = '_blank';
        calMore.rel = 'noopener noreferrer';
        calMore.append('Full Month →');
        calMore.appendChild(el('span', 'visually-hidden', ` for ${storeName}`));
        calHeader.appendChild(calMore);
        calendarBox.appendChild(calHeader);

        const skelGrid = el('div', 'upcoming-grid');
        skelGrid.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < 4; i++) {
          skelGrid.appendChild(el('div', 'skel-shimmer upcoming-skeleton-item'));
        }
        calendarBox.appendChild(skelGrid);
        card.appendChild(calendarBox);

        // Fetch top 2 visible calendars right away (low priority); defer the rest until scrolled near
        if (index < 2 || !calendarObserver) {
          loadUpcomingCalendar(meta.slug, calendarBox, storeName);
        } else {
          calendarObserver.observe(calendarBox);
        }
      }

      fragment.appendChild(card);
    });

    container.replaceChildren(fragment);
    announcer.textContent = `Showing ${validLocations.length} Culver's locations near ${cityName || 'your location'}.`;
  }

  function getPositionPromise(options, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocation not supported'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('GPS timeout'));
        }
      }, timeoutMs);

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(pos);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        },
        options
      );
    });
  }

  async function reverseGeocode(lat, lon) {
    try {
      const res = await fetch(`/api/geocode?lat=${lat}&lon=${lon}`);
      if (!res.ok) return null;
      const data = await res.json();
      return data?.label || null;
    } catch {
      return null;
    }
  }

  async function fetchFlavors(lat, lon, knownCityName, source = 'ip') {
    const thisFetchId = ++activeFetchId;
    const hasCoords = typeof lat === 'number' && typeof lon === 'number';
    const endpoint = hasCoords ? `/api/fotd?lat=${lat}&lon=${lon}` : '/api/fotd';
    const shouldReverseGeocode = hasCoords && source === 'gps' && isGenericCity(knownCityName);

    try {
      const [fotdOutcome, reverseOutcome] = await Promise.allSettled([
        fetch(endpoint).then(async (res) => {
          if (!res.ok) throw new Error(`API error (${res.status})`);
          return res.json();
        }),
        shouldReverseGeocode ? reverseGeocode(lat, lon) : Promise.resolve(null)
      ]);

      if (fotdOutcome.status === 'rejected') {
        throw fotdOutcome.reason;
      }

      const payload = fotdOutcome.value;
      const reverseLabel = reverseOutcome.status === 'fulfilled' ? reverseOutcome.value : null;

      if (thisFetchId !== activeFetchId) return true;

      const geofences = payload?.data?.geofences || [];
      const edgeMeta = payload?.meta || {};
      const resolvedLat = hasCoords ? lat : edgeMeta.lat;
      const resolvedLon = hasCoords ? lon : edgeMeta.lon;
      const resolvedSource = hasCoords ? source : (edgeMeta.source || 'ip');

      let displayCity = knownCityName;
      if (resolvedSource === 'gps') {
        // Never fall back to IP-geo city for GPS coordinates
        if (isGenericCity(displayCity) && reverseLabel) {
          displayCity = reverseLabel;
        }
        if (isGenericCity(displayCity)) {
          displayCity = extractCityFromLocations(geofences, NEAREST_CITY_FALLBACK_MILES) || 'Current Location';
        }
      } else if (resolvedSource === 'ip') {
        if (isGenericCity(displayCity) && edgeMeta.city) {
          displayCity = edgeMeta.region ? `${edgeMeta.city}, ${edgeMeta.region}` : edgeMeta.city;
        }
        if (isGenericCity(displayCity)) {
          displayCity = extractCityFromLocations(geofences, NEAREST_CITY_FALLBACK_MILES) || 'Your Location';
        }
      } else if (isGenericCity(displayCity)) {
        displayCity = extractCityFromLocations(geofences, NEAREST_CITY_FALLBACK_MILES) || 'Selected Location';
      }

      renderLocations(geofences, displayCity);
      updateSourceNote(resolvedSource);
      fetchTimeEl.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;

      if (typeof resolvedLat === 'number' && typeof resolvedLon === 'number') {
        currentLocation = { lat: resolvedLat, lon: resolvedLon, cityName: displayCity, source: resolvedSource };
        // Only persist verified GPS coords in localStorage (never manual search or IP-geo)
        if (resolvedSource === 'gps') {
          try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({
              schemaVersion: CACHE_SCHEMA_VERSION,
              lat: resolvedLat,
              lon: resolvedLon,
              cityName: displayCity,
              source: 'gps',
              timestamp: Date.now()
            }));
          } catch {
            // Storage unavailable
          }
        }
      }
      return true;
    } catch (err) {
      if (thisFetchId !== activeFetchId) return false;
      console.error('Fetch error:', err);
      if (!currentLocation) {
        container.replaceChildren(
          buildStateCard({
            title: 'Unable to Load Flavors',
            message: 'Please check your connection and try again.',
            buttonText: 'Retry',
            onClick: () => resolveLocationAndFetch(true),
            secondaryButtonText: 'Search Another City or ZIP',
            onSecondaryClick: () => openLocationPopover()
          })
        );
      }
      return false;
    }
  }

  async function resolveLocationAndFetch(forceRefresh = false, { preferGps = false } = {}) {
    if (isResolvingLocation && !forceRefresh && !preferGps) return;

    // Respect active manual search in this tab unless user explicitly asks for GPS
    if (!preferGps) {
      const manual = currentLocation?.source === 'manual' ? currentLocation : readManualLocation();
      if (manual) {
        if (forceRefresh) {
          refreshBtn.classList.add('spinning');
          isResolvingLocation = true;
          await fetchFlavors(manual.lat, manual.lon, manual.cityName, 'manual');
          refreshBtn.classList.remove('spinning');
          isResolvingLocation = false;
        } else if (currentLocation?.source !== 'manual') {
          currentLocation = manual;
          locationBadge.textContent = manual.cityName;
          updateSourceNote('manual');
          isResolvingLocation = true;
          await fetchFlavors(manual.lat, manual.lon, manual.cityName, 'manual');
          isResolvingLocation = false;
        }
        return;
      }
    }

    isResolvingLocation = true;
    if (forceRefresh) refreshBtn.classList.add('spinning');

    let cached = null;
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) cached = JSON.parse(raw);
    } catch {
      // Ignore storage errors
    }

    const now = Date.now();
    const hasVerifiedGpsCache =
      cached?.schemaVersion === CACHE_SCHEMA_VERSION &&
      cached?.source === 'gps' &&
      typeof cached?.lat === 'number' &&
      typeof cached?.lon === 'number';
    const isCacheFresh = hasVerifiedGpsCache && cached.timestamp && (now - cached.timestamp < CACHE_TTL_MS);

    // 1. Instant Paint: verified GPS cache on return visits, or Edge IP-geo on cold/v1 visits
    let initialPaintPromise = null;
    if (!forceRefresh && !preferGps) {
      if (hasVerifiedGpsCache) {
        locationBadge.textContent = cached.cityName || 'Current Location';
        updateSourceNote('gps');
        currentLocation = { lat: cached.lat, lon: cached.lon, cityName: cached.cityName, source: 'gps' };
        initialPaintPromise = fetchFlavors(cached.lat, cached.lon, cached.cityName, 'gps');
      } else {
        // Cold visit or legacy cache: fire Edge IP-geo immediately in parallel with GPS
        initialPaintPromise = fetchFlavors(null, null, null, 'ip');
      }
    }

    // 2. Parallel high-accuracy GPS lookup
    let gpsResolved = false;
    try {
      const pos = await getPositionPromise(
        {
          enableHighAccuracy: true,
          timeout: forceRefresh ? 8000 : 7000,
          maximumAge: forceRefresh ? 0 : 30000
        },
        forceRefresh ? 8500 : 7500
      );
      const lat = pos.coords.latitude;
      const lon = pos.coords.longitude;
      lastGpsTimestamp = Date.now();
      gpsResolved = true;

      // Do not clobber a manual location selected while GPS was still resolving
      if (!preferGps && (currentLocation?.source === 'manual' || readManualLocation())) {
        refreshBtn.classList.remove('spinning');
        isResolvingLocation = false;
        return;
      }

      const movedDeg = currentLocation
        ? Math.hypot(currentLocation.lat - lat, currentLocation.lon - lon)
        : Infinity;

      if (forceRefresh || preferGps || currentLocation?.source !== 'gps' || !isCacheFresh || movedDeg > MOVE_THRESHOLD_DEG) {
        await fetchFlavors(lat, lon, null, 'gps');
      }
    } catch {
      // GPS denied, unavailable, or timed out
    }

    if (!preferGps && (currentLocation?.source === 'manual' || readManualLocation())) {
      refreshBtn.classList.remove('spinning');
      isResolvingLocation = false;
      return;
    }

    if (initialPaintPromise) {
      await initialPaintPromise;
    } else if (!gpsResolved) {
      // Manual refresh fallback to Edge IP-geo when GPS is unavailable
      await fetchFlavors(null, null, null, 'ip');
    }

    // 3. If both Edge IP-geo and GPS failed with nothing rendered, prompt for location
    if (!currentLocation) {
      locationBadge.textContent = 'Location Required';
      updateSourceNote(null);
      container.replaceChildren(
        buildStateCard({
          title: 'Location Access Needed',
          message: "Enable location access or search a city or ZIP code to see nearby Culver's flavors.",
          buttonText: 'Find Flavors Near Me',
          iconPaths: [
            ['circle', { cx: '12', cy: '12', r: '10' }],
            ['polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' }]
          ],
          onClick: () => resolveLocationAndFetch(true, { preferGps: true }),
          secondaryButtonText: 'Search Another City or ZIP',
          onSecondaryClick: () => openLocationPopover()
        })
      );
    }

    refreshBtn.classList.remove('spinning');
    isResolvingLocation = false;
  }

  async function selectManualLocation(place) {
    if (!place || typeof place.lat !== 'number' || typeof place.lon !== 'number') return;
    writeManualLocation(place);
    clearLocationResults();
    clearLocationError();
    closeLocationPopover(true);
    refreshBtn.classList.add('spinning');
    await fetchFlavors(place.lat, place.lon, place.label, 'manual');
    refreshBtn.classList.remove('spinning');
  }

  function renderLocationResults(results) {
    if (!locationResultsEl) return;
    const label = el('span', 'location-results-label', 'Choose a location');
    const items = results.map((place) => {
      const btn = el('button', 'location-result-item');
      btn.type = 'button';
      btn.appendChild(el('span', '', place.label));
      btn.appendChild(
        svgEl('0 0 24 24', [
          ['path', { d: 'm9 18 6-6-6-6' }]
        ])
      );
      btn.lastChild.setAttribute('width', '16');
      btn.lastChild.setAttribute('height', '16');
      btn.addEventListener('click', () => selectManualLocation(place));
      return btn;
    });
    locationResultsEl.replaceChildren(label, ...items);
    locationResultsEl.hidden = false;
    items[0]?.focus();
  }

  if (locationPopover) {
    if (supportsNativePopover) {
      locationPopover.addEventListener('toggle', (event) => {
        if (event.newState === 'open') {
          clearLocationError();
          locationInput?.focus();
          locationInput?.select();
        }
      });
    } else {
      // Minimal manual fallback for browsers lacking Popover API
      locationBtn?.setAttribute('aria-expanded', 'false');
      locationBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        if (isLocationPopoverOpen()) {
          closeLocationPopover(false);
        } else {
          openLocationPopover();
        }
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && isLocationPopoverOpen()) {
          closeLocationPopover(true);
        }
      });
      document.addEventListener('click', (event) => {
        if (
          isLocationPopoverOpen() &&
          !locationPopover.contains(event.target) &&
          !locationBtn?.contains(event.target)
        ) {
          closeLocationPopover(false);
        }
      });
    }
  }

  locationInput?.addEventListener('input', () => {
    clearLocationError();
    clearLocationResults();
  });

  locationInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.isComposing) {
      event.preventDefault();
    }
  });

  locationSearchForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const raw = locationInput?.value?.trim() || '';
    clearLocationResults();

    if (raw.length < 2) {
      showLocationError('Please enter a US city name or 5-digit ZIP code.');
      locationInput?.focus();
      return;
    }

    clearLocationError();
    if (locationSubmitBtn) {
      locationSubmitBtn.disabled = true;
      locationSubmitBtn.textContent = 'Searching…';
    }

    try {
      const res = await fetch(`/api/geocode?q=${encodeURIComponent(raw)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showLocationError(data?.error || 'Could not search that location. Please try again.');
        locationInput?.focus();
        return;
      }

      const results = Array.isArray(data?.results) ? data.results : [];
      if (results.length === 0) {
        showLocationError("No matching US city or ZIP code found. Try a 5-digit ZIP or 'City, ST'.");
        locationInput?.focus();
        return;
      }

      if (results.length === 1) {
        await selectManualLocation(results[0]);
        return;
      }

      renderLocationResults(results);
    } catch {
      showLocationError('Unable to reach location search. Please check your connection.');
      locationInput?.focus();
    } finally {
      if (locationSubmitBtn) {
        locationSubmitBtn.disabled = false;
        locationSubmitBtn.textContent = 'Search';
      }
    }
  });

  useGpsBtn?.addEventListener('click', () => {
    clearManualLocation();
    clearLocationResults();
    clearLocationError();
    if (currentLocation?.source === 'manual') {
      currentLocation = null;
    }
    closeLocationPopover(true);
    resolveLocationAndFetch(true, { preferGps: true });
  });

  refreshBtn.addEventListener('click', () => resolveLocationAndFetch(true));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastGpsTimestamp > 180000) {
      resolveLocationAndFetch(false);
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted || Date.now() - lastGpsTimestamp > 180000) {
      resolveLocationAndFetch(false);
    }
  });

  // Auto-refresh just after 6:00 AM (Culver's daily flavor switch)
  const now = new Date();
  const next6am = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (now.getHours() >= 6 ? 1 : 0), 6, 1, 0);
  setTimeout(() => window.location.reload(), Math.max(1000, next6am.getTime() - Date.now()));

  resolveLocationAndFetch(false);
})();
