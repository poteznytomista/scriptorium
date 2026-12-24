package org.scriptorium.folioreader

import android.content.ContentResolver
import android.net.Uri
import android.os.SystemClock
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Serves short-lived PDF URLs once, without copying PDF bytes through JavaScript. */
internal class OneShotLocalPdfPathHandler(
    private val contentResolver: ContentResolver
) : WebViewAssetLoader.PathHandler {
    private data class PendingPdf(val uri: Uri, val createdAtMs: Long)

    private val pendingPdfs = ConcurrentHashMap<String, PendingPdf>()

    fun createUrl(uri: Uri): String {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT) {
            "Only SAF content URIs can be streamed"
        }
        removeExpiredTokens()
        val token = UUID.randomUUID().toString().replace("-", "")
        pendingPdfs[token] = PendingPdf(uri, SystemClock.elapsedRealtime())
        return "$APP_ASSET_ORIGIN/local-pdf/$token"
    }

    override fun handle(path: String): WebResourceResponse {
        val token = path.substringBefore('/')
        val pending = pendingPdfs.remove(token)
            ?: return errorResponse(404, "Not Found", "Unknown or already used PDF token")

        if (SystemClock.elapsedRealtime() - pending.createdAtMs > TOKEN_LIFETIME_MS) {
            return errorResponse(410, "Gone", "PDF token expired")
        }

        val input = try {
            contentResolver.openInputStream(pending.uri)
        } catch (_: Exception) {
            null
        } ?: return errorResponse(404, "Not Found", "Could not open the selected PDF")

        return WebResourceResponse(
            "application/pdf",
            null,
            200,
            "OK",
            mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"),
            input
        )
    }

    fun clear() {
        pendingPdfs.clear()
    }

    private fun removeExpiredTokens() {
        val now = SystemClock.elapsedRealtime()
        pendingPdfs.entries.removeIf { now - it.value.createdAtMs > TOKEN_LIFETIME_MS }
    }

    private fun errorResponse(status: Int, reason: String, message: String) = WebResourceResponse(
        "text/plain",
        "UTF-8",
        status,
        reason,
        mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(message.toByteArray(Charsets.UTF_8))
    )

    private companion object {
        const val APP_ASSET_ORIGIN = "https://appassets.androidplatform.net"
        const val TOKEN_LIFETIME_MS = 5 * 60 * 1000L
    }
}
