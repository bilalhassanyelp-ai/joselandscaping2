// Business Finder - Anti-Block Edition
let isScraping = false;
let db = null;

// ─── IndexedDB ────────────────────────────────────────────────────────────────
async function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('YelpScraperDB', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { db = request.result; resolve(db); };
    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains('scrapedBusinesses')) {
        const objectStore = database.createObjectStore('scrapedBusinesses', { keyPath: 'url' });
        objectStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
  });
}

async function isBusinessScraped(url) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readonly');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.get(url);
    request.onsuccess = () => resolve(!!request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveScrapedBusiness(url) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readwrite');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.put({ url: url, timestamp: Date.now() });
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function getScrapedCount() {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readonly');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function clearScrapedData() {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['scrapedBusinesses'], 'readwrite');
    const objectStore = transaction.objectStore('scrapedBusinesses');
    const request = objectStore.clear();
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

// ─── URL Parser ───────────────────────────────────────────────────────────────
function parseUrls(text) {
  if (!text || !text.trim()) return [];
  const lines = text.replace(/\r/g, '').split('\n');
  const urls = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && (trimmed.startsWith('http://') || trimmed.startsWith('https://'))) {
      if (trimmed.includes('yelp.com') || trimmed.includes('yelp.co.uk')) {
        urls.push(trimmed);
      }
    }
  }
  return urls;
}

// ─── UI Init ──────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async function () {
  const scrapeBtn  = document.getElementById('scrapeBtn');
  const clearBtn   = document.getElementById('clearDbBtn');
  const urlInput   = document.getElementById('urlInput');
  const urlCount   = document.getElementById('urlCount');
  const logEl      = document.getElementById('log');
  const statusEl   = document.getElementById('status');

  const log         = (msg) => { logEl.textContent += msg + '\n'; logEl.scrollTop = logEl.scrollHeight; };
  const clearLog    = () => { logEl.textContent = ''; };
  const updateStatus = (msg) => { statusEl.textContent = msg; };

  // Listen for log updates from background (while popup is open)
  chrome.runtime.onMessage.addListener((request) => {
    if (request.action === 'logUpdate') log(request.message);
    if (request.action === 'statusUpdate') updateStatus(request.message);
  });

  urlInput.addEventListener('input', () => {
    const count = parseUrls(urlInput.value).length;
    urlCount.textContent = `${count} URLs`;
    urlCount.style.color = count > 0 ? '#059669' : '#6b7280';
  });

  try {
    await initDB();
    updateStatus(`Cache: ${await getScrapedCount()}`);
  } catch (e) { updateStatus('DB error'); }

  scrapeBtn.addEventListener('click', async () => {
    if (isScraping) return;
    const urls = parseUrls(urlInput.value);
    if (!urls.length) { alert('No valid Yelp URLs found'); return; }

    isScraping = true;
    scrapeBtn.disabled = true;
    scrapeBtn.innerHTML = '<span class="spinner"></span>Running...';
    clearLog();

    try {
      await startScraping(urls, log, updateStatus);
    } catch (e) {
      log(`Error: ${e.message}`);
    } finally {
      isScraping = false;
      scrapeBtn.disabled = false;
      scrapeBtn.textContent = 'Start';
      updateStatus(`Done - Cache: ${await getScrapedCount()}`);
    }
  });

  clearBtn.addEventListener('click', async () => {
    if (confirm('Clear all cached data?')) {
      try {
        await clearScrapedData();
        clearLog();
        updateStatus('Cleared');
        setTimeout(async () => updateStatus(`Cache: ${await getScrapedCount()}`), 500);
      } catch (e) { updateStatus('Failed'); }
    }
  });
});

// ─── Human-like Headers ───────────────────────────────────────────────────────
// FIX: Naked fetch() calls with no headers are instantly detected as bots.
// Real Chrome browsers ALWAYS send Accept, Accept-Language, Referer, etc.
function buildHeaders(referer = 'https://www.yelp.com/') {
  return {
    'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept':          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Referer':         referer,
    'Sec-Fetch-Dest':  'document',
    'Sec-Fetch-Mode':  'navigate',
    'Sec-Fetch-Site':  'same-origin',
    'Sec-Fetch-User':  '?1',
    'Upgrade-Insecure-Requests': '1',
    'Cache-Control':   'max-age=0',
  };
}

// ─── Jitter Sleep ─────────────────────────────────────────────────────────────
// FIX: Retrying at exact 2s/4s/8s intervals is a bot fingerprint.
// Adding random jitter (±30%) makes timing look human.
function sleep(ms, jitter = 0.3) {
  const variance = ms * jitter;
  const actual = ms - variance + (Math.random() * variance * 2);
  return new Promise(r => setTimeout(r, actual));
}

// ─── Fetch with Retry + Jitter Backoff ────────────────────────────────────────
// FIX: AbortSignal.timeout() can silently fail in extension contexts.
// We use a manual AbortController + setTimeout instead.
async function fetchWithRetry(url, options = {}, retries = 0) {
  const MAX_RETRIES = 4;
  const TIMEOUT_MS  = 18000; // 18s — safe for slow Yelp pages

  const controller = new AbortController();
  const timeoutId  = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    // 429 = Too Many Requests — must back off
    if (response.status === 429) {
      if (retries >= MAX_RETRIES) return null;
      // FIX: Exponential + jitter backoff. 3s → 6s → 12s → 24s (±30% each)
      await sleep(3000 * Math.pow(2, retries));
      return fetchWithRetry(url, options, retries + 1);
    }

    // 403 = Blocked / CAPTCHA page — don't retry, it won't help
    if (response.status === 403) return null;

    // 503 = Yelp overloaded — short wait then retry
    if (response.status === 503) {
      if (retries >= MAX_RETRIES) return null;
      await sleep(2000 * (retries + 1));
      return fetchWithRetry(url, options, retries + 1);
    }

    return response;
  } catch (e) {
    clearTimeout(timeoutId);
    if (e.name === 'AbortError') {
      // Timeout — retry with same backoff
      if (retries < 2) {
        await sleep(1500);
        return fetchWithRetry(url, options, retries + 1);
      }
      return null;
    }
    // Network error
    if (retries < 2) {
      await sleep(1000);
      return fetchWithRetry(url, options, retries + 1);
    }
    return null;
  }
}

// ─── Concurrency Runner ───────────────────────────────────────────────────────
async function runConcurrent(tasks, concurrency, onProgress) {
  const results = [];
  let idx = 0, completed = 0;

  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      results[i] = await tasks[i]();
      completed++;
      if (onProgress) onProgress(completed, tasks.length);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, worker)
  );
  return results;
}

// ─── Main Scraping Logic ──────────────────────────────────────────────────────
async function startScraping(searchUrls, log, updateStatus) {

  log(`URLs: ${searchUrls.length}`);

  // ── PHASE 1: Fetch search result pages ──────────────────────────────────────
  // FIX: 50 concurrent was triggering Yelp's bot detection.
  // 8 concurrent keeps speed high while staying under their radar.
  // (Each search page = 1 request. 8 at once is fine.)
  const allBusinessUrls = new Set();
  let blocked = 0;

  await runConcurrent(
    searchUrls.map(searchUrl => async () => {
      const response = await fetchWithRetry(searchUrl, {
        headers: buildHeaders('https://www.yelp.com/'),
        // FIX: Removed cache:'no-store' — it forces Yelp to treat every
        // request as unique/fresh, making bot detection easier.
        // Default cache behavior is fine and more human-like.
      });

      if (!response) { blocked++; return; }

      if (response.ok) {
        const html = await response.text();
        extractSponsoredFromHTML(html).forEach(u => allBusinessUrls.add(u));
      }
    }),
    8, // ← safe concurrency for search pages
    (done, total) => updateStatus(`Fetching: ${done}/${total} | Blocked: ${blocked}`)
  );

  const urlsArray = [...allBusinessUrls];
  log(`Found: ${urlsArray.length} businesses${blocked ? ` | ⚠️ ${blocked} pages blocked` : ''}`);

  if (!urlsArray.length) {
    log(blocked > 0
      ? '⚠️ Yelp blocked requests. Wait a few minutes then retry.'
      : 'No sponsored ads found in these pages.');
    return;
  }

  // ── PHASE 2: Filter already-cached URLs ─────────────────────────────────────
  updateStatus('Filtering cache...');
  const newUrls = [];
  for (let i = 0; i < urlsArray.length; i += 100) {
    const chunk   = urlsArray.slice(i, i + 100);
    const checked = await Promise.all(chunk.map(u => isBusinessScraped(u)));
    chunk.forEach((u, j) => { if (!checked[j]) newUrls.push(u); });
  }
  log(`New: ${newUrls.length} | Cached: ${urlsArray.length - newUrls.length}`);

  if (!newUrls.length) {
    log('All already cached.');
    return;
  }

  // ── PHASE 3: Check photo dates ───────────────────────────────────────────────
  // FIX: Photo fetches had NO headers at all — naked requests are always flagged.
  // FIX: Concurrency reduced from 30 → 6. Photos are heavier pages than search.
  // Combined, 30 photo requests + 50 search requests = instant block.
  const businessesWithPhotos = [];
  let photoBlocked = 0;

  await runConcurrent(
    newUrls.map(url => async () => {
      const photosUrl = url.replace('/biz/', '/biz_photos/');

      // FIX: Referer set to the business page (like a real user clicking "Photos")
      const response = await fetchWithRetry(photosUrl, {
        headers: buildHeaders(url),
      });

      if (!response) {
        photoBlocked++;
      } else if (response.ok) {
        const html = await response.text();
        if (checkRecentPhotos(html)) businessesWithPhotos.push(url);
      }

      // Always cache so we don't re-check blocked ones forever
      await saveScrapedBusiness(url);
    }),
    6, // ← safe concurrency for photo pages (heavier than search pages)
    (done, total) => updateStatus(
      `Photos: ${done}/${total} | Active: ${businessesWithPhotos.length}${photoBlocked ? ` | ⚠️${photoBlocked}` : ''}`
    )
  );

  log(`Checked: ${newUrls.length} | Active: ${businessesWithPhotos.length}${photoBlocked ? ` | Blocked: ${photoBlocked}` : ''}`);
  log(`Cache: ${await getScrapedCount()}`);

  // ── PHASE 4: Download results ────────────────────────────────────────────────
  if (businessesWithPhotos.length > 0) {
    const blob = new Blob([businessesWithPhotos.join('\n')], { type: 'text/plain' });
    chrome.downloads.download({
      url:      URL.createObjectURL(blob),
      filename: `results_${Date.now()}.txt`,
    });
    log(`✅ Downloaded ${businessesWithPhotos.length} active businesses`);
  } else {
    log('No active businesses found this run.');
  }
}

// ─── HTML Parsers ─────────────────────────────────────────────────────────────
function extractSponsoredFromHTML(html) {
  const urls = [];
  const adPattern = /href="\/adredir\?[^"]*redirect_url=([^&"]+)/g;
  let match;
  while ((match = adPattern.exec(html)) !== null) {
    try {
      const url = decodeURIComponent(match[1]);
      if (url.includes('/biz/')) urls.push(url.split('?')[0].split('#')[0]);
    } catch (e) { /* malformed URL, skip */ }
  }
  return [...new Set(urls)];
}

function checkRecentPhotos(html) {
  const today      = new Date(); today.setHours(0, 0, 0, 0);
  const twoDaysAgo = new Date(); twoDaysAgo.setDate(twoDaysAgo.getDate() - 2); twoDaysAgo.setHours(0, 0, 0, 0);

  const dateMatches = html.match(/"uploadDate":"([^"]+)"/g);
  if (!dateMatches) return false;

  for (const match of dateMatches) {
    try {
      const photoDate = new Date(match.match(/"uploadDate":"([^"]+)"/)[1]);
      photoDate.setHours(0, 0, 0, 0);
      if (photoDate >= twoDaysAgo && photoDate <= today) return true;
    } catch (e) { /* bad date format, skip */ }
  }
  return false;
}
