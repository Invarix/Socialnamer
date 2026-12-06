/* =============================================================================
 * background.js  -  Chromium MV3 service worker
 *
 * Right-click an image on a supported site → "Download with Socialnamer"
 * submenu. Picks a smart filename from the post (poster/handle/artist/tags,
 * symbols stripped) and saves via downloads.download({ saveAs:true }), which
 * shows an editable filename field pre-filled with that name.
 *
 * Format handling (the webp problem): the served URL can LIE about the format
 * (Bluesky serves webp under a "...@jpeg" URL via content negotiation), so we
 * fetch the bytes and sniff the magic number instead of trusting the extension.
 *   - Auto:  webp → PNG, everything else kept as-is.
 *   - Force PNG / Force JPEG: re-encode via OffscreenCanvas.
 *   - Keep original: saved untouched, with a corrected extension.
 * Conversion needs read access to the image CDNs (see host_permissions).
 * ========================================================================== */

"use strict";

const ext = globalThis.browser ?? globalThis.chrome;

// ---- time limits -------------------------------------------------------------
// Nothing the save path waits on may wait forever. A sleeping tab or a stalled
// server would otherwise hold the save dialog back for minutes.
const ACTIVE_TAB_MS = 12000; // the right-clicked tab (may fetch post metadata)
const TAB_REPLY_MS = 6000;   // another open tab answering a recovery query
const META_MS = 10000;       // metadata endpoints
const HEADERS_MS = 15000;    // a file host starting to answer
const STALL_MS = 20000;      // a file transfer making no progress
const CANDIDATE_BUDGET_MS = 30000; // trying alternate renditions, in total

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(t)),
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error("timeout")), ms);
    }),
  ]);
}

// Fetch a media file without waiting forever: give up if the host never starts
// answering or the transfer stops moving; a slow but moving download is allowed
// to finish. The first bytes are sniffed as they arrive, so a response that is
// not media (an HTML error page served with status 200) is dropped right away
// instead of being read in full.
async function fetchMedia(url) {
  const c = new AbortController();
  let timer = setTimeout(() => c.abort(), HEADERS_MS);
  const rearm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => c.abort(), STALL_MS);
  };
  try {
    const r = await fetch(url, { credentials: "include", signal: c.signal });
    if (!r.ok || !r.body) return null;
    rearm();
    const reader = r.body.getReader();
    const chunks = [];
    let have = 0;
    let fmt = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      have += value.length;
      rearm();
      if (!fmt && have >= 16) {
        fmt = await sniffFormat(new Blob(chunks));
        if (!fmt) {
          c.abort();
          return null;
        }
      }
    }
    const blob = new Blob(chunks, { type: r.headers.get("content-type") || "" });
    if (!fmt) fmt = await sniffFormat(blob);
    return fmt ? { blob, fmt } : null;
  } catch (_) {
    return null; // unreachable, stalled, or aborted
  } finally {
    clearTimeout(timer);
  }
}

const MENU = {
  parent: "sis_parent",
  keep: "sis_keep",
  jpg: "sis_jpg",
  png: "sis_png",
};

const SITE_PATTERNS = [
  "https://x.com/*",
  "https://twitter.com/*",
  "https://bsky.app/*",
  // Mastodon instances (one generic extractor covers them all)
  "https://pawoo.net/*",
  "https://*.pawoo.net/*",
  "https://www.pixiv.net/*",
  "https://e621.net/*",
  // Direct image URLs (opened in their own tab) - no post DOM here, but the
  // menu should still work; the background derives what it can from the URL.
  "https://cdn.bsky.app/*",
  "https://pbs.twimg.com/*",
  "https://i.pximg.net/*",
  "https://*.e621.net/*",
];

// ---- menu ------------------------------------------------------------------

async function buildMenu() {
  // Named sites always work from SITE_PATTERNS. User-added sites are appended
  // when present; any storage failure leaves the named behavior untouched.
  let patterns = SITE_PATTERNS;
  try {
    const { userSites = [] } = await ext.storage.local.get({ userSites: [] });
    if (userSites.length) {
      const userPats = [];
      for (const d of userSites) {
        userPats.push(`https://${d}/*`, `https://*.${d}/*`);
      }
      patterns = SITE_PATTERNS.concat(userPats);
    }
  } catch (_) {
    /* storage unavailable - named sites still work */
  }
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create({
      id: MENU.parent,
      title: "Download with Socialnamer",
      contexts: ["image", "video"],
      documentUrlPatterns: patterns,
    });
    const child = (id, title) =>
      ext.contextMenus.create({
        id,
        parentId: MENU.parent,
        title,
        contexts: ["image", "video"],
        documentUrlPatterns: patterns,
      });
    child(MENU.keep, "Keep original format");
    child(MENU.jpg, "Force JPG");
    child(MENU.png, "Force PNG");
  });
}

// ---- user-added sites (optional, isolated from the named-site paths) --------
// Named sites inject via the static content_scripts manifest entry and are
// never touched here. This registers content.js only for domains the user
// explicitly added and granted host access to, and re-runs on startup so the
// registration persists. Wrapped so any failure degrades to "user sites don't
// work this session" without affecting the named sites.
async function syncUserSiteScripts() {
  if (!ext.scripting || !ext.scripting.registerContentScripts) return;
  try {
    try {
      await ext.scripting.unregisterContentScripts({ ids: ["sis-user-sites"] });
    } catch (_) {
      /* nothing registered yet */
    }
    const { userSites = [] } = await ext.storage.local.get({ userSites: [] });
    const granted = [];
    for (const d of userSites) {
      // A board and its media host may sit on different subdomains, so both
      // the apex and the wildcard are registered when granted.
      for (const pat of [`https://${d}/*`, `https://*.${d}/*`]) {
        try {
          if (await ext.permissions.contains({ origins: [pat] }))
            granted.push(pat);
        } catch (_) {
          /* skip this one */
        }
      }
    }
    if (granted.length) {
      await ext.scripting.registerContentScripts([
        {
          id: "sis-user-sites",
          matches: granted,
          js: ["content.js"],
          runAt: "document_idle",
          allFrames: true,
        },
      ]);
    }
  } catch (err) {
    console.error("[Socialnamer] user-site script sync failed:", err);
  }
}

// ---- names remembered at right-click ---------------------------------------
// When an image is right-clicked, the content script works out its name and
// sends it here, keyed by the media file's identity. A later save of the same
// file from its own tab uses it without asking the original tab. Kept in
// session storage: in memory, local to this browser, cleared when it closes.
const REMEMBER_MAX = 200;
let rememberChain = Promise.resolve();

// Must match mediaKey in content.js.
function mediaKey(u) {
  try {
    const k = new URL(u).pathname
      .split("/")
      .pop()
      .split("@")[0]
      .replace(/_(?:master|custom|square)1200/, "")
      .replace(/^(?:sample|preview|thumbnail|thumb)[-_]/i, "")
      .replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
    return k.length >= 8 ? k : "";
  } catch (_) {
    return "";
  }
}

function rememberName(key, info) {
  const area = ext.storage && ext.storage.session;
  if (!area || !key || !info || !info.base) return;
  // Serialized so rapid right-clicks don't overwrite each other's entries.
  rememberChain = rememberChain
    .then(async () => {
      const { remembered = {} } = await area.get({ remembered: {} });
      remembered[key] = {
        base: String(info.base),
        urlExt: info.urlExt || "",
        downloadUrl: info.downloadUrl || "",
        downloadUrls: Array.isArray(info.downloadUrls) ? info.downloadUrls : [],
        t: Date.now(),
      };
      const keys = Object.keys(remembered);
      if (keys.length > REMEMBER_MAX) {
        keys
          .sort((a, b) => remembered[a].t - remembered[b].t)
          .slice(0, keys.length - REMEMBER_MAX)
          .forEach((k) => delete remembered[k]);
      }
      await area.set({ remembered });
    })
    .catch(() => {});
}

async function recallName(url) {
  const area = ext.storage && ext.storage.session;
  const key = mediaKey(url);
  if (!area || !key) return null;
  try {
    await rememberChain;
    const { remembered = {} } = await area.get({ remembered: {} });
    return remembered[key] || null;
  } catch (_) {
    return null;
  }
}

// The options page updates storage/permissions, then pings the background to
// re-register scripts and rebuild the menu.
ext.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === "SIS_REMEMBER") {
    if (sender && sender.id === ext.runtime.id) rememberName(msg.key, msg.info);
    return false;
  }
  if (msg && msg.type === "SIS_SITES_CHANGED") {
    syncUserSiteScripts();
    buildMenu();
  }
  return false;
});

ext.runtime.onInstalled.addListener(buildMenu);
ext.runtime.onStartup && ext.runtime.onStartup.addListener(buildMenu);
ext.runtime.onInstalled.addListener(syncUserSiteScripts);

// ---- stale site grants -------------------------------------------------------
// Sites dropped from the manifest in a later version can stay on record as
// granted, because the optional access (any https site, used for sites added
// in settings) still covers them, and they linger in the browser's site access
// list. On install and every update, revoke any granted site the extension no
// longer needs: not built in, and not added by the user. Each site is revoked
// separately so one refusal can't block the rest.
function patternHost(p) {
  const m = String(p).match(/^[a-z*]+:\/\/([^/]+)\//i);
  return m ? m[1].replace(/^\*\./, "").toLowerCase() : "";
}

async function pruneStaleGrants() {
  try {
    const mf = ext.runtime.getManifest();
    const keep = new Set(
      [
        ...(mf.host_permissions || []),
        ...(mf.content_scripts || []).flatMap((c) => c.matches || []),
      ].map(patternHost)
    );
    const { userSites = [] } = await ext.storage.local.get({ userSites: [] });
    for (const d of userSites) keep.add(String(d).toLowerCase());
    const needed = (host) =>
      !host || [...keep].some((k) => host === k || host.endsWith("." + k));
    const { origins = [] } = await ext.permissions.getAll();
    for (const o of origins) {
      if (o === "https://*/*" || o === "<all_urls>") continue;
      if (needed(patternHost(o))) continue;
      try {
        await ext.permissions.remove({ origins: [o] });
      } catch (_) {
        /* not removable (e.g. still required); leave it */
      }
    }
  } catch (err) {
    console.error("[Socialnamer] grant cleanup failed:", err);
  }
}
ext.runtime.onInstalled.addListener(pruneStaleGrants);
ext.runtime.onStartup && ext.runtime.onStartup.addListener(syncUserSiteScripts);

// pximg refuses requests without a pixiv Referer. Downloads set the header
// directly; the background's own sniff and convert fetches cannot, so a
// declarativeNetRequest session rule injects it for that host only.
function installPximgRefererRule() {
  if (!ext.declarativeNetRequest || !ext.declarativeNetRequest.updateSessionRules) return;
  ext.declarativeNetRequest
    .updateSessionRules({
      removeRuleIds: [1],
      addRules: [
        {
          id: 1,
          priority: 1,
          condition: {
            requestDomains: ["i.pximg.net"],
            resourceTypes: ["xmlhttprequest", "image", "other"],
          },
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Referer", operation: "set", value: "https://www.pixiv.net/" },
            ],
          },
        },
      ],
    })
    .catch(() => {});
}
ext.runtime.onInstalled.addListener(installPximgRefererRule);
ext.runtime.onStartup && ext.runtime.onStartup.addListener(installPximgRefererRule);

// ---- click -----------------------------------------------------------------

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (![MENU.keep, MENU.jpg, MENU.png].includes(info.menuItemId)) return;
  let srcUrl = info.srcUrl;
  if (!srcUrl || !tab) return;

  // Some players hand the element a page-scoped blob: URL or a streaming
  // playlist rather than a file. Neither can be fetched or downloaded from
  // here; the content script is asked for a real file URL below, and if it
  // has none there is nothing this extension can save.
  const unsaveable = (u) =>
    /^blob:/i.test(u) || /^data:/i.test(u) || /\.(m3u8|mpd)(\?|$)/i.test(u);

  // Smart filename base from the content script (no extension yet).
  let base = "image";
  let urlExt = "jpg";
  let gotSmart = false;
  let downloadCandidates = [];
  try {
    const resp = await withTimeout(
      ext.tabs.sendMessage(
        tab.id,
        { type: "SIS_EXTRACT", srcUrl },
        info.frameId != null ? { frameId: info.frameId } : undefined
      ),
      ACTIVE_TAB_MS
    );
    if (resp && resp.ok) {
      base = resp.base || base;
      urlExt = resp.urlExt || urlExt;
      // Extractor may know a better rendition of the same file, e.g.
      // Mastodon's /original/ next to the /small/ thumb that was clicked.
      if (resp.downloadUrl) srcUrl = resp.downloadUrl;
      if (resp.downloadUrls && resp.downloadUrls.length) downloadCandidates = resp.downloadUrls;
      gotSmart = true;
    }
  } catch (_) {
    base = basenameFromUrl(srcUrl) || base;
    urlExt = extFromUrl(srcUrl) || urlExt;
  }

  // Direct media URLs (image opened in its own tab): the page has no post
  // DOM, but the tab the user came from usually still does. Ask the content
  // scripts in open supported-site tabs to locate this image by its
  // rendition-stable basename and extract from the post there.
  // A name worked out when this image was right-clicked in its original tab.
  if (!gotSmart) {
    const r = await recallName(srcUrl);
    if (r) {
      base = r.base || base;
      urlExt = r.urlExt || urlExt;
      if (r.downloadUrl) srcUrl = r.downloadUrl;
      if (r.downloadUrls && r.downloadUrls.length) downloadCandidates = r.downloadUrls;
      gotSmart = true;
    }
  }

  if (!gotSmart) {
    const found = await findInOpenTabs(srcUrl);
    if (found) {
      base = found.base || base;
      urlExt = found.urlExt || urlExt;
      if (found.downloadUrl) srcUrl = found.downloadUrl;
      gotSmart = true;
    }
  }

  // Direct gallery file URLs: the file hash in the path keys the site's
  // public post lookup, recovering the post's typed tags with no tab open.
  if (!gotSmart) {
    const g = await resolveGalleryByHash(srcUrl);
    if (g) {
      base = g;
      gotSmart = true;
    }
  }

  // Direct pximg URLs: the artwork id in the path keys pixiv's public JSON
  // endpoint, which returns artist, title, and tags. Used only when nothing
  // else produced a name.
  if (!gotSmart) {
    const px = await resolvePixivArtwork(srcUrl);
    if (px) {
      base = px;
      gotSmart = true;
    }
  }

  // Direct cdn.bsky.app URLs (image opened in its own tab): no post DOM, but
  // the URL carries the author DID and blob CID. Find the post via the public
  // AppView API to recover author, text, tags, and alt; fall back to just the
  // author profile, then to the CID string.
  if (!gotSmart) {
    const ids = parseBskyCdnUrl(srcUrl);
    if (ids) {
      const post = (await bskyPostFromCid(ids.did, ids.cid)) || (await bskyProfile(ids.did));
      if (post) {
        const b = bgBskyBase(post);
        if (b) base = b;
      }
    }
  }

  // If the only URL we have is a stream or page-scoped blob, there is no file
  // to save. Stop here rather than handing the download a URL that would fail
  // or produce a junk file.
  if (unsaveable(srcUrl)) {
    console.warn(
      "[Socialnamer] this media is streamed rather than served as a file, so it cannot be saved."
    );
    return;
  }

  // Fetch the bytes once so we can sniff the REAL format (and convert if
  // asked). Candidates from the extractor are better renditions of the same
  // file (e.g. pixiv originals with unknown extension); first success wins.
  // A response is only accepted if its bytes sniff as a real image - this
  // rejects HTML error pages some hosts return with a 200 status, which would
  // otherwise be saved as an .htm file.
  let blob = null;
  let served = urlExt;
  const started = Date.now();
  const original = srcUrl;
  for (const cand of [...downloadCandidates, original]) {
    // Alternate renditions share a time budget; the clicked URL is always tried.
    if (cand !== original && Date.now() - started > CANDIDATE_BUDGET_MS) continue;
    const got = await fetchMedia(cand);
    if (!got) continue; // unreachable, stalled, or not media - try the next
    blob = got.blob;
    served = got.fmt;
    srcUrl = cand;
    break;
  }

  // Decide target format from the chosen menu item.
  let target;
  if (info.menuItemId === MENU.png) target = "png";
  else if (info.menuItemId === MENU.jpg) target = "jpg";
  else target = served; // keep original

  // Video is never re-encoded: the image converter would turn it into a single
  // frame or garbage, so a format choice on a video means "keep the file".
  if (isVideoFormat(served)) target = served;

  const canConvert =
    !!blob &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap === "function";
  const wantConvert = (target === "png" || target === "jpg") && target !== served;

  try {
    if (canConvert && wantConvert) {
      await saveConverted(blob, target, `${base}.${target}`, srcUrl);
    } else if (blob) {
      // Save the exact image bytes we already fetched and verified. This
      // guarantees an image with the sniffed extension and never re-requests
      // a URL that might resolve to HTML (the cause of stray .htm saves).
      await saveBlob(blob, `${base}.${served}`, srcUrl);
    } else {
      // Nothing could be read/verified (e.g. the fetch was blocked). Fall
      // back to downloading the URL directly, forcing the Referer that the
      // pixiv image host requires.
      const opts = { url: srcUrl, filename: `${base}.${served}`, saveAs: true };
      if (/pximg\.net/.test(srcUrl)) {
        opts.headers = [{ name: "Referer", value: "https://www.pixiv.net/" }];
      }
      await ext.downloads.download(opts);
    }
  } catch (err) {
    console.error("[Socialnamer] save failed:", err);
    try {
      await ext.downloads.download({ url: srcUrl, saveAs: true });
    } catch (_) {}
  }
});

// ---- conversion ------------------------------------------------------------

// Save already-fetched image bytes via a blob URL (Firefox event page) or a
// data URL (Chrome service worker, which has no URL.createObjectURL). Falls
// back to a direct URL download only if handing over the bytes fails.
async function saveBlob(blob, filename, fallbackUrl) {
  try {
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const blobUrl = URL.createObjectURL(blob);
      try {
        await ext.downloads.download({ url: blobUrl, filename, saveAs: true });
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }
    } else {
      const dataUrl = await blobToDataURL(blob);
      await ext.downloads.download({ url: dataUrl, filename, saveAs: true });
    }
  } catch (err) {
    console.error("[Socialnamer] blob save failed, using URL:", err);
    const opts = { url: fallbackUrl, filename, saveAs: true };
    if (/pximg\.net/.test(fallbackUrl)) {
      opts.headers = [{ name: "Referer", value: "https://www.pixiv.net/" }];
    }
    await ext.downloads.download(opts);
  }
}

async function saveConverted(blob, fmt, filename, srcFallbackUrl) {
  try {
    // JPEG is a lossy format by design, so a format change into it always
    // re-encodes. Default to the encoder's maximum quality; users who prefer
    // smaller files can lower it in settings. (Same-format saves never reach
    // this function, so an existing JPEG is never recompressed.)
    let quality = 1.0;
    try {
      const s = await ext.storage.local.get({ jpgQuality: 1.0 });
      const q = Number(s.jpgQuality);
      if (q > 0 && q <= 1) quality = q;
    } catch (_) {
      /* keep the maximum-quality default */
    }
    const bmp = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext("2d");
    if (fmt === "jpg") {
      // JPEG has no alpha; flatten transparency onto white instead of black.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bmp, 0, 0);
    const mime = fmt === "png" ? "image/png" : "image/jpeg";
    const out = await canvas.convertToBlob(
      fmt === "png" ? { type: mime } : { type: mime, quality }
    );
    // Firefox's event-page background has URL.createObjectURL; blob URLs are
    // more robust than large base64 data URLs. Chrome's service worker lacks
    // it, so fall back to a data URL there.
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const blobUrl = URL.createObjectURL(out);
      try {
        await ext.downloads.download({ url: blobUrl, filename, saveAs: true });
      } finally {
        // Revoke after a grace period so the download can start reading.
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }
    } else {
      const dataUrl = await blobToDataURL(out);
      await ext.downloads.download({ url: dataUrl, filename, saveAs: true });
    }
  } catch (err) {
    console.error("[Socialnamer] convert failed, saving original:", err);
    await ext.downloads.download({ url: srcFallbackUrl, saveAs: true });
  }
}

// ---- helpers ---------------------------------------------------------------

// Ask content scripts in open supported-site tabs to locate an image by URL
// (rendition-tolerant basename matching happens on their side) and return the
// extracted naming info. Works without the "tabs" permission because
// tabs.query with url filters is granted by our existing host permissions.
// Page hosts whose open tabs may still hold the post for a directly-opened
// image. Built-in sites plus whatever the user added.
const PAGE_TAB_PATTERNS = [
  "https://x.com/*",
  "https://twitter.com/*",
  "https://bsky.app/*",
  "https://pawoo.net/*",
  "https://www.pixiv.net/*",
  "https://e621.net/*",
];

// Gallery site domains (built-in). Their file hosts are subdomains, so a
// direct file URL can be traced back to the site it belongs to.
const GALLERY_HOSTS = ["e621.net"];

async function findInOpenTabs(srcUrl) {
  const pageUrls = [...PAGE_TAB_PATTERNS];
  try {
    const { userSites = [] } = await ext.storage.local.get({ userSites: [] });
    for (const d of userSites) pageUrls.push(`https://${d}/*`, `https://*.${d}/*`);
  } catch (_) {
    /* storage unavailable - built-in patterns still apply */
  }
  let tabs = [];
  try {
    tabs = await ext.tabs.query({ url: pageUrls });
  } catch (_) {
    return null;
  }
  // Skip tabs that cannot answer. A discarded tab has no content script, and a
  // frozen (sleeping) tab holds the message until it wakes, which can take
  // many minutes. Ask the most recently used tabs all at once, each with a
  // short reply limit; the first real answer wins.
  tabs = tabs
    .filter((t) => !t.discarded && t.frozen !== true && t.status !== "unloaded")
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
    .slice(0, 25);
  if (!tabs.length) return null;
  const asks = tabs.map((t) =>
    withTimeout(
      ext.tabs.sendMessage(t.id, { type: "SIS_EXTRACT", srcUrl, byUrlOnly: true }),
      TAB_REPLY_MS
    ).then((resp) => {
      // Only accept a name built from post data. A tab that merely returns
      // the fallback hash must not end the search, or the hash lookup that
      // follows never gets a chance.
      if (resp && resp.ok && resp.base && resp.smart !== false) return resp;
      throw new Error("no match");
    })
  );
  try {
    return await Promise.any(asks);
  } catch (_) {
    return null; // no tab had it, or none answered in time
  }
}

// Resolve the site a direct file URL belongs to, including user-added ones.
async function galleryBaseForHost(host) {
  const bases = [...GALLERY_HOSTS];
  try {
    const { userSites = [] } = await ext.storage.local.get({ userSites: [] });
    bases.push(...userSites);
  } catch (_) {
    /* built-in list only */
  }
  return bases.find((d) => host === d || host.endsWith("." + d)) || null;
}

// Gallery file URLs embed the file's content hash. The site's public post
// lookup turns that hash back into the post, so a directly-opened image can be
// named from its typed tags even with no tab open - the same idea as the
// artwork-id lookup used for another supported site.
async function resolveGalleryByHash(srcUrl) {
  let host = "";
  let hash = "";
  try {
    const u = new URL(srcUrl);
    host = u.hostname;
    const m = u.pathname.match(/([0-9a-f]{32})\.\w+$/i);
    if (!m) return null;
    hash = m[1];
  } catch (_) {
    return null;
  }
  const site = await galleryBaseForHost(host);
  if (!site) return null;
  try {
    // mode=extended asks for categorized tags where the default is a flat
    // list; software without that parameter ignores it.
    const r = await fetch(`https://${site}/posts.json?tags=md5:${hash}&mode=extended`, {
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(META_MS),
    });
    if (!r.ok) return null;
    const j = await r.json();
    // Search responses come back as a bare array, or wrapped under posts/post.
    const post =
      (Array.isArray(j) && j[0]) ||
      (j && j.posts && j.posts[0]) ||
      (j && j.post) ||
      null;
    if (!post) return null;
    const t = bgBooruTags(post);
    const take = (a, n) => (Array.isArray(a) ? a.slice(0, n) : []);
    const parts = [
      ...take(t.artist, 3),
      ...take(t.copyright, 2),
      ...take(t.character, 3),
      ...take(t.species, 3),
    ]
      .filter((x) => x && x !== "conditional_dnp")
      .map(bgToken)
      .filter(Boolean);
    if (!parts.length) return null;
    return parts.join("_").replace(/_+/g, "_").slice(0, 180);
  } catch (_) {
    return null;
  }
}

// Booru post metadata comes in two common JSON shapes; read both. See the
// matching helper in content.js.
function bgBooruTags(post) {
  const cats = ["artist", "copyright", "character", "species"];
  const out = {};
  for (const k of cats) out[k] = [];
  if (!post) return out;
  const t = post.tags;
  const categorized = t && typeof t === "object" && !Array.isArray(t);
  for (const k of cats) {
    if (categorized && Array.isArray(t[k]) && t[k].length) {
      out[k] = t[k].slice();
      continue;
    }
    const s = post["tag_string_" + k];
    if (typeof s === "string" && s.trim()) out[k] = s.trim().split(/\s+/);
  }
  return out;
}

// -- pixiv public artwork endpoint (read-only) --
// From a direct pximg URL, recover artist, title, and tags via the artwork
// id in the path. The request carries no user data beyond browser cookies
// for pixiv itself, which the user's own page visits already send.
async function resolvePixivArtwork(srcUrl) {
  const m = String(srcUrl).match(/pximg\.net\/.*\/(\d+)_p(\d+)/);
  if (!m) return null;
  const [, artId, page] = m;
  try {
    const r = await fetch(`https://www.pixiv.net/ajax/illust/${artId}`, {
      signal: AbortSignal.timeout(META_MS),
      credentials: "include",
    });
    if (!r.ok) return null;
    const j = await r.json();
    const b = j && j.body;
    if (!b) return null;
    // Artist, title, and the first line of the description only - matching the
    // on-page naming. The large tag list is intentionally left out.
    const descLine = bgFirstLine(b.description || b.illustComment || "");
    const parts = [b.userName, b.title || b.illustTitle, descLine]
      .map(bgToken)
      .filter(Boolean);
    if (!parts.length) return null;
    let out = parts.join("_").replace(/_+/g, "_").slice(0, 180);
    const count = Number(b.pageCount || 0);
    if (count > 1) out += String(Number(page) + 1).padStart(2, "0");
    return out;
  } catch (_) {
    return null;
  }
}

// Description first line (background copy of the content-script helper): honor
// line breaks, strip markup/entities, stop at the first link.
function bgFirstLine(html) {
  if (!html) return "";
  const text = String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
  const line = text.split("\n").map((s) => s.trim()).find(Boolean) || "";
  let out = line.split(/https?:\/\//)[0];
  out = out.replace(/[#\uFF03]\S+/g, "").replace(/@\S+/g, "");
  return out.trim().slice(0, 60);
}

// -- Bluesky public AppView API (unauthenticated, read-only) --
// For a direct cdn.bsky.app image URL there is no post DOM at all, but the
// URL carries the author DID and the image blob CID. The public API lets us
// find the post that embeds that exact blob and recover author, text, tags,
// and alt - the same data the content script reads on bsky.app itself.

const BSKY_API = "https://public.api.bsky.app/xrpc";

function parseBskyCdnUrl(srcUrl) {
  const m = String(srcUrl).match(
    /cdn\.bsky\.app\/img\/[^/]+\/plain\/(did:[^/]+)\/([^/@?#]+)/
  );
  return m ? { did: decodeURIComponent(m[1]), cid: m[2] } : null;
}

// Scan the author's recent media posts for the one embedding this blob CID.
async function bskyPostFromCid(did, cid) {
  try {
    const u =
      `${BSKY_API}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(did)}` +
      `&limit=100&filter=posts_with_media`;
    const r = await fetch(u, { signal: AbortSignal.timeout(META_MS) });
    if (!r.ok) return null;
    const j = await r.json();
    for (const it of j.feed || []) {
      const post = it && it.post;
      if (!post || !post.author || post.author.did !== did) continue; // skip reposts

      let hit = false;
      let alt = "";
      // Record-level blob refs: embed.images[].image.ref.$link === cid
      const imgsOf = (e) =>
        !e ? [] : Array.isArray(e.images) ? e.images : e.media ? imgsOf(e.media) : [];
      for (const im of imgsOf(post.record && post.record.embed)) {
        const link = im && im.image && im.image.ref && im.image.ref["$link"];
        if (link === cid) { hit = true; alt = im.alt || ""; break; }
      }
      // View-level fallback: hydrated embed URLs contain the cid.
      if (!hit) {
        for (const im of imgsOf(post.embed)) {
          if ((im.fullsize || "").includes(cid) || (im.thumb || "").includes(cid)) {
            hit = true; alt = im.alt || ""; break;
          }
        }
      }
      if (hit) {
        return {
          displayName: post.author.displayName || "",
          handle: post.author.handle || "",
          text: (post.record && post.record.text) || "",
          alt,
        };
      }
    }
  } catch (_) {}
  return null;
}

// Author profile (handle + display name) when the post itself can't be found.
async function bskyProfile(did) {
  try {
    const r = await fetch(
      `${BSKY_API}/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`,
      { signal: AbortSignal.timeout(META_MS) }
    );
    if (!r.ok) return null;
    const j = await r.json();
    return { displayName: j.displayName || "", handle: j.handle || "", text: "", alt: "" };
  } catch (_) {
    return null;
  }
}

// -- filename assembly for the API path (mirrors the content-script policy) --

const BG_STOP = new Set([
  "a","an","the","of","in","on","at","with","and","or","to",
  "is","are","was","were","its","it","this","that","there",
]);

function bgToken(s) {
  return (s || "")
    .normalize("NFC")
    .replace(/[@#]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function bgWords(text, max) {
  if (!text) return [];
  return text
    .split(/\s+/)
    .filter((w) => !/^[@#]/.test(w) && !/^https?:\/\//i.test(w))
    .map(bgToken)
    .filter((w) => w.length > 1 && !BG_STOP.has(w.toLowerCase()))
    .slice(0, max);
}

function bgBskyBase(p) {
  const poster = bgToken(p.displayName);
  const handle = bgToken((p.handle || "").replace(/\.bsky\.social$/i, ""));
  const parts = [];
  if (poster) parts.push(poster);
  if (handle && handle.toLowerCase() !== poster.toLowerCase()) parts.push(handle);
  const seen = new Set(parts.map((x) => x.toLowerCase()));
  const text = p.text || "";
  // hashtags first, then caption keywords, then alt keywords - same order
  // and caps as the content script.
  const tags = [...text.matchAll(/#([\p{L}\p{N}_]{1,40})/gu)].map((m) => bgToken(m[1]));
  for (const w of [...tags, ...bgWords(text, 4), ...bgWords(p.alt, 4)]) {
    if (w && w.length > 1 && !seen.has(w.toLowerCase())) {
      parts.push(w);
      seen.add(w.toLowerCase());
    }
  }
  return parts.join("_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 180);
}

// Read the first bytes and identify the real format. Beats trusting the URL,
// which Bluesky mislabels (webp served under "...@jpeg").
async function sniffFormat(blob) {
  const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  if (b.length < 12) return null;
  // RIFF????WEBP
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
  // Matroska/WebM: EBML header
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  // ISO base media (mp4/m4v/mov): "ftyp" at offset 4, brand decides the ext
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    return brand.startsWith("qt") ? "mov" : "mp4";
  }
  return null;
}

// Container formats that must never be run through the image converter.
const VIDEO_FORMATS = new Set(["webm", "mp4", "mov", "m4v", "avi", "mkv"]);
const isVideoFormat = (f) => VIDEO_FORMATS.has(String(f || "").toLowerCase());

function extFromUrl(url) {
  try {
    const u = new URL(url);
    const KNOWN = ["jpg", "jpeg", "png", "webp", "gif",
                   "mp4", "m4v", "mov", "webm", "mkv", "avi"];
    const q = (u.searchParams.get("format") || "").toLowerCase();
    if (q) return q === "jpeg" ? "jpg" : q;
    const at = u.pathname.split("@").pop().toLowerCase();
    if (KNOWN.includes(at)) return at === "jpeg" ? "jpg" : at;
    const ex = u.pathname.split(".").pop().toLowerCase();
    if (KNOWN.includes(ex)) return ex === "jpeg" ? "jpg" : ex;
  } catch (_) {}
  return "jpg";
}

function basenameFromUrl(url) {
  try {
    return (new URL(url).pathname.split("/").pop() || "")
      .split("@")[0]
      .replace(/\.(jpe?g|png|webp|gif)$/i, "")
      .replace(/[\\/:*?"<>|\u0000-\u001f@#]/g, "");
  } catch (_) {
    return "";
  }
}

// arrayBuffer → base64 data URL (service workers have no URL.createObjectURL).
async function blobToDataURL(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}
