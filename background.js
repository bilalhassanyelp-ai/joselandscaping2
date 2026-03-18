// Business Finder - Background Service Worker
console.log('Business Finder background loaded');

// Relay messages between popup and content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'logUpdate' || request.action === 'statusUpdate') {
    // Forward to popup if open (it may be closed — that's fine, .catch() handles it)
    chrome.runtime.sendMessage(request).catch(() => {});
  }

  if (request.action === 'photoProgress') {
    chrome.runtime.sendMessage({
      action: 'logUpdate',
      message: `📸 Photo ${request.current}/${request.total}`
    }).catch(() => {});
  }

  if (request.action === 'photoComplete') {
    chrome.runtime.sendMessage({
      action: 'logUpdate',
      message: `✅ Done. ${request.count} results downloaded.`
    }).catch(() => {});
  }

  if (request.action === 'blocked') {
    // Yelp returned 429 or 403 — log it so the user can see if popup is open
    chrome.runtime.sendMessage({
      action: 'logUpdate',
      message: `⚠️ Blocked by Yelp (${request.status}) on: ${request.url}`
    }).catch(() => {});
  }

  return true;
});

// Installation events
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('Business Finder installed');
  } else if (details.reason === 'update') {
    console.log('Business Finder updated to', chrome.runtime.getManifest().version);
  }
});
