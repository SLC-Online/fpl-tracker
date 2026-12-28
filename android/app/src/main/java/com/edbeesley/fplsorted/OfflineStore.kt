package com.edbeesley.fplsorted

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.time.Instant

/**
 * Every request the page makes goes through here, so the app keeps its own copy of what it
 * needs in the app's private files (Android never clears those to free space; only uninstalling
 * or "Clear storage" does).
 *
 *  - Site code (/_app/immutable/..., hashed so it never changes): stored once, then read locally.
 *  - Data (/api/players, squad, fixtures, fpl-rules) and the My Team page: fetched fresh when
 *    online and stored; offline, or after SLOW_MS with no answer, the stored copy is used. A
 *    stored copy carries x-cached-at (when it was saved), which the page shows.
 *  - Shirts, badges, photos and fonts: stored the first time they're seen.
 *  - The site's own service worker is refused: the app does its job.
 *  - Anything else (admin, imports, other pages' data) goes straight to the network.
 */
class OfflineStore(private val dir: File, private val siteHost: String) {
    init { dir.mkdirs() }

    private val dataApi = Regex("^/api/(squad|players|fixtures|fpl-rules)$")
    private val mediaHosts = setOf("fantasy.premierleague.com", "resources.premierleague.com", "fonts.googleapis.com", "fonts.gstatic.com")
    private val mediaExt = Regex("\\.(png|jpe?g|webp|svg|gif|ico|woff2?|ttf|otf|css)$", RegexOption.IGNORE_CASE)

    private class Stored(val status: Int, val mime: String, val encoding: String?, val cachedAt: String, val body: ByteArray)

    fun handle(req: WebResourceRequest): WebResourceResponse? {
        if (req.method != "GET") return null
        val url = req.url
        val host = url.host ?: return null
        val path = url.path ?: "/"
        if (host == siteHost) {
            return when {
                path == "/service-worker.js" -> plain(404, "")
                path.startsWith("/_app/immutable/") -> cacheFirst(req, url.toString())
                path == "/app-files.json" -> networkFirst(req, url.toString(), stampWhenStored = false, fixturesFallback = false)
                dataApi.matches(path) -> networkFirst(req, url.toString(), stampWhenStored = true, fixturesFallback = path == "/api/fixtures")
                req.isForMainFrame -> page(req, url)
                path.startsWith("/admin") || path.startsWith("/api/") || path.endsWith("__data.json") -> null
                mediaExt.containsMatchIn(path) || path.endsWith(".webmanifest") -> cacheFirst(req, url.toString())
                else -> null
            }
        }
        if (host in mediaHosts || mediaExt.containsMatchIn(path)) return cacheFirst(req, url.toString())
        return null
    }

    // ── main-frame pages ────────────────────────────────────────────────────
    private fun page(req: WebResourceRequest, url: Uri): WebResourceResponse {
        val path = url.path ?: "/"
        val key = "page:$path"
        return try {
            val got = fetch(req, url.toString())
            if (got.status in 200..299 && path == "/my-team") save(key, got)
            respond(got, fromStore = false)
        } catch (e: Exception) {
            if (path == "/my-team") load(key)?.let { return respond(it, fromStore = true) }
                ?: return html(503, "<body style='background:#0c1221;color:#ccc;font-family:sans-serif;padding:24px'>You're offline, and My Team hasn't been saved on this phone yet. Open the app once with a connection.</body>")
            // Other pages need the server; offline they go to My Team.
            html(200, "<script>location.replace('/my-team')</script>")
        }
    }

    // ── strategies ──────────────────────────────────────────────────────────
    private fun cacheFirst(req: WebResourceRequest, url: String): WebResourceResponse? {
        load(url)?.let { return respond(it, fromStore = false) }
        return try {
            val got = fetch(req, url)
            if (got.status in 200..299) save(url, got)
            respond(got, fromStore = false)
        } catch (e: Exception) {
            plain(504, "offline")
        }
    }

    private fun networkFirst(req: WebResourceRequest, url: String, stampWhenStored: Boolean, fixturesFallback: Boolean): WebResourceResponse {
        return try {
            val got = fetch(req, url)
            if (got.status in 200..299) save(url, got)
            respond(got, fromStore = false)
        } catch (e: Exception) {
            var hit = load(url)
            // Fixtures for a different span of weeks: any stored span will do (the page takes what it needs).
            if (hit == null && fixturesFallback) hit = newestWhere { it.contains("/api/fixtures") }
            if (hit != null) respond(hit, fromStore = stampWhenStored)
            else json(503, "{\"error\":\"You are offline and this hasn't been saved on this phone yet.\"}")
        }
    }

    // ── network ─────────────────────────────────────────────────────────────
    private fun fetch(req: WebResourceRequest, url: String): Stored {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = SLOW_MS
        c.readTimeout = SLOW_MS * 2
        c.instanceFollowRedirects = true
        for ((k, v) in req.requestHeaders) {
            if (k.equals("Accept-Encoding", true) || k.equals("Range", true)) continue
            c.setRequestProperty(k, v)
        }
        try {
            val status = c.responseCode
            val body = (if (status >= 400) c.errorStream else c.inputStream)?.use { it.readBytes() } ?: ByteArray(0)
            val (mime, enc) = splitType(c.contentType, url)
            return Stored(status, mime, enc, Instant.now().toString(), body)
        } finally {
            c.disconnect()
        }
    }

    // ── storage ─────────────────────────────────────────────────────────────
    private fun name(key: String): String =
        MessageDigest.getInstance("SHA-1").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }

    @Synchronized
    private fun save(key: String, s: Stored) {
        val n = name(key)
        val body = File(dir, "$n.body"); val meta = File(dir, "$n.json")
        val tb = File(dir, "$n.body.tmp"); val tm = File(dir, "$n.json.tmp")
        tb.writeBytes(s.body)
        tm.writeText(JSONObject().put("key", key).put("status", s.status).put("mime", s.mime).put("encoding", s.encoding ?: "").put("cachedAt", s.cachedAt).toString())
        tb.renameTo(body); tm.renameTo(meta)
    }

    private fun load(key: String): Stored? = loadName(name(key))

    private fun loadName(n: String): Stored? {
        val meta = File(dir, "$n.json"); val body = File(dir, "$n.body")
        if (!meta.exists() || !body.exists()) return null
        return try {
            val m = JSONObject(meta.readText())
            Stored(m.getInt("status"), m.getString("mime"), m.optString("encoding").ifEmpty { null }, m.getString("cachedAt"), body.readBytes())
        } catch (e: Exception) { null }
    }

    private fun newestWhere(match: (String) -> Boolean): Stored? =
        dir.listFiles { f -> f.name.endsWith(".json") }?.mapNotNull { f ->
            runCatching { JSONObject(f.readText()) }.getOrNull()?.takeIf { match(it.getString("key")) }?.let { it.getString("cachedAt") to f.name.removeSuffix(".json") }
        }?.maxByOrNull { it.first }?.let { loadName(it.second) }

    /** How many of these site paths aren't stored yet (the page asks after saving everything). */
    fun missing(paths: List<String>): Int = paths.count { load("https://$siteHost$it") == null }

    fun sizeMb(): Double = Math.round((dir.listFiles()?.sumOf { it.length() } ?: 0L) / 104857.6) / 10.0

    // ── responses ───────────────────────────────────────────────────────────
    private fun respond(s: Stored, fromStore: Boolean): WebResourceResponse {
        val headers = mutableMapOf("Access-Control-Allow-Origin" to "*", "Cache-Control" to "no-store")
        if (fromStore) headers["x-cached-at"] = s.cachedAt
        return WebResourceResponse(s.mime, s.encoding, s.status, reason(s.status), headers, ByteArrayInputStream(s.body))
    }

    private fun plain(status: Int, text: String) = WebResourceResponse("text/plain", "utf-8", status, reason(status), mapOf("Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(text.toByteArray()))
    private fun html(status: Int, text: String) = WebResourceResponse("text/html", "utf-8", status, reason(status), mapOf(), ByteArrayInputStream(text.toByteArray()))
    private fun json(status: Int, text: String) = WebResourceResponse("application/json", "utf-8", status, reason(status), mapOf("Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(text.toByteArray()))

    private fun reason(status: Int) = when (status) {
        200 -> "OK"; 204 -> "No Content"; 301 -> "Moved Permanently"; 302 -> "Found"; 304 -> "Not Modified"
        400 -> "Bad Request"; 401 -> "Unauthorized"; 403 -> "Forbidden"; 404 -> "Not Found"
        500 -> "Internal Server Error"; 503 -> "Service Unavailable"; 504 -> "Gateway Timeout"; else -> "Status"
    }

    private fun splitType(contentType: String?, url: String): Pair<String, String?> {
        if (contentType.isNullOrBlank()) {
            val p = Uri.parse(url).path ?: ""
            val mime = when {
                p.endsWith(".js") -> "text/javascript"; p.endsWith(".css") -> "text/css"; p.endsWith(".wasm") -> "application/wasm"
                p.endsWith(".json") -> "application/json"; p.endsWith(".svg") -> "image/svg+xml"; p.endsWith(".png") -> "image/png"
                p.endsWith(".webp") -> "image/webp"; p.endsWith(".woff2") -> "font/woff2"; else -> "application/octet-stream"
            }
            return mime to null
        }
        val parts = contentType.split(";").map { it.trim() }
        val enc = parts.drop(1).firstOrNull { it.startsWith("charset=", true) }?.substringAfter("=")?.trim('"')
        return parts[0] to enc
    }

    companion object { const val SLOW_MS = 8000 }
}
