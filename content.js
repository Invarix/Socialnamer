/* =============================================================================
 * extractors.js  -  content-script world
 *
 * One extractor per site family. Given the right-clicked <img>, returns the
 * pieces of a filename: poster name, @handle, artist shout-outs, hashtags, plus
 * a fallback (the site's random string) and the file extension to keep.
 *
 * The DOM selectors are the fragile part - X and Bluesky ship obfuscated,
 * shifting markup, so we lean on data-testid / href shapes and fail soft
 * (omit a field rather than throw). This file is where you patch when a site
 * reshuffles its layout. Add a site by inserting an extractor before GENERIC.
 * ========================================================================== */

(function () {
  "use strict";

  const MENTION_RE = /@([A-Za-z0-9_]{1,30})/g;

  // User-added gallery domains (from the options page). Cached here so the
  // gallery extractor's test() stays synchronous; refreshed on change. Empty
  // and inert unless the user has added sites, so named sites are unaffected.
  let galleryUserSites = [];
  try {
    const _api = globalThis.browser ?? globalThis.chrome;
    _api.storage.local.get({ userSites: [] }, (r) => {
      galleryUserSites = (r && r.userSites) || [];
    });
    _api.storage.onChanged.addListener((c, area) => {
      if (area === "local" && c.userSites) {
        galleryUserSites = c.userSites.newValue || [];
      }
    });
  } catch (_) {
    /* storage unavailable - user sites simply won't match */
  }
  const HASHTAG_RE = /#([\p{L}\p{N}_]{1,40})/gu;
  const CREDIT_HINT_RE =
    /\b(art(?:work)?\s*(?:by|:)|by|cr(?:edit)?s?\s*:?|source|src|via|drawn by|illust(?:ration)?\s*(?:by|:)|🎨|✒️|🖌️)\b/i;

  const uniq = (a) => [...new Set(a.filter(Boolean))];

  function matchesAll(re, text) {
    if (!text) return [];
    const out = [];
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) out.push(m[1]);
    return out;
  }

  // Artist-ish handles from caption text, credited ones first. No leading @.
  function findArtistHandles(text, posterHandle) {
    if (!text) return [];
    const poster = (posterHandle || "").replace(/^@/, "").toLowerCase();
    const mentions = matchesAll(MENTION_RE, text).filter(
      (h) => h.toLowerCase() !== poster
    );
    const credited = [];
    const re = new RegExp(
      CREDIT_HINT_RE.source + "[^@#]{0,20}@([A-Za-z0-9_]{1,30})",
      "giu"
    );
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1] && m[1].toLowerCase() !== poster) credited.push(m[1]);
    }
    return uniq([...credited, ...mentions]);
  }

  function extFromUrl(url) {
    try {
      const u = new URL(url, location.href);
      const KNOWN = ["jpg", "jpeg", "png", "webp", "gif",
                     "mp4", "m4v", "mov", "webm", "mkv", "avi"];
      const q = (u.searchParams.get("format") || "").toLowerCase();
      if (q) return q === "jpeg" ? "jpg" : q;
      const at = u.pathname.split("@").pop().toLowerCase();
      if (KNOWN.includes(at)) return at === "jpeg" ? "jpg" : at;
      const ext = u.pathname.split(".").pop().toLowerCase();
      if (KNOWN.includes(ext)) return ext === "jpeg" ? "jpg" : ext;
    } catch (_) {}
    return "jpg";
  }

  // Reduce an HTML description to a short, clean first line: honor the
  // author's line breaks, strip markup and entities, and stop at the first
  // link so trailing URLs, mentions, and hashtags don't leak into the name.
  function firstLine(html) {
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

  function basenameFromUrl(url) {
    try {
      const u = new URL(url, location.href);
      return (u.pathname.split("/").pop() || "")
        .split("@")[0]
        .replace(/\.(jpe?g|png|webp|gif)$/i, "");
    } catch (_) {
      return "";
    }
  }

  // Poster-written image description (alt text). Sites stuff placeholder
  // values on undescribed images; those must not leak into filenames.
  const ALT_PLACEHOLDERS = new Set([
    "image", "images", "photo", "picture", "media", "embedded image",
    "embedded video", "video", "gif", "alt text",
  ]);

  function readAlt(img) {
    const alt = (img.getAttribute("alt") || "").trim();
    if (!alt) return "";
    if (ALT_PLACEHOLDERS.has(alt.toLowerCase())) return "";
    if (/^https?:\/\//i.test(alt)) return ""; // some sites mirror the URL
    return alt;
  }

  // ---- X / TWITTER ----------------------------------------------------------
  const X_EXTRACTOR = {
    id: "x",
    test(loc) {
      return /(^|\.)x\.com$/.test(loc.hostname) || /(^|\.)twitter\.com$/.test(loc.hostname);
    },
    extract(img) {
      // URL identity: on /user/status/id pages - including the /photo/N
      // lightbox, where the image is NOT inside an <article> - the handle and
      // status id are in the path. Most reliable source, so read it first.
      const pathMatch = location.pathname.match(
        /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/
      );
      const urlHandle = pathMatch ? pathMatch[1] : "";
      const statusId = pathMatch ? pathMatch[2] : "";

      // Scope: the tweet's article. In the lightbox, closest() fails, so find
      // the side-panel article that links to this exact status id.
      let article = img.closest("article");
      if (!article && statusId) {
        const link = document.querySelector(
          `article a[href*="/status/${statusId}"]`
        );
        article = link ? link.closest("article") : null;
      }
      const scope = article || document;

      let poster = "";
      let handle = "";
      // Only trust User-Name when scoped to the tweet's own article - a
      // document-wide hit in the lightbox could belong to a different tweet.
      const userName = article
        ? article.querySelector('[data-testid="User-Name"]')
        : null;
      if (userName) {
        const handleEl = [...userName.querySelectorAll("span")].find((s) =>
          s.textContent.trim().startsWith("@")
        );
        handle = handleEl ? handleEl.textContent.trim() : "";
        poster = userName.textContent.split("@")[0].trim();
      }
      // URL beats a DOM guess; and it still works when no article was found.
      if (urlHandle && (!handle || !article)) handle = "@" + urlHandle;
      if (!handle) {
        const a = scope.querySelector('a[role="link"][href^="/"]');
        const seg = a && a.getAttribute("href").split("/").filter(Boolean)[0];
        if (seg && !["i", "home", "search", "explore"].includes(seg)) handle = "@" + seg;
      }

      const textEl = article
        ? article.querySelector('[data-testid="tweetText"]')
        : null;
      const caption = textEl ? textEl.textContent : "";

      const src = img.currentSrc || img.src || "";
      const idMatch = src.match(/\/media\/([A-Za-z0-9_-]+)/);
      const mediaId = idMatch ? idMatch[1] : "";

      // Position of this image within the post (1-based) and total count,
      // for numbering multi-image posts. DOM order = display order.
      let imageIndex = 0;
      let imageCount = 0;
      const mediaImgs = article
        ? [...article.querySelectorAll('img[src*="/media/"]')]
        : [];
      if (mediaImgs.length) {
        imageCount = mediaImgs.length;
        let i = mediaImgs.indexOf(img);
        // Lightbox image isn't inside the article - match by media id.
        if (i < 0 && mediaId)
          i = mediaImgs.findIndex((el) => (el.src || "").includes(mediaId));
        if (i >= 0) imageIndex = i + 1;
      }
      // Backup: the lightbox URL carries the position (/status/id/photo/N).
      const photoM = location.pathname.match(/\/photo\/(\d+)/);
      if (!imageIndex && photoM) imageIndex = parseInt(photoM[1], 10);
      // Count unknown but position > 1 proves this is a multi-image post.
      if (!imageCount && imageIndex > 1) imageCount = imageIndex;

      return {
        poster,
        handle,
        artists: findArtistHandles(caption, handle).map((h) => "@" + h),
        tags: uniq(matchesAll(HASHTAG_RE, caption)),
        caption,
        alt: readAlt(img),
        imageIndex,
        imageCount,
        fallbackBase: mediaId || basenameFromUrl(src),
        ext: extFromUrl(src),
      };
    },
  };

  // ---- BLUESKY --------------------------------------------------------------
  const BLUESKY_EXTRACTOR = {
    id: "bluesky",
    test(loc) {
      return /(^|\.)bsky\.app$/.test(loc.hostname);
    },
    extract(img) {
      const src = img.currentSrc || img.src || "";
      // CID is the segment after the DID. The @ext suffix is OPTIONAL - the
      // lightbox fullsize URL omits it (".../plain/<did>/<cid>", no "@jpeg").
      const cidMatch = src.match(/\/plain\/[^/]+\/([^/@?#]+)/);
      const cid = cidMatch ? cidMatch[1] : "";

      // URL identity: post pages (and the lightbox over them) keep the path
      // /profile/<handle>/post/<rkey>.
      const pm = location.pathname.match(/^\/profile\/([^/]+)\/post\//);
      const urlHandle = pm ? decodeURIComponent(pm[1]) : "";

      // Feed and thread items embed the author handle in their testid:
      //   data-testid="feedItem-by-<handle>" / "postThreadItem-by-<handle>"
      const ITEM_SEL =
        '[data-testid^="feedItem-by-"], [data-testid^="postThreadItem-by-"]';
      let item = img.closest(ITEM_SEL);

      // Lightbox opened FROM THE FEED: the expanded image is rendered in a
      // portal at the document root and the URL stays "/", so neither
      // closest() nor the URL knows the author. But the feed thumbnail of the
      // same image shares the blob CID (feed_thumbnail vs feed_fullsize, same
      // <did>/<cid>) - find that thumbnail and use ITS post container.
      if (!item && cid) {
        for (const other of document.images) {
          if (other !== img && other.src && other.src.includes(cid)) {
            item = other.closest(ITEM_SEL);
            if (item) break;
          }
        }
      }

      let rawHandle = "";
      if (item) {
        const m = (item.getAttribute("data-testid") || "").match(/-by-(.+)$/);
        if (m) rawHandle = m[1];
      }
      if (!rawHandle) rawHandle = urlHandle;

      // Scope for name/caption: the item, else the matching thread post that
      // is still in the DOM underneath the lightbox.
      let scope = item;
      if (!scope && rawHandle) {
        scope =
          document.querySelector(
            `[data-testid="postThreadItem-by-${CSS.escape(rawHandle)}"]`
          ) || null;
      }

      // Display name: a profile link with real text (not the avatar, not the
      // left-nav "Profile" button, not a bare @handle).
      let poster = "";
      const linkPool = scope
        ? scope.querySelectorAll('a[href^="/profile/"]')
        : rawHandle
          ? document.querySelectorAll(
              `a[href^="/profile/${CSS.escape(rawHandle)}"]`
            )
          : [];
      for (const a of linkPool) {
        const t = (a.textContent || "").trim();
        if (t && t !== "Profile" && !t.startsWith("@")) {
          poster = t;
          break;
        }
      }
      // Some layouts glue the handle onto the name text; strip it.
      poster = poster.replace(/@[\w.:-]+$/, "").trim();

      const handle = rawHandle
        ? "@" + rawHandle.replace(/\.bsky\.social$/i, "")
        : "";

      const textEl = scope
        ? scope.querySelector('[data-testid="postText"]')
        : null;
      const caption = textEl ? textEl.textContent : "";

      // Position within the post for multi-image numbering. The clicked img
      // may be the lightbox copy, so match by CID against the item's images.
      let imageIndex = 0;
      let imageCount = 0;
      const postImgs = item
        ? [...item.querySelectorAll('img[src*="/img/feed_"]')]
        : [];
      if (postImgs.length) {
        imageCount = postImgs.length;
        let i = postImgs.indexOf(img);
        if (i < 0 && cid)
          i = postImgs.findIndex((el) => (el.src || "").includes(cid));
        if (i >= 0) imageIndex = i + 1;
      }

      return {
        poster,
        handle,
        artists: findArtistHandles(caption, handle).map((h) => "@" + h),
        tags: uniq(matchesAll(HASHTAG_RE, caption)),
        caption,
        alt: readAlt(img),
        imageIndex,
        imageCount,
        fallbackBase: cid || basenameFromUrl(src),
        ext: extFromUrl(src),
      };
    },
  };

  // ---- MASTODON ----------------------------------------------------------------
  // One extractor covers every Mastodon server: the built-in list below, plus
  // any site added in settings whose page is a Mastodon web app. Current
  // Mastodon builds its post markup with hashed class names, so the post is
  // read from the server's own public status API, keyed by the post id. The
  // page itself is read only when the API can't be used, through the stable
  // data attributes of current markup and the class names of older versions.
  const MASTODON_INSTANCES = ["pawoo.net"];

  // Every Mastodon web page mounts the app on #mastodon and embeds its initial
  // state, so an added site is recognized without a per-site list.
  function isMastodonPage() {
    return !!(
      document.getElementById("mastodon") ||
      document.getElementById("initial-state")
    );
  }

  const hostIn = (h, list) => list.some((d) => h === d || h.endsWith("." + d));

  // A media file's identity: its filename without extension. Mastodon keeps
  // the same filename across the small and original renditions.
  const fileKey = (u) => (basenameFromUrl(u) || "").replace(/\.\w+$/, "");

  // Every URL that identifies this image: what it shows, its srcset entries,
  // and the link around it, which points at the full-size file.
  function mediaUrls(el) {
    const out = [el.currentSrc, el.src];
    const ss = el.getAttribute && el.getAttribute("srcset");
    if (ss) for (const part of ss.split(",")) out.push(part.trim().split(/\s+/)[0]);
    const a = el.closest && el.closest("a[href]");
    if (a) out.push(a.href);
    return out.filter((u) => /^https?:/i.test(u || ""));
  }

  // Post id: current markup puts it on <article data-id>, older markup on the
  // status wrapper; a status page carries it in the URL.
  function statusIdOf(el) {
    const holder = el && el.closest && el.closest("[data-id]");
    const id = holder ? holder.getAttribute("data-id") : "";
    return /^\d+$/.test(id || "") ? id : "";
  }

  function htmlText(html) {
    if (!html) return "";
    try {
      const marked = String(html)
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n");
      // DOMParser documents are inert: no scripts run and nothing loads.
      return new DOMParser().parseFromString(marked, "text/html").body.textContent || "";
    } catch (_) {
      return "";
    }
  }

  async function fetchStatus(id) {
    try {
      const r = await fetch(`${location.origin}/api/v1/statuses/${id}`, {
        credentials: "include",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j && (j.reblog || j);
    } catch (_) {
      return null; // API off for anonymous readers, or unreachable
    }
  }

  function fromStatusApi(s, keys, img) {
    const acct = (s.account && (s.account.acct || s.account.username)) || "";
    const poster = (s.account && (s.account.display_name || s.account.username)) || "";
    const handle = acct ? "@" + acct.split("@")[0] : "";
    const caption = htmlText(s.content);
    const media = Array.isArray(s.media_attachments) ? s.media_attachments : [];
    // Only an attachment whose file matches the clicked image counts; an
    // avatar or emoji in the same post must not pull in the post's media.
    const i = media.findIndex((m) =>
      [m.url, m.preview_url, m.remote_url].some((u) => u && keys.has(fileKey(u)))
    );
    const att = i >= 0 ? media[i] : null;
    const src = img.currentSrc || img.src || "";
    const downloadUrl = att ? att.url || att.remote_url || "" : "";
    return {
      poster,
      handle,
      artists: findArtistHandles(caption, handle).map((h) => "@" + h),
      tags: uniq((s.tags || []).map((t) => t && t.name).filter(Boolean)),
      caption,
      alt: (att && att.description) || readAlt(img),
      imageIndex: att && media.length > 1 ? i + 1 : 0,
      imageCount: att ? media.length : 0,
      downloadUrl,
      fallbackBase: fileKey(downloadUrl || src),
      ext: extFromUrl(downloadUrl || src),
    };
  }

  function fromPage(img, item) {
    const src = img.currentSrc || img.src || "";
    let poster = "";
    let handle = "";
    let caption = "";
    let imageIndex = 0;
    let imageCount = 0;
    if (item) {
      const nameEl = item.querySelector(".display-name__html");
      if (nameEl) poster = (nameEl.textContent || "").trim();
      // Current markup: the author's handle link is marked; its text is the
      // handle. Older markup: the .display-name__account span.
      const handleLink = [...item.querySelectorAll('a[data-main-account-link="true"]')]
        .find((a) => (a.textContent || "").trim().startsWith("@"));
      const accEl = handleLink || item.querySelector(".display-name__account");
      if (accEl) {
        const acc = (accEl.textContent || "").trim().replace(/^@/, "");
        if (acc) handle = "@" + acc.split("@")[0];
      }
      // Older markup names the text block; current markup only marks it with
      // the post's language.
      const textEl =
        item.querySelector(".status__content") ||
        [...item.querySelectorAll("[lang]")].find((el) => !el.closest("header"));
      caption = textEl ? textEl.textContent || "" : "";
      // Current markup: each image's wrapper carries data-index.
      const wrap = img.closest && img.closest("[data-index]");
      if (wrap) {
        imageCount = item.querySelectorAll("[data-index]").length;
        imageIndex = imageCount > 1 ? Number(wrap.getAttribute("data-index")) + 1 : 0;
      } else {
        const gallery = [...item.querySelectorAll(".media-gallery img")];
        const k = fileKey(src);
        const n = gallery.findIndex((el) => el === img || fileKey(el.src) === k);
        if (gallery.length > 1 && n >= 0) {
          imageCount = gallery.length;
          imageIndex = n + 1;
        }
      }
    }
    if (!handle) {
      const pm = location.pathname.match(/\/@([^/@]+)(?:@[^/]+)?\/\d+/);
      if (pm) handle = "@" + decodeURIComponent(pm[1]);
    }
    // Full-size file: the link around a gallery image, or the swap from the
    // small rendition to the original.
    const link = img.closest && img.closest("a[href]");
    let downloadUrl = "";
    if (link && fileKey(link.href) === fileKey(src)) downloadUrl = link.href;
    else if (/\/small\//.test(src)) downloadUrl = src.replace("/small/", "/original/");
    return {
      poster,
      handle,
      artists: findArtistHandles(caption, handle).map((h) => "@" + h),
      tags: uniq(matchesAll(HASHTAG_RE, caption)),
      caption,
      alt: readAlt(img),
      imageIndex,
      imageCount,
      downloadUrl,
      fallbackBase: fileKey(downloadUrl || src),
      ext: extFromUrl(downloadUrl || src),
    };
  }

  const MASTODON_EXTRACTOR = {
    id: "mastodon",
    test(loc) {
      const h = loc.hostname;
      if (hostIn(h, MASTODON_INSTANCES)) return true;
      return hostIn(h, galleryUserSites) && isMastodonPage();
    },
    // opts.noNetwork: read the page only (used when remembering a name at
    // right-click, which must not make requests).
    async extract(img, opts = {}) {
      const keys = new Set(mediaUrls(img).map(fileKey).filter((k) => k.length >= 6));

      // The post this image belongs to. A lightbox image sits outside the
      // post, so match its file against the images still in the page.
      let item = (img.closest && img.closest("[data-id]")) || null;
      let id = statusIdOf(img);
      if (!id) {
        for (const other of document.querySelectorAll("img, video")) {
          if (other === img) continue;
          if (mediaUrls(other).some((u) => keys.has(fileKey(u)))) {
            const oid = statusIdOf(other);
            if (oid) {
              id = oid;
              item = other.closest("[data-id]");
              break;
            }
          }
        }
      }
      if (!id) id = (location.pathname.match(/\/@[^/]+\/(\d+)/) || [])[1] || "";
      if (!item) item = img.closest(".detailed-status") || img.closest(".status") || null;

      if (id && !opts.noNetwork) {
        const s = await fetchStatus(id);
        if (s) return fromStatusApi(s, keys, img);
      }
      return fromPage(img, item);
    },
  };

  // ---- PIXIV -----------------------------------------------------------------
  // Image URLs carry the artwork id and page index: <id>_p<N> with rendition
  // suffixes like _master1200 or _custom1200 on the non-original copies. The
  // original file lives under /img-original/ with an unknowable extension, so
  // the extractor emits candidate URLs and the background tries them in order.
  const PIXIV_EXTRACTOR = {
    id: "pixiv",
    test(loc) {
      const h = loc.hostname;
      return h === "www.pixiv.net" || h === "pixiv.net" || h.endsWith(".pixiv.net");
    },
    async extract(img) {
      const src = img.currentSrc || img.src || "";

      // Artwork id and zero-based page index from the media URL. This works
      // on both the artwork page and grid thumbnails, so it is the reliable
      // key regardless of which /users/ links happen to be on the page.
      const pm = src.match(
        /\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/(\d+)_p(\d+)/
      );
      let artId = pm ? pm[1] : "";
      const page = pm ? parseInt(pm[2], 10) : 0;
      if (!artId) {
        artId =
          (location.pathname.match(/^\/(?:en\/)?artworks\/(\d+)/) || [])[1] ||
          "";
        if (!artId) {
          const a = img.closest && img.closest('a[href*="/artworks/"]');
          if (a)
            artId =
              (a.getAttribute("href").match(/\/artworks\/(\d+)/) || [])[1] ||
              "";
        }
      }

      // Author, title, and description come from the post's own JSON endpoint,
      // not the DOM. This fixes grabbing the viewer's own profile name on grid
      // pages and lets us take only the title and description (not every tag).
      let poster = "";
      let title = "";
      let descLine = "";
      let pageCount = 0;
      if (artId) {
        try {
          const r = await fetch(`${location.origin}/ajax/illust/${artId}`, {
            credentials: "include",
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) {
            const j = await r.json();
            const b = j && j.body;
            if (b) {
              poster = b.userName || "";
              title = b.title || b.illustTitle || "";
              pageCount = Number(b.pageCount || 0);
              descLine = firstLine(b.description || b.illustComment || "");
            }
          }
        } catch (_) {
          /* endpoint unavailable - falls back to the id-based name below */
        }
      }

      // Rendition candidates: the full-resolution original (png then jpg).
      let downloadUrls = [];
      if (/pximg\.net/.test(src) && !/\/img-original\//.test(src)) {
        const base = src
          .replace(/\/c\/[^/]+\//, "/")
          .replace(/\/(?:img-master|custom-thumb)\//, "/img-original/")
          .replace(/_(?:master|custom|square)1200/, "");
        downloadUrls = [
          base.replace(/\.(?:jpe?g|png)$/i, ".png"),
          base.replace(/\.(?:jpe?g|png)$/i, ".jpg"),
        ];
      }

      const imageIndex = pm ? page + 1 : 0;
      const imageCount = pageCount > 1 ? pageCount : page > 0 ? page + 1 : 0;

      return {
        poster, // real artist from the API
        handle: "",
        artists: [],
        // Title and first description line only. Kept as tag entries so each
        // stays intact (multi-word titles aren't truncated to a word budget),
        // and the large tag list is intentionally omitted.
        tags: [title, descLine].filter(Boolean),
        caption: "",
        alt: "",
        imageIndex,
        imageCount,
        downloadUrls,
        fallbackBase: artId ? `${artId}_p${page}` : basenameFromUrl(src),
        ext: extFromUrl(src),
      };
    },
  };

  // ---- GALLERIES (tag-categorized image boards) ------------------------------
  // These sites expose a per-post JSON endpoint (/posts/<id>.json) whose tags
  // are grouped by category. Filenames are built from the descriptive
  // categories (artist, copyright, character, species) in that order; the
  // "general" bucket is a large alphabetical dump and is omitted, as are meta
  // and lore tags. To support another such site add its domain here, to
  // `matches` (manifest), and to SITE_PATTERNS + host_permissions.
  const GALLERY_INSTANCES = ["e621.net"];

  // Booru software exposes post metadata in two common JSON shapes. Reading
  // only one of them silently yields no tags on the other, which is why some
  // sites fell back to the bare file hash. These helpers normalize both.
  //
  //   Shape A: post.tags = { artist: [...], character: [...], ... }
  //            post.file = { url, ext, md5 }
  //   Shape B: post.tag_string_artist = "a b c" (space separated, per category)
  //            post.file_url / large_file_url / file_ext / md5 (top level)
  //   Shape C: post.tags as Shape A (only when the extended view is
  //            requested; the default view returns a flat, uncategorized
  //            array), post.files.original.url, post.files.meta.{md5,ext}
  const TAG_CATEGORIES = ["artist", "copyright", "character", "species"];

  function booruTags(post) {
    const out = {};
    for (const k of TAG_CATEGORIES) out[k] = [];
    if (!post) return out;
    const t = post.tags;
    const categorized = t && typeof t === "object" && !Array.isArray(t);
    for (const k of TAG_CATEGORIES) {
      if (categorized && Array.isArray(t[k]) && t[k].length) {
        out[k] = t[k].slice();
        continue;
      }
      const s = post["tag_string_" + k];
      if (typeof s === "string" && s.trim()) out[k] = s.trim().split(/\s+/);
    }
    return out;
  }

  function booruFile(post) {
    const f = (post && post.file) || {};
    // Newer format: files.original.url plus files.meta.{md5,ext}.
    const fs = (post && post.files) || {};
    const orig = fs.original || {};
    const meta = fs.meta || {};
    return {
      url:
        f.url || orig.url ||
        (post && (post.file_url || post.large_file_url)) || "",
      ext: f.ext || meta.ext || (post && post.file_ext) || "",
      md5: f.md5 || meta.md5 || (post && post.md5) || "",
    };
  }

  // Rendition prefixes some software prepends to derived copies of a file.
  // Stripping them keeps the fallback name equal to the original's name and
  // lets a derived copy match its original when comparing identities.
  function stripRendition(name) {
    return String(name || "").replace(/^(?:sample|preview|thumbnail|thumb)[-_]/i, "");
  }

  // Tag categories as rendered in the page markup by this booru software.
  // The numeric classes are part of the software, not any one site: 1 artist,
  // 3 copyright, 4 character. 0 (general) and 5 (meta) are deliberately
  // skipped, matching the API path.
  const DOM_TAG_CATEGORIES = { artist: 1, copyright: 3, character: 4 };

  // Fallback used when the post's JSON endpoint is unavailable (older
  // deployments, restricted posts, or a blocked request). Reads the same
  // categories out of the rendered tag list.
  function booruDomTags() {
    const out = { artist: [], copyright: [], character: [], species: [] };
    // Markup that names the category directly (data-category="artist"), with
    // the tag in a URL-encoded data-name attribute.
    for (const li of document.querySelectorAll("li[data-category][data-name]")) {
      const name = li.getAttribute("data-category");
      if (!out[name]) continue;
      let t = li.getAttribute("data-name") || "";
      try {
        t = decodeURIComponent(t.replace(/\+/g, " "));
      } catch (_) {
        /* keep raw */
      }
      t = t.trim().replace(/\s+/g, "_");
      if (t && !out[name].includes(t)) out[name].push(t);
    }
    if (out.artist.length || out.copyright.length || out.character.length ||
        out.species.length) {
      return out;
    }
    // Markup that uses numeric category classes.
    for (const name of Object.keys(DOM_TAG_CATEGORIES)) {
      const n = DOM_TAG_CATEGORIES[name];
      for (const el of document.querySelectorAll(`.tag-type-${n}`)) {
        let t = el.getAttribute("data-tag-name") || "";
        if (!t) {
          const a = el.querySelector("a.search-tag") || el.querySelector("a");
          t = a ? (a.textContent || "").trim().replace(/\s+/g, "_") : "";
        }
        if (t && !out[name].includes(t)) out[name].push(t);
      }
    }
    return out;
  }

  // Derive full-size URLs from a resized/preview URL. This software stores
  // renditions under sibling paths with a prefixed filename, and the original
  // may use a different extension than the resized copy, so several
  // candidates are offered and the first that resolves wins.
  function fullSizeCandidates(src, knownExt) {
    if (!src || !/\/(?:sample|preview|thumbnail|thumbs)[/_-]/i.test(src))
      return [];
    const stems = new Set();
    for (const s of [
      src.replace(/\/(?:sample|preview|thumbnail|thumbs)\//i, "/original/"),
      src.replace(/\/(?:sample|preview|thumbnail|thumbs)\//i, "/"),
    ]) {
      stems.add(s.replace(/\/(?:sample|preview|thumbnail|thumb)[-_]/i, "/"));
    }
    const exts = [];
    if (knownExt) exts.push(knownExt);
    for (const e of ["png", "jpg", "gif", "webm", "mp4", "webp"]) {
      if (!exts.includes(e)) exts.push(e);
    }
    const out = [];
    for (const s of stems) {
      if (s === src) continue;
      for (const e of exts) out.push(s.replace(/\.\w+$/, "." + e));
    }
    return out;
  }

  const GALLERY_EXTRACTOR = {
    id: "gallery",
    test(loc) {
      const h = loc.hostname;
      if (GALLERY_INSTANCES.some((d) => h === d || h.endsWith("." + d)))
        return true;
      // User-added sites route through the gallery extractor too: it tries the
      // booru JSON endpoint and otherwise falls back to filename cleaning.
      return galleryUserSites.some((d) => h === d || h.endsWith("." + d));
    },
    async extract(img) {
      const src = img.currentSrc || img.src || "";
      let fallbackBase = stripRendition(basenameFromUrl(src));
      let ext = extFromUrl(src);

      // Post id from the page URL, or the clicked thumbnail's enclosing link.
      // No page-wide fallback: on an index page that would pick some other
      // post's id and name the file after the wrong post.
      let postId = (location.pathname.match(/\/posts\/(\d+)/) || [])[1] || "";
      if (!postId) {
        const a = img.closest && img.closest('a[href*="/posts/"]');
        if (a)
          postId =
            (a.getAttribute("href").match(/\/posts\/(\d+)/) || [])[1] || "";
      }

      let cats = null;
      let downloadUrl = "";
      if (postId) {
        try {
          // mode=extended asks for categorized tags on software whose
          // default view returns a flat list; others ignore the parameter.
          const r = await fetch(`${location.origin}/posts/${postId}.json?mode=extended`, {
            credentials: "include",
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) {
            const j = await r.json();
            const post = j.post || j;
            const t = booruTags(post);
            if (t.artist.length || t.copyright.length || t.character.length ||
                t.species.length) {
              cats = t;
            }
            const f = booruFile(post);
            if (f.url) downloadUrl = f.url; // always the full-size file
            if (f.ext) ext = f.ext;
            if (f.md5) fallbackBase = f.md5;
          }
        } catch (_) {
          /* API blocked or offline - the DOM fallback below covers it */
        }
      }

      // If the endpoint gave nothing usable, read the rendered tag list.
      if (!cats) {
        const t = booruDomTags();
        if (t.artist.length || t.copyright.length || t.character.length) {
          cats = t;
        }
      }

      const take = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);
      const tags = cats
        ? [
            ...take(cats.artist, 3),
            ...take(cats.copyright, 2),
            ...take(cats.character, 3),
            ...take(cats.species, 3),
          ].filter((x) => x && x !== "conditional_dnp")
        : [];

      // Prefer the full-size file. If the endpoint didn't supply one, derive
      // candidates from the resized URL that was clicked.
      const downloadUrls = downloadUrl ? [] : fullSizeCandidates(src, ext);

      return {
        poster: "",
        handle: "",
        artists: [],
        tags, // ordered category tags become the filename
        caption: "",
        alt: "",
        imageIndex: 0,
        imageCount: 0,
        downloadUrl,
        downloadUrls,
        fallbackBase,
        ext,
      };
    },
  };

  // ---- GENERIC (only reached if matched-site selectors above miss) ----------
  const GENERIC_EXTRACTOR = {
    id: "generic",
    test() {
      return true;
    },
    extract(img) {
      const src = img.currentSrc || img.src || "";
      const fig = img.closest("figure");
      const cap =
        (img.getAttribute("alt") || "").trim() ||
        (fig && fig.querySelector("figcaption")
          ? fig.querySelector("figcaption").textContent.trim()
          : "");
      return {
        poster: "",
        handle: "",
        artists: [],
        tags: uniq(matchesAll(HASHTAG_RE, cap)),
        caption: cap,
        alt: readAlt(img),
        fallbackBase: basenameFromUrl(src),
        ext: extFromUrl(src),
      };
    },
  };

  window.SIS_EXTRACTORS = [X_EXTRACTOR, BLUESKY_EXTRACTOR, MASTODON_EXTRACTOR, PIXIV_EXTRACTOR, GALLERY_EXTRACTOR, GENERIC_EXTRACTOR];
})();

/* =============================================================================
 * content.js  -  content-script world (loaded after extractors.js)
 *
 * Tracks the element under the most recent right-click (the contextMenus API
 * gives us the image URL but not the DOM node), then on request builds the
 * final filename: poster (@handle) - @artist #tags.ext, or the site's random
 * string if nothing useful was found.
 * ========================================================================== */

(function () {
  "use strict";

  const ext = globalThis.browser ?? globalThis.chrome;

  let lastTarget = null;
  document.addEventListener(
    "contextmenu",
    (e) => {
      lastTarget = e.target;
      // Deferred so the menu itself is never delayed.
      setTimeout(rememberCurrent, 0);
    },
    true // capture, so we still see it if the page stops propagation
  );

  // Right-clicking is the one moment this tab is certain to be awake with the
  // post on screen. For sites with no way to recover a name from a bare media
  // URL, work the name out now and hand it to the background. A later save
  // from a new tab ("Open image in new tab") then needs nothing from this tab,
  // which the browser may have throttled or frozen in the background by then.
  // Extractors run here in page-only mode: no network requests.
  const REMEMBER_EXTRACTORS = new Set(["x", "bluesky", "mastodon"]);

  async function rememberCurrent() {
    try {
      const extractor = pickExtractor();
      if (!extractor || !REMEMBER_EXTRACTORS.has(extractor.id)) return;
      const img = resolveImage("", false);
      if (!img) return;
      const key = mediaKey(img.currentSrc || img.src || "");
      if (!key) return;
      const info = await describe(img, extractor, { noNetwork: true });
      if (!info.smart) return;
      ext.runtime.sendMessage({ type: "SIS_REMEMBER", key, info }).catch(() => {});
    } catch (_) {
      /* best effort; a save still works through the other recovery paths */
    }
  }

  const pickExtractor = () =>
    (window.SIS_EXTRACTORS || []).find((x) => x.test(location)) || null;

  // Rendition-tolerant identity key: strips the extension and the suffix or
  // marker forms that differ between copies of the same file, so a thumbnail
  // and a full-size copy of one image compare equal.
  // Identity of a media file for remembering names: the rendition-tolerant
  // basename, ignored when too short to be a real id. Must match mediaKey in
  // background.js.
  function mediaKey(u) {
    const k = basename(u);
    return k && k.length >= 8 ? k : "";
  }

  function basename(u) {
    try {
      return new URL(u, location.href).pathname
        .split("/")
        .pop()
        .split("@")[0]
        .replace(/_(?:master|custom|square)1200/, "")
        .replace(/^(?:sample|preview|thumbnail|thumb)[-_]/i, "")
        .replace(/\.(?:jpe?g|png|webp|gif)$/i, "");
    } catch (_) {
      return "";
    }
  }

  // Longest hash/id-looking token in a URL, used as a looser fallback when
  // hosts store renditions under different path shapes.
  function idToken(u) {
    const m = String(u || "").match(/[A-Za-z0-9_-]{8,}/g);
    if (!m) return "";
    return m.sort((a, b) => b.length - a.length)[0] || "";
  }

  // All saveable media elements on the page, images first so image behavior
  // is unchanged when both could match.
  // Local copy: extFromUrl lives in the extractors scope, not this one.
  function extOf(url) {
    try {
      const KNOWN = ["jpg", "jpeg", "png", "webp", "gif",
                     "mp4", "m4v", "mov", "webm", "mkv", "avi"];
      const p = new URL(url, location.href).pathname.split(".").pop().toLowerCase();
      if (KNOWN.includes(p)) return p === "jpeg" ? "jpg" : p;
    } catch (_) {}
    return "";
  }

  function mediaElements() {
    return [...document.images, ...document.querySelectorAll("video")];
  }

  // A <video> may carry a page-scoped blob: URL while the real file sits on a
  // <source> child. Return a downloadable http(s) URL for an element, if any.
  function mediaFileUrl(el) {
    if (!el) return "";
    const direct = el.currentSrc || el.src || "";
    if (/^https?:/i.test(direct) && !/\.(m3u8|mpd)(\?|$)/i.test(direct))
      return direct;
    if (el.tagName === "VIDEO") {
      for (const s of el.querySelectorAll("source")) {
        const u = s.getAttribute("src") || "";
        if (/^https?:/i.test(u) && !/\.(m3u8|mpd)(\?|$)/i.test(u)) return u;
      }
    }
    return "";
  }

  function resolveImage(srcUrl, byUrlOnly) {
    // byUrlOnly is set for cross-tab recovery queries: this tab was not the
    // one right-clicked, so its lastTarget is stale and must be ignored.
    if (!byUrlOnly && lastTarget) {
      if (lastTarget.tagName === "IMG" || lastTarget.tagName === "VIDEO")
        return lastTarget;
      const inner =
        lastTarget.querySelector && lastTarget.querySelector("img, video");
      if (inner) return inner;
      const up = lastTarget.closest && lastTarget.closest("img, video");
      if (up) return up;
    }
    if (srcUrl) {
      const imgs = mediaElements();
      const exact = imgs.find(
        (i) => i.currentSrc === srcUrl || i.src === srcUrl
      );
      if (exact) return exact;
      // Rendition-tolerant match: Mastodon keeps the same hash filename
      // across small/original, and Bluesky keeps the CID across renditions,
      // so the basename links a direct media URL back to its feed thumbnail.
      const nb = basename(srcUrl);
      if (nb) {
        const byName = imgs.find(
          (i) => basename(i.currentSrc || i.src) === nb
        );
        if (byName) return byName;
      }
      // Looser fallback: match on the longest hash/id token in the URL, which
      // survives hosts that store renditions under different path shapes.
      const tok = idToken(srcUrl);
      if (tok && tok.length >= 8) {
        const byToken = imgs.find((i) =>
          (i.currentSrc || i.src || "").includes(tok)
        );
        if (byToken) return byToken;
      }
    }
    return null;
  }

  // ---- filename assembly ----------------------------------------------------

  // Per-token cleaner. Keeps Unicode letters/numbers so accents survive
  // (Māui stays Māui), drops @ and #, and turns EVERY other character  - 
  // including everything illegal on Windows or Linux (\ / : * ? " < > |, control
  // chars, etc.) - into a single underscore separator.
  function safeToken(s) {
    return (s || "")
      .normalize("NFC")
      .replace(/[@#]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  // Low-information words to skip when condensing alt text into keywords.
  const STOPWORDS = new Set([
    "a", "an", "the", "of", "in", "on", "at", "with", "and", "or", "to",
    "is", "are", "was", "were", "its", "it", "this", "that", "there",
  ]);
  const ALT_MAX_WORDS = 4;
  const CAPTION_MAX_WORDS = 4;

  // Condense free text into filename keywords: skip @mentions, #tags, and
  // links (captured separately), drop stopwords, cap the count.
  // "Character doodle #fanart" → ["Character", "doodle"], tags and stops removed.
  function textKeywords(text, max) {
    if (!text) return [];
    return text
      .split(/\s+/)
      .filter((w) => !/^[@#]/.test(w) && !/^https?:\/\//i.test(w))
      .map(safeToken)
      .filter((w) => w.length > 1 && !STOPWORDS.has(w.toLowerCase()))
      .slice(0, max);
  }

  // Flat underscore format:
  //   poster_handle_artist_tag_captionwords_altwords  (accents kept)
  function buildBase(d) {
    const poster = safeToken(d.poster);
    const handle = safeToken(d.handle);

    const parts = [];
    if (poster) parts.push(poster);
    // Skip the handle when it just repeats the poster name (common on Bluesky).
    if (handle && handle.toLowerCase() !== poster.toLowerCase()) parts.push(handle);
    for (const a of d.artists || []) {
      const t = safeToken(a);
      if (t) parts.push(t);
    }
    for (const t of d.tags || []) {
      const k = safeToken(t);
      if (k) parts.push(k);
    }
    // Post-text keywords, then image-description (alt) keywords, deduped.
    const seen = new Set(parts.map((p) => p.toLowerCase()));
    for (const w of [
      ...textKeywords(d.caption, CAPTION_MAX_WORDS),
      ...textKeywords(d.alt, ALT_MAX_WORDS),
    ]) {
      if (!seen.has(w.toLowerCase())) {
        parts.push(w);
        seen.add(w.toLowerCase());
      }
    }
    return parts.join("_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  }

  // Windows reserved device names - a file named exactly these won't save.
  const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  // Composed name WITHOUT extension. The background script appends the right
  // extension after it decides the output format (it may convert webp→png).
  function baseName(d) {
    let base = buildBase(d);
    const smart = !!base;
    if (!base) base = safeToken(d.fallbackBase); // fall back to the random string
    base = (base || "image").slice(0, 180).replace(/^_+|_+$/g, "") || "image";
    // Multi-image posts get a position suffix (01, 02, …) so each save is
    // distinct. Single-image posts and CDN-string fallbacks stay unsuffixed  - 
    // fallback names are already unique per image.
    if (smart && d.imageCount > 1 && d.imageIndex > 0) {
      base += String(d.imageIndex).padStart(2, "0");
    }
    if (RESERVED.test(base)) base += "_";
    return base;
  }

  // ---- respond to the background script -------------------------------------

  async function describe(img, extractor, opts) {
    // extract may be async (some sources fetch a JSON metadata endpoint).
    const data = await extractor.extract(img, opts || {});
    // For a player whose element carries a blob: URL, hand the background
    // the real file URL (and its extension) instead.
    let downloadUrl = data.downloadUrl || "";
    let urlExt = data.ext;
    if (!downloadUrl) {
      const fileUrl = mediaFileUrl(img);
      const elSrc = img.currentSrc || img.src || "";
      if (fileUrl && fileUrl !== elSrc) {
        downloadUrl = fileUrl;
        urlExt = extOf(fileUrl) || urlExt;
      }
    }
    return {
      // smart: the name came from post data, not the fallback hash. Lets
      // cross-tab recovery keep looking instead of accepting a bare hash.
      smart: !!buildBase(data),
      base: baseName(data),
      urlExt,
      downloadUrl,
      downloadUrls: data.downloadUrls || [],
    };
  }

  ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "SIS_EXTRACT") return false;
    (async () => {
      try {
        const img = resolveImage(msg.srcUrl, !!msg.byUrlOnly);
        const extractor = pickExtractor();
        if (!img || !extractor) {
          sendResponse({ ok: false });
          return;
        }
        sendResponse({ ok: true, ...(await describe(img, extractor)) });
      } catch (err) {
        sendResponse({ ok: false, reason: String(err && err.message) });
      }
    })();
    return true; // async response
  });
})();
