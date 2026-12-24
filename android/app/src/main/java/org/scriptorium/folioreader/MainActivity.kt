package org.scriptorium.folioreader

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.ComponentActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.Locale

class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var localPdfPathHandler: OneShotLocalPdfPathHandler
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pdfPickerRequestedFromBridge = false
    private var pendingExportBytes: ByteArray? = null

    private val singleDocumentPicker = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri ->
        uri?.let(::persistReadAccess)
        fileChooserCallback?.let { callback ->
            fileChooserCallback = null
            callback.onReceiveValue(uri?.let { arrayOf(it) })
        }
    }

    private val pdfPicker = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        uris.forEach(::persistReadAccess)
        fileChooserCallback?.let { callback ->
            fileChooserCallback = null
            callback.onReceiveValue(uris.toTypedArray())
            return@registerForActivityResult
        }

        if (pdfPickerRequestedFromBridge) {
            pdfPickerRequestedFromBridge = false
            dispatchEvent(
                "folioandroid:pdfs",
                JSONObject().put("uris", JSONArray(uris.map(Uri::toString)))
            )
        }
    }

    private val folderPicker = registerForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { uri ->
        if (uri == null) {
            dispatchEvent("folioandroid:folder", JSONObject().put("cancelled", true))
            return@registerForActivityResult
        }

        try {
            contentResolver.takePersistableUriPermission(
                uri,
                android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: SecurityException) {
            // Some providers grant only short-lived access; return the URI either way.
        }
        dispatchEvent(
            "folioandroid:folder",
            JSONObject().put("cancelled", false).put("uri", uri.toString())
        )
    }

    private val exportPicker = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val bytes = pendingExportBytes
        pendingExportBytes = null
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || bytes == null) {
            dispatchEvent("folioandroid:export", JSONObject().put("ok", false).put("cancelled", true))
            return@registerForActivityResult
        }

        Thread {
            val result = try {
                contentResolver.openOutputStream(uri, "w")?.use { output ->
                    output.write(bytes)
                } ?: throw IOException("Could not open the selected destination")
                JSONObject().put("ok", true).put("uri", uri.toString())
            } catch (error: Exception) {
                JSONObject()
                    .put("ok", false)
                    .put("error", error.message ?: "Could not save the PDF")
            }
            runOnUiThread { dispatchEvent("folioandroid:export", result) }
        }.start()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        webView = WebView(this)
        setContentView(webView)
        localPdfPathHandler = OneShotLocalPdfPathHandler(contentResolver)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/local-pdf/", localPdfPathHandler)
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            blockNetworkLoads = true
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
        }
        webView.addJavascriptInterface(FolioAndroidBridge(), "FolioAndroid")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ) = assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean = request.url.scheme != "https" ||
                request.url.host != "appassets.androidplatform.net"
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                this@MainActivity.fileChooserCallback?.onReceiveValue(null)
                this@MainActivity.fileChooserCallback = filePathCallback
                pdfPickerRequestedFromBridge = false
                val acceptedTypes = toMimeTypes(fileChooserParams.acceptTypes)
                if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    pdfPicker.launch(acceptedTypes)
                } else {
                    singleDocumentPicker.launch(acceptedTypes)
                }
                return true
            }
        }

        webView.loadUrl("https://appassets.androidplatform.net/assets/folio/index.html")
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        if (::localPdfPathHandler.isInitialized) localPdfPathHandler.clear()
        webView.removeJavascriptInterface("FolioAndroid")
        webView.destroy()
        super.onDestroy()
    }

    private fun dispatchEvent(name: String, payload: JSONObject) {
        if (!::webView.isInitialized || isFinishing) return
        val eventName = JSONObject.quote(name)
        val payloadJson = JSONObject.quote(payload.toString())
        val script = "window.dispatchEvent(new CustomEvent($eventName, {detail: JSON.parse($payloadJson)}));"
        runOnUiThread { webView.evaluateJavascript(script, null) }
    }

    private fun persistReadAccess(uri: Uri) {
        try {
            contentResolver.takePersistableUriPermission(
                uri,
                android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: SecurityException) {
            // Some document providers grant access only for the current activity session.
        }
    }

    private fun toMimeTypes(acceptTypes: Array<String>): Array<String> {
        val parsedTypes = acceptTypes
            .flatMap { it.split(',') }
            .mapNotNull { acceptedType ->
                val value = acceptedType.trim().lowercase(Locale.ROOT)
                when {
                    value.isBlank() -> null
                    value.startsWith('.') -> MimeTypeMap.getSingleton()
                        .getMimeTypeFromExtension(value.removePrefix("."))
                    value.contains('/') -> value
                    else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(value)
                }
            }
            .distinct()
        return parsedTypes.ifEmpty { listOf("application/pdf") }.toTypedArray()
    }

    private fun listFolderPdfFilesJson(treeUriString: String): String {
        val treeUri = Uri.parse(treeUriString)
        if (treeUri.scheme != ContentResolver.SCHEME_CONTENT || !DocumentsContract.isTreeUri(treeUri)) {
            return JSONObject()
                .put("ok", false)
                .put("error", "Expected a SAF tree URI returned by pickFolder()")
                .toString()
        }

        return try {
            val files = JSONArray()
            val visitedDirectories = HashSet<String>()
            val rootDocumentId = DocumentsContract.getTreeDocumentId(treeUri)
            val rootDocumentUri = DocumentsContract.buildDocumentUriUsingTree(
                treeUri,
                rootDocumentId
            )
            val rootDisplayName = try {
                contentResolver.query(
                    rootDocumentUri,
                    arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME),
                    null,
                    null,
                    null
                )?.use { cursor ->
                    if (cursor.moveToFirst()) cursor.getString(0) else null
                }
            } catch (_: Exception) {
                null
            }
            val rootName = (rootDisplayName ?: "")
                .replace('\\', '/')
                .substringAfterLast('/')
                .takeUnless { it.isBlank() || it == "." || it == ".." }
                ?: "Selected folder"
            val projection = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE
            )

            fun scan(directoryId: String, parentPath: String, depth: Int) {
                if (depth > MAX_FOLDER_DEPTH || !visitedDirectories.add(directoryId)) return
                val childDocumentsUri = DocumentsContract.buildChildDocumentsUriUsingTree(
                    treeUri,
                    directoryId
                )
                val children = mutableListOf<FolderDocument>()
                contentResolver.query(childDocumentsUri, projection, null, null, null)?.use { cursor ->
                    val idColumn = cursor.getColumnIndexOrThrow(
                        DocumentsContract.Document.COLUMN_DOCUMENT_ID
                    )
                    val nameColumn = cursor.getColumnIndexOrThrow(
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME
                    )
                    val mimeColumn = cursor.getColumnIndexOrThrow(
                        DocumentsContract.Document.COLUMN_MIME_TYPE
                    )
                    val sizeColumn = cursor.getColumnIndex(
                        DocumentsContract.Document.COLUMN_SIZE
                    )
                    while (cursor.moveToNext()) {
                        children += FolderDocument(
                            id = cursor.getString(idColumn),
                            name = cursor.getString(nameColumn) ?: "",
                            mimeType = cursor.getString(mimeColumn),
                            sizeBytes = if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) {
                                cursor.getLong(sizeColumn)
                            } else {
                                -1L
                            }
                        )
                    }
                }

                children.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
                    .forEach { document ->
                        val safeName = document.name.replace('\\', '/').substringAfterLast('/')
                        val relativePath = if (parentPath.isBlank()) {
                            safeName
                        } else {
                            "$parentPath/$safeName"
                        }
                        if (document.mimeType == DocumentsContract.Document.MIME_TYPE_DIR) {
                            scan(document.id, relativePath, depth + 1)
                        } else if (
                            document.mimeType.equals("application/pdf", ignoreCase = true) ||
                            document.name.endsWith(".pdf", ignoreCase = true)
                        ) {
                            files.put(
                                JSONObject()
                                    .put("name", document.name)
                                    .put("relativePath", relativePath)
                                    .put(
                                        "uri",
                                        DocumentsContract.buildDocumentUriUsingTree(
                                            treeUri,
                                            document.id
                                        ).toString()
                                    )
                                    .put("mimeType", document.mimeType ?: "application/pdf")
                                    .put("sizeBytes", document.sizeBytes)
                            )
                        }
                    }
            }

            scan(rootDocumentId, rootName, 0)
            JSONObject()
                .put("ok", true)
                .put("treeUri", treeUri.toString())
                .put("rootName", rootName)
                .put("files", files)
                .toString()
        } catch (error: Exception) {
            JSONObject()
                .put("ok", false)
                .put("error", error.message ?: "Could not list the selected folder")
                .toString()
        }
    }

    private data class FolderDocument(
        val id: String,
        val name: String,
        val mimeType: String?,
        val sizeBytes: Long
    )

    private companion object {
        const val MAX_FOLDER_DEPTH = 64
    }

    private inner class FolioAndroidBridge {
        @JavascriptInterface
        fun getPlatformInfo(): String = JSONObject()
            .put("platform", "android")
            .put("appVersion", packageManager.getPackageInfo(packageName, 0).versionName)
            .put("offline", true)
            .put("supportsFolderPicker", true)
            .put("supportsPdfExport", true)
            .toString()

        /** Opens the same multi-select PDF picker used by an HTML file input. */
        @JavascriptInterface
        fun pickPdfFiles() {
            runOnUiThread {
                pdfPickerRequestedFromBridge = true
                pdfPicker.launch(arrayOf("application/pdf"))
            }
        }

        /** Opens Android's document tree picker and emits `folioandroid:folder`. */
        @JavascriptInterface
        fun pickFolder() {
            runOnUiThread { folderPicker.launch(null) }
        }

        /** Returns JSON metadata for PDFs below a folder URI previously returned by pickFolder(). */
        @JavascriptInterface
        fun listFolderPdfFiles(treeUri: String): String = listFolderPdfFilesJson(treeUri)

        /** Returns a five-minute, one-use appassets URL that streams the selected SAF URI. */
        @JavascriptInterface
        fun getLocalPdfUrl(uri: String): String = try {
            localPdfPathHandler.createUrl(Uri.parse(uri))
        } catch (error: IllegalArgumentException) {
            ""
        }

        /** Saves a base64-encoded PDF through Android's system document picker. */
        @JavascriptInterface
        fun savePdf(base64Pdf: String, suggestedName: String) {
            saveFile(base64Pdf, suggestedName, "application/pdf")
        }

        /** Saves a base64 PDF or ZIP through Android's system document picker. */
        @JavascriptInterface
        fun saveFile(base64: String, name: String, mimeType: String) {
            val normalizedMimeType = normalizeExportMimeType(mimeType, name)
            if (normalizedMimeType == null) {
                dispatchEvent(
                    "folioandroid:export",
                    JSONObject().put("ok", false).put("error", "Only PDF and ZIP exports are supported")
                )
                return
            }
            val encoded = base64.substringAfter("base64,", base64)
            val bytes = try {
                Base64.decode(encoded, Base64.DEFAULT)
            } catch (_: IllegalArgumentException) {
                dispatchEvent(
                    "folioandroid:export",
                    JSONObject().put("ok", false).put("error", "Invalid base64 file data")
                )
                return
            }
            val suggestedName = normalizeExportName(name, normalizedMimeType)

            runOnUiThread {
                if (pendingExportBytes != null) {
                    dispatchEvent(
                        "folioandroid:export",
                        JSONObject().put("ok", false).put("error", "An export is already in progress")
                    )
                    return@runOnUiThread
                }
                pendingExportBytes = bytes
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(normalizedMimeType)
                    .putExtra(Intent.EXTRA_TITLE, suggestedName)
                try {
                    exportPicker.launch(intent)
                } catch (error: Exception) {
                    pendingExportBytes = null
                    dispatchEvent(
                        "folioandroid:export",
                        JSONObject().put("ok", false).put(
                            "error",
                            error.message ?: "Could not open the save dialog"
                        )
                    )
                }
            }
        }
    }

    private fun normalizeExportMimeType(mimeType: String, name: String): String? {
        return when (mimeType.substringBefore(';').trim().lowercase(Locale.ROOT)) {
            "application/pdf", "application/x-pdf" -> "application/pdf"
            "application/zip", "application/x-zip-compressed", "multipart/x-zip" -> "application/zip"
            "", "application/octet-stream" -> when (name.substringAfterLast('.', "")
                .lowercase(Locale.ROOT)) {
                "pdf" -> "application/pdf"
                "zip" -> "application/zip"
                else -> null
            }
            else -> null
        }
    }

    private fun normalizeExportName(name: String, mimeType: String): String {
        val extension = if (mimeType == "application/zip") ".zip" else ".pdf"
        val fallback = if (mimeType == "application/zip") "backup$extension" else "document$extension"
        val fileName = name.replace('\\', '/').substringAfterLast('/').trim().ifBlank { fallback }
        return if (fileName.endsWith(extension, ignoreCase = true)) fileName else "$fileName$extension"
    }
}
