package online.vimalshare.velora

import android.Manifest
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.ByteArrayInputStream
import java.io.File

/**
 * The app's one screen: a WebView that shows Velora's web UI.
 *
 * The UI is served by the Velora Nearby server, the same Node code the desktop app runs, which
 * lives inside this app. ShareService starts it and keeps it running when this screen is closed.
 * The WebView talks to it on 127.0.0.1, this phone only. Nothing is fetched from the internet.
 */
class MainActivity : ComponentActivity() {
  private lateinit var web: WebView
  private lateinit var status: TextView
  private var ready = false
  private var askingForNotifications = false

  // The page's "Choose files" button asks the WebView for a file picker, and the WebView asks us.
  // The answer (the chosen files, or null) must always be given, or the page's button stops working.
  private var fileChoice: ValueCallback<Array<Uri>>? = null
  private val pickFiles =
    registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      val callback = fileChoice
      fileChoice = null
      callback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
    }

  // Android 13 and later ask the user before an app may show notifications. A "no" changes
  // nothing about sharing; only the "Velora is sharing" notification stays hidden.
  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      askingForNotifications = false
      if (granted) startSharing() // shows the notification now that it may
      offerBatterySettingsOnce()
    }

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
    web.webChromeClient = object : WebChromeClient() {
      override fun onShowFileChooser(
        view: WebView,
        callback: ValueCallback<Array<Uri>>,
        params: FileChooserParams,
      ): Boolean {
        fileChoice?.onReceiveValue(null) // a new request replaces one that was never answered
        fileChoice = callback
        return try {
          pickFiles.launch(params.createIntent())
          true
        } catch (e: ActivityNotFoundException) {
          fileChoice = null
          callback.onReceiveValue(null)
          false
        }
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

    startSharing()
    askForNotificationsOnce()
    // Unpacking and starting Node take a moment, so waiting for it may not block the screen.
    Thread { waitForServer() }.start()
  }

  /** Starts ShareService, or does nothing when it already runs. Allowed now: this screen is visible. */
  private fun startSharing() {
    val start = Intent(this, ShareService::class.java)
    // Debug builds: `am start --ei idle_minutes 1` shortens the auto-stop time for a test.
    intent?.getIntExtra(ShareService.EXTRA_IDLE_MINUTES, 0)?.takeIf { it > 0 }
      ?.let { start.putExtra(ShareService.EXTRA_IDLE_MINUTES, it) }
    ContextCompat.startForegroundService(this, start)
  }

  // While this screen is open someone is using the app, so sharing is not "idle".
  override fun onResume() {
    super.onResume()
    ScreenState.open = true
  }

  override fun onPause() {
    ScreenState.open = false
    ScreenState.lastOpenAt = System.currentTimeMillis()
    super.onPause()
  }

  private fun askForNotificationsOnce() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
    val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
    if (prefs.getBoolean(ASKED_NOTIFICATIONS, false)) return
    prefs.edit().putBoolean(ASKED_NOTIFICATIONS, true).apply()
    askingForNotifications = true
    notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
  }

  /**
   * Some phone makers stop background apps to save battery, even ones that show a notification.
   * Once, after sharing has started, offer the system page where the user can let Velora run.
   */
  private fun offerBatterySettingsOnce() {
    if (!ready || askingForNotifications || isFinishing) return
    val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
    if (prefs.getBoolean(ASKED_BATTERY, false)) return
    if (getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return
    prefs.edit().putBoolean(ASKED_BATTERY, true).apply()
    AlertDialog.Builder(this)
      .setTitle("Keep sharing with the screen off")
      .setMessage(
        "Some phones stop apps in the background to save battery. To keep Velora sharing, " +
          "open the battery settings and let Velora run without limits.",
      )
      .setPositiveButton("Open settings") { _, _ ->
        runCatching { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
      }
      .setNegativeButton("Not now", null)
      .show()
  }

  private fun waitForServer() {
    try {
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
    ready = true
    offerBatterySettingsOnce()
  }

  private fun isServer(url: Uri, port: Int) =
    url.scheme == "http" && url.host == "127.0.0.1" && url.port == port

  private fun refuse(code: Int, reason: String) =
    WebResourceResponse("text/plain", "utf-8", code, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))

  override fun onDestroy() {
    fileChoice?.onReceiveValue(null)
    fileChoice = null
    web.destroy()
    super.onDestroy()
  }

  private companion object {
    const val TAG = "Velora"
    const val PREFS = "velora"
    const val ASKED_NOTIFICATIONS = "asked_notifications"
    const val ASKED_BATTERY = "asked_battery"
    const val START_TIMEOUT_MS = 20_000L
    const val POLL_MS = 100L
  }
}
