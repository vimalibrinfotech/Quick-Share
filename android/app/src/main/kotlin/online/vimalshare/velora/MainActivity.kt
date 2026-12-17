package online.vimalshare.velora

import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Process
import android.util.Log
import android.view.Gravity
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.ByteArrayInputStream
import java.io.File

/**
 * The app's one screen: a WebView that shows Velora's web UI.
 *
 * The UI is served by the Velora Nearby server, the same Node code the desktop app runs, which
 * lives inside this app (see NodeRuntime). The WebView talks to it on 127.0.0.1, this phone only.
 * Nothing is fetched from the internet.
 */
class MainActivity : ComponentActivity() {
  private lateinit var web: WebView
  private lateinit var status: TextView

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // Lets Chrome on the laptop inspect this WebView (chrome://inspect). Only for debug builds.
    if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
      WebView.setWebContentsDebuggingEnabled(true)

    web = WebView(this).apply {
      visibility = View.INVISIBLE
      settings.apply {
        javaScriptEnabled = true // the UI is a React app
        domStorageEnabled = true // it keeps small settings in localStorage
        allowFileAccess = false // never read file:// URLs
        allowContentAccess = false // never read content:// URLs
        setSupportMultipleWindows(false)
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      }
    }
    status = TextView(this).apply {
      text = "Starting Velora…"
      textSize = 18f
      gravity = Gravity.CENTER
    }
    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.WHITE)
      addView(web, FrameLayout.LayoutParams(-1, -1))
      addView(status, FrameLayout.LayoutParams(-1, -1))
    }
    // From Android 15 an app draws under the status and navigation bars.
    // Pad the content by their size so nothing hides behind them.
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      insets
    }
    setContentView(root)

    // Back goes to the previous page inside the WebView; when there is none, back leaves the app.
    onBackPressedDispatcher.addCallback(this) {
      if (web.canGoBack()) {
        web.goBack()
      } else {
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
      }
    }

    // Unpacking and starting Node take a moment, so none of it may block the screen.
    Thread { startServerAndWait() }.start()
  }

  private fun startServerAndWait() {
    try {
      val bundle = AppBundle.prepare(applicationContext)
      NodeRuntime.start(applicationContext, bundle)
      val hostFile = File(NodeRuntime.dataDir(applicationContext), HostFile.NAME)
      val deadline = System.currentTimeMillis() + START_TIMEOUT_MS
      while (System.currentTimeMillis() < deadline) {
        when (val state = HostFile.parse(hostFile.takeIf { it.exists() }?.readText(), Process.myPid())) {
          is HostState.Ready -> return runOnUiThread { if (!isDestroyed) show(state) }
          is HostState.Failed -> return fail(state.message)
          HostState.Waiting -> Thread.sleep(POLL_MS)
        }
      }
      fail("the server did not answer in time")
    } catch (e: Throwable) {
      Log.e(TAG, "Could not start the server", e)
      fail(e.message ?: e.javaClass.simpleName)
    }
  }

  private fun fail(message: String) =
    runOnUiThread { status.text = "Velora could not start: $message" }

  private fun show(server: HostState.Ready) {
    web.webViewClient = object : WebViewClient() {
      // Requests to the server go on to the network (loopback only); everything else is answered
      // here with an error, so nothing else is ever contacted.
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
        if (isServer(request.url, server.port)) null else refuse(403, "Forbidden")

      // Links to any other address are not followed.
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
        !isServer(request.url, server.port)
    }
    web.loadUrl(server.url)
    web.visibility = View.VISIBLE
    status.visibility = View.GONE
  }

  private fun isServer(url: Uri, port: Int) =
    url.scheme == "http" && url.host == "127.0.0.1" && url.port == port

  private fun refuse(code: Int, reason: String) =
    WebResourceResponse("text/plain", "utf-8", code, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))

  override fun onDestroy() {
    web.destroy()
    super.onDestroy()
  }

  private companion object {
    const val TAG = "Velora"
    const val START_TIMEOUT_MS = 20_000L
    const val POLL_MS = 100L
  }
}
