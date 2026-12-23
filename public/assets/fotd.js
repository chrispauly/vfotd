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

  function normalizeFlavorDisplay({ name = '', description = '', slug = '', isToday = true } = {}) {
    const stripSortPrefix = (text) =>
      String(text || '')
        .replace(/^z\s*\*+\s*/i, '')
        .replace(/^\*+\s*/, '')
        .trim();

    const cleanedName = stripSortPrefix(name);
    const cleanedDesc = stripSortPrefix(description);
    const isClosed =
      /restaurant-closed|store-closed|closed-today/i.test(String(slug || '')) ||
      /rest(?:au|ua)rant\s+closed|closed\s+today|store\s+closed/i.test(cleanedName);

    if (isClosed) {
      const hasUsefulDesc =
        cleanedDesc &&
        !/^rest(?:au|ua)rant\s+closed/i.test(cleanedDesc) &&
        !/^closed\s+today/i.test(cleanedDesc);

      return {
        title: isToday ? 'Restaurant Closed Today' : 'Restaurant Closed',
        badge: 'Closed',
        description: isToday
          ? (hasUsefulDesc
              ? cleanedDesc
              : 'This restaurant is closed today. Check the upcoming schedule for the next Flavor of the Day.')
          : cleanedDesc,
        isClosed: true
      };
    }

    return {
      title: cleanedName || 'Flavor of the Day',
      badge: isToday ? 'Today' : '',
      description: cleanedDesc,
      isClosed: false
    };
  }

  function computeMiniMapTiles(lat, lon, zoom = 15) {
    if (
      typeof lat !== 'number' ||
      typeof lon !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      lat < -85 ||
      lat > 85 ||
      lon < -180 ||
      lon > 180
    ) {
      return null;
    }
    const n = 2 ** zoom;
    const xFloat = ((lon + 180) / 360) * n;
    const latRad = (lat * Math.PI) / 180;
    const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
    const baseX = Math.floor(xFloat - 0.5);
    const baseY = Math.floor(yFloat - 0.5);
    const pinX = Math.round((xFloat - baseX) * 256 * 10) / 10;
    const pinY = Math.round((yFloat - baseY) * 256 * 10) / 10;

    const tiles = [];
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const x = (((baseX + dx) % n) + n) % n;
        const y = Math.max(0, Math.min(n - 1, baseY + dy));
        tiles.push({ x, y, z: zoom });
      }
    }
    return { zoom, pinX, pinY, tiles };
  }

  // Expose pure helpers for Node test runner without ESM exports
  if (typeof globalThis !== 'undefined') {
    globalThis.__vfotdHelpers = {
      parseTimeToMinutes,
      calculateClosingStatus,
      normalizeFlavorDisplay,
      computeMiniMapTiles
    };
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
  const desktopMapQuery = window.matchMedia('(min-width: 740px)');
  let calendarObserver = null;
  let mapObserver = null;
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
    moreLink.href = `https://www.culvers.com/restaurants/${encodeURIComponent(slug)}?tab=current#view-calendar`;
    moreLink.target = '_blank';
    moreLink.rel = 'noopener noreferrer';
    moreLink.append('Full Month →');
    moreLink.appendChild(el('span', 'visually-hidden', ` for ${storeName}`));
    headerRow.appendChild(moreLink);

    const grid = el('div', 'upcoming-grid');
    for (const item of upcomingList) {
      const normalized = normalizeFlavorDisplay({
        name: item.title,
        slug: item.slug,
        isToday: false
      });
      const dayClosed = Boolean(item.isClosed || normalized.isClosed);
      const dayCard = el('a', dayClosed ? 'upcoming-day-card is-closed-day' : 'upcoming-day-card');
      dayCard.href = `https://www.culvers.com/restaurants/${encodeURIComponent(slug)}?tab=upcoming#view-calendar`;
      dayCard.target = '_blank';
      dayCard.rel = 'noopener noreferrer';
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

      dayCard.appendChild(el('span', 'upcoming-flavor-name', normalized.title));
      dayCard.appendChild(el('span', 'visually-hidden', ` at ${storeName}`));
      grid.appendChild(dayCard);
    }

    containerEl.replaceChildren(headerRow, grid);
  }

  function syncTodayFlavorImage(containerEl, today) {
    if (!today?.image || typeof today.image !== 'string' || !today.image.startsWith('https://cdn.culvers.com/')) {
      return;
    }
    const flavorImg = containerEl.closest('.card')?.querySelector('.flavor-img');
    if (flavorImg && flavorImg.src !== today.image) {
      flavorImg.addEventListener('error', () => {
        if (!flavorImg.src.endsWith('/ice-cream.svg')) flavorImg.src = '/ice-cream.svg';
      }, { once: true });
      flavorImg.src = today.image;
    }
  }

  async function loadUpcomingCalendar(slug, containerEl, storeName) {
    if (!slug || !containerEl) return;

    const localToday = getLocalTodayStr();
    const cacheKey = `${slug}_${localToday}`;
    if (calendarCache.has(cacheKey)) {
      const cached = calendarCache.get(cacheKey);
      syncTodayFlavorImage(containerEl, cached.today);
      renderUpcomingFlavors(cached.upcoming, containerEl, slug, storeName);
      return;
    }

    try {
      const res = await fetch(`/api/calendar?slug=${encodeURIComponent(slug)}&date=${localToday}`, {
        priority: 'low'
      });
      if (!res.ok) throw new Error('Calendar fetch failed');
      const data = await res.json();
      if (!data.slug || data.slug.toLowerCase() !== slug.toLowerCase()) {
        throw new Error('Calendar slug mismatch');
      }
      const entry = { upcoming: data.upcoming || [], today: data.today || null };
      calendarCache.set(cacheKey, entry);
      if (!containerEl.isConnected || containerEl.dataset.slug !== slug) return;
      syncTodayFlavorImage(containerEl, entry.today);
      renderUpcomingFlavors(entry.upcoming, containerEl, slug, storeName);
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

  function hydrateMiniMap(mapLink) {
    if (!mapLink || mapLink.dataset.hydrated === '1' || !desktopMapQuery.matches) return;
    const lat = Number(mapLink.dataset.lat);
    const lon = Number(mapLink.dataset.lon);
    const tileInfo = computeMiniMapTiles(lat, lon, 15);
    if (!tileInfo) return;

    const tilesWrap = mapLink.querySelector('.store-map-tiles');
    if (!tilesWrap) return;

    tilesWrap.style.setProperty('--pin-x', `${tileInfo.pinX}px`);
    tilesWrap.style.setProperty('--pin-y', `${tileInfo.pinY}px`);

    const frag = document.createDocumentFragment();
    for (const tile of tileInfo.tiles) {
      const tileImg = document.createElement('img');
      tileImg.src = `https://tile.openstreetmap.org/${tile.z}/${tile.x}/${tile.y}.png`;
      tileImg.width = 256;
      tileImg.height = 256;
      tileImg.alt = '';
      tileImg.loading = 'lazy';
      tileImg.decoding = 'async';
      tileImg.fetchPriority = 'low';
      tileImg.referrerPolicy = 'strict-origin-when-cross-origin';
      frag.appendChild(tileImg);
    }

    tilesWrap.replaceChildren(frag);
    mapLink.dataset.hydrated = '1';
  }

  function resetMapObserver() {
    if (mapObserver) mapObserver.disconnect();
    if (!('IntersectionObserver' in window)) {
      mapObserver = null;
      return;
    }
    mapObserver = new IntersectionObserver(
      (entries, obs) => {
        if (!desktopMapQuery.matches) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target;
          obs.unobserve(target);
          hydrateMiniMap(target);
        }
      },
      { rootMargin: '250px 0px' }
    );
  }

  desktopMapQuery.addEventListener('change', (e) => {
    if (!e.matches) return;
    document.querySelectorAll('.store-map-link:not([data-hydrated="1"])').forEach((node) => {
      if (mapObserver) {
        mapObserver.observe(node);
      } else {
        hydrateMiniMap(node);
      }
    });
  });

  function renderLocations(locations, cityName) {
    if (cityName) locationBadge.textContent = cityName;
    resetCalendarObserver();
    resetMapObserver();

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

      // 1. Store Header (Compact 2-row grid on mobile; stacked + mini map on desktop)
      const storeHeader = el('header', 'card-store');
      const headingGroup = el('div', 'store-heading-group');
      headingGroup.appendChild(el('h2', 'card-title', storeName));

      if (typeof loc.distanceMiles === 'number') {
        const distLabel = index === 0 ? `Nearest · ${loc.distanceMiles} mi` : `${loc.distanceMiles} mi`;
        headingGroup.appendChild(el('span', 'distance-pill', distLabel));
      } else if (index === 0) {
        headingGroup.appendChild(el('span', 'distance-pill', 'Nearest'));
      }
      storeHeader.appendChild(headingGroup);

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
      storeHeader.appendChild(directionsLink);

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

      // Desktop-only clickable mini map preview (hidden & zero tiles fetched on mobile)
      if (typeof loc.lat === 'number' && typeof loc.lon === 'number') {
        const mapLink = el('a', 'store-map-link');
        mapLink.href = directionsLink.href;
        mapLink.target = '_blank';
        mapLink.rel = 'noopener noreferrer';
        mapLink.setAttribute('aria-label', `Open map and directions to ${storeName}`);
        mapLink.dataset.lat = String(loc.lat);
        mapLink.dataset.lon = String(loc.lon);

        mapLink.appendChild(el('div', 'store-map-tiles'));

        const pin = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        pin.setAttribute('viewBox', '0 0 26 32');
        pin.setAttribute('class', 'store-map-pin');
        pin.setAttribute('aria-hidden', 'true');
        const pinPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pinPath.setAttribute('d', 'M13 1C6.4 1 1 6.4 1 13c0 8.6 12 18 12 18s12-9.4 12-18C25 6.4 19.6 1 13 1Z');
        pinPath.setAttribute('fill', '#005696');
        pinPath.setAttribute('stroke', '#ffffff');
        pinPath.setAttribute('stroke-width', '2');
        const pinDot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        pinDot.setAttribute('cx', '13');
        pinDot.setAttribute('cy', '12.5');
        pinDot.setAttribute('r', '4.2');
        pinDot.setAttribute('fill', '#f8be14');
        pin.append(pinPath, pinDot);
        mapLink.appendChild(pin);

        mapLink.appendChild(el('span', 'store-map-cta', 'Map ↗'));
        mapLink.appendChild(el('span', 'store-map-attr', '© OpenStreetMap'));
        storeHeader.appendChild(mapLink);

        if (desktopMapQuery.matches) {
          if (index < 2 || !mapObserver) {
            hydrateMiniMap(mapLink);
          } else {
            mapObserver.observe(mapLink);
          }
        }
      }

      card.appendChild(storeHeader);

      // 2. Prominent Today's Flavor Hero (Middle on desktop)
      const todayFlavor = normalizeFlavorDisplay({
        name: meta.flavorOfDayName,
        description: meta.flavorOfTheDayDescription,
        slug: meta.flavorOfDaySlug,
        isToday: true
      });
      const hasSlug = Boolean(meta.slug);
      const flavorCard = el(hasSlug ? 'a' : 'div', todayFlavor.isClosed ? 'card-flavor is-closed-flavor' : 'card-flavor');
      if (hasSlug) {
        flavorCard.href = `https://www.culvers.com/restaurants/${encodeURIComponent(meta.slug)}`;
        flavorCard.target = '_blank';
        flavorCard.rel = 'noopener noreferrer';
      }

      flavorCard.appendChild(el('span', todayFlavor.isClosed ? 'flavor-badge is-closed' : 'flavor-badge', todayFlavor.badge));

      const img = document.createElement('img');
      img.className = 'flavor-img';
      img.alt = todayFlavor.title;
      img.width = 164;
      img.height = 156;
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
      details.appendChild(el('span', 'flavor-name', todayFlavor.title));
      if (todayFlavor.description) {
        details.appendChild(el('p', 'flavor-desc', todayFlavor.description));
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
        calMore.href = `https://www.culvers.com/restaurants/${encodeURIComponent(meta.slug)}?tab=current#view-calendar`;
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
