/**
 * Nãbēēs Uploader — Cloudflare Worker
 *
 * Serves the SPA via Workers Static Assets and proxies file identifier
 * requests (e.g. /abc123.png) by streaming bytes from Supabase Storage
 * through this Worker — the Supabase URL is never exposed to clients.
 */

const SUPABASE_URL = "https://aqrmhkzrrmpljrtknrpi.supabase.co";
const SUPABASE_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFxcm1oa3pycm1wbGpydGtucnBpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjMzMzAzMzUsImV4cCI6MjA3ODkwNjMzNX0.FsKSaZC_xbp2-gbNY4pslAIOVtEKs3bfjj67J-ZLkdU";

// Reserved app paths — always served as the SPA, never treated as file IDs
const RESERVED = new Set([
  "admin",
  "api-docs",
  "api",
  "favicon.ico",
  "robots.txt",
  "logo.png",
  "placeholder.svg",
  "uploader-logo.png",
  "manifest.json",
  "sitemap.xml",
]);

const MEDIA_EXT = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico",
  "mp4", "webm", "mov", "ogv",
  "mp3", "wav", "ogg", "flac", "m4a", "aac",
]);

function getContentType(filename) {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const map = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
    gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
    flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac",
    pdf: "application/pdf", json: "application/json", txt: "text/plain",
    zip: "application/zip",
  };
  return map[ext] || "application/octet-stream";
}

async function lookupUpload(identifier) {
  const cleanId = identifier.replace(/\.[^.]+$/, "");
  const tries = [
    ["short_id", cleanId],
    ["custom_name", cleanId],
    ["short_id", identifier],
    ["custom_name", identifier],
  ];

  for (const [col, val] of tries) {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/uploads?${col}=eq.${encodeURIComponent(val)}&select=*&limit=1`,
      { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${SUPABASE_ANON}` } }
    );
    if (!r.ok) continue;
    const arr = await r.json();
    if (arr[0]) return arr[0];
  }
  return null;
}

async function incrementDownloadCount(row) {
  // Fire-and-forget; ignore failures
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/uploads?id=eq.${row.id}`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_ANON,
        Authorization: `Bearer ${SUPABASE_ANON}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ download_count: (row.download_count || 0) + 1 }),
    });
  } catch (_) {}
}

async function serveFile(request, identifier, ctx) {
  // Edge cache lookup
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached && !request.headers.get("range")) return cached;

  const row = await lookupUpload(identifier);
  if (!row) {
    return new Response("File not found", { status: 404 });
  }
  if (row.expire_at && new Date(row.expire_at) < new Date()) {
    return new Response("This file has expired", { status: 410 });
  }

  // Fetch the file from Supabase Storage (server-to-server, never seen by client)
  const upstreamHeaders = {};
  const range = request.headers.get("range");
  if (range) upstreamHeaders["Range"] = range;

  const fileRes = await fetch(
    `${SUPABASE_URL}/storage/v1/object/public/uploads/${row.storage_path}`,
    { headers: upstreamHeaders }
  );

  if (!fileRes.ok && fileRes.status !== 206) {
    return new Response("Upstream error", { status: 502 });
  }

  const ext = row.file_name.split(".").pop()?.toLowerCase() || "";
  const isMedia = MEDIA_EXT.has(ext);
  const downloadName = row.custom_name
    ? (row.custom_name.includes(".") ? row.custom_name : `${row.custom_name}.${ext}`)
    : row.file_name;

  const headers = new Headers();
  headers.set("Content-Type", fileRes.headers.get("Content-Type") || getContentType(row.file_name));
  const len = fileRes.headers.get("Content-Length");
  if (len) headers.set("Content-Length", len);
  const acceptRanges = fileRes.headers.get("Accept-Ranges");
  if (acceptRanges) headers.set("Accept-Ranges", acceptRanges);
  const contentRange = fileRes.headers.get("Content-Range");
  if (contentRange) headers.set("Content-Range", contentRange);

  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");

  if (!isMedia) {
    headers.set("Content-Disposition", `attachment; filename="${downloadName}"`);
  } else {
    headers.set("Content-Disposition", `inline; filename="${downloadName}"`);
  }

  const response = new Response(fileRes.body, { status: fileRes.status, headers });

  // Cache full responses only (not partial 206)
  if (response.status === 200) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  ctx.waitUntil(incrementDownloadCount(row));

  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // Single-segment paths that aren't reserved app routes → file proxy
    if (segments.length === 1) {
      const seg = segments[0];
      const isReserved = RESERVED.has(seg) || seg.startsWith("_") || seg.startsWith(".");
      // Detect if this looks like a built asset (has known asset extension)
      const looksLikeAsset = /\.(js|css|map|woff2?|ttf|otf)$/i.test(seg);

      if (!isReserved && !looksLikeAsset) {
        return serveFile(request, seg, ctx);
      }
    }

    // Everything else → static assets (SPA). The assets binding handles
    // hashed JS/CSS, the favicon, etc., and falls back to index.html for
    // unknown paths thanks to `not_found_handling = "single-page-application"`.
    return env.ASSETS.fetch(request);
  },
};
