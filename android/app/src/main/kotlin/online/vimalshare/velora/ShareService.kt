package online.vimalshare.velora

import android.app.ActivityManager
import android.app.Service
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.util.Log
import android.media.MediaScannerConnection
import androidx.core.app.ServiceCompat
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Keeps the Velora server running while no screen of the app is open.
 *
 * Without it Android pauses the app soon after it leaves the screen, and other devices can no
 * longer reach the server. As a foreground service it shows a notification ("Velora is sharing")
 * with a Stop button, and Android lets it run. It also keeps the CPU and Wi-Fi awake so that
 * transfers continue with the screen off.
 */
class ShareService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var timers: ScheduledExecutorService? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSharing()
      return START_NOT_STICKY
    }
    // Debug builds can shorten the idle limit (a launch extra) so it can be tested in a minute.
    if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
      val minutes = intent?.getIntExtra(EXTRA_IDLE_MINUTES, 0) ?: 0
      if (minutes > 0) idleLimitMs = minutes * 60_000L
    }
    // First thing: Android ends an app whose foreground service does not show its notification in time.
    ServiceCompat.startForeground(
      this, SharingNotification.ID, SharingNotification.build(this),
      ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
    )
    holdLocks()
    if (starting.compareAndSet(false, true)) Thread { startServer() }.start()
    // If Android ends the process anyway, sharing stays off until the user opens Velora again.
    return START_NOT_STICKY
  }

  private fun startServer() {
    try {
      // The first list is written before Node starts, so it never starts without knowing its addresses.
      val watcher = AddressWatcher(
        read = { Addresses.current() },
        write = { HostFile.write(NodeRuntime.addressesFile(applicationContext), it) },
      )
      watcher.tick()
      NodeRuntime.start(applicationContext, AppBundle.prepare(applicationContext))
      startTimers(watcher)
    } catch (e: Throwable) {
      Log.e(TAG, "Could not start the server", e)
      val message = e.message ?: e.javaClass.simpleName
      // The screen reads host.json, so it shows this at once instead of waiting.
      runCatching {
        HostFile.write(File(NodeRuntime.dataDir(applicationContext), HostFile.NAME), HostFile.failure(Process.myPid(), message))
      }
      SharingNotification.show(this, "Velora could not start: $message")
      Handler(Looper.getMainLooper()).post {
        stopTimers()
        releaseLocks()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
        stopSelf()
      }
    }
  }

  /** The little jobs that repeat while sharing: follow the phone's addresses, tell Android about received files. */
  @Synchronized
  private fun startTimers(addresses: AddressWatcher) {
    if (timers != null) return
    val scanner = ReceivedScanner(
      list = {
        NodeRuntime.receivedFolder?.listFiles()?.filter { it.isFile }
          ?.map { ReceivedScanner.Entry(it.path, it.name, it.lastModified(), it.length()) }
          .orEmpty()
      },
      scan = { paths -> MediaScannerConnection.scanFile(applicationContext, paths.toTypedArray(), null, null) },
    )
    val startedAt = System.currentTimeMillis()
    timers = Executors.newSingleThreadScheduledExecutor().also { timer ->
      timer.scheduleWithFixedDelay({
        runCatching { stopIfIdle(startedAt) }.onFailure { e -> Log.w(TAG, "Idle check failed", e) }
      }, IDLE_CHECK_SECONDS, IDLE_CHECK_SECONDS, TimeUnit.SECONDS)
      timer.scheduleWithFixedDelay({
        runCatching { addresses.tick() }.onFailure { e -> Log.w(TAG, "Could not publish the addresses", e) }
      }, ADDRESS_CHECK_SECONDS, ADDRESS_CHECK_SECONDS, TimeUnit.SECONDS)
      timer.scheduleWithFixedDelay({
        runCatching { scanner.tick() }.onFailure { e -> Log.w(TAG, "Could not list received files", e) }
      }, SCAN_CHECK_SECONDS, SCAN_CHECK_SECONDS, TimeUnit.SECONDS)
    }
  }

  /** Ends sharing, with a note saying why, when nothing has happened for too long (see IdlePolicy). */
  private fun stopIfIdle(startedAt: Long) {
    val file = File(NodeRuntime.dataDir(applicationContext), ActivityFile.NAME)
    val lastGuestAt = ActivityFile.at(file.takeIf { it.exists() }?.readText())
    val stop = IdlePolicy(idleLimitMs).shouldStop(
      startedAt = startedAt,
      lastGuestAt = lastGuestAt,
      lastScreenAt = ScreenState.lastOpenAt,
      screenOpen = ScreenState.open,
      now = System.currentTimeMillis(),
    )
    if (!stop) return
    Log.i(TAG, "Nothing happened for ${idleLimitMs / 60_000} minute(s); stopping")
    SharingNotification.stoppedByItself(this, idleLimitMs / 60_000)
    Handler(Looper.getMainLooper()).post { stopSharing() }
  }

  @Synchronized
  private fun stopTimers() {
    timers?.shutdownNow()
    timers = null
  }

  private fun holdLocks() {
    if (wakeLock == null)
      wakeLock = getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, LOCK_TAG)
        .apply { setReferenceCounted(false); acquire() }
    if (wifiLock == null)
      wifiLock = applicationContext.getSystemService(WifiManager::class.java)
        ?.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, LOCK_TAG)
        ?.apply { setReferenceCounted(false); acquire() }
  }

  private fun releaseLocks() {
    wakeLock?.takeIf { it.isHeld }?.release()
    wifiLock?.takeIf { it.isHeld }?.release()
    wakeLock = null
    wifiLock = null
  }

  /**
   * Stop sharing ends the whole app: Node cannot be started a second time in the same process,
   * so the next start needs a fresh one. Its screens are closed first, so Android does not bring
   * them (and the server) straight back.
   */
  private fun stopSharing() {
    stopTimers()
    releaseLocks()
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    getSystemService(ActivityManager::class.java).appTasks.forEach { it.finishAndRemoveTask() }
    stopSelf()
    Handler(Looper.getMainLooper()).postDelayed({ Process.killProcess(Process.myPid()) }, 300)
  }

  override fun onDestroy() {
    stopTimers()
    releaseLocks()
    super.onDestroy()
  }

  companion object {
    const val ACTION_STOP = "online.vimalshare.velora.STOP_SHARING"
    /** Debug builds only: the idle limit in minutes, so a test does not wait 30. */
    const val EXTRA_IDLE_MINUTES = "idle_minutes"
    private const val DEFAULT_IDLE_MINUTES = 30L
    @Volatile private var idleLimitMs = DEFAULT_IDLE_MINUTES * 60_000L
    private const val TAG = "Velora"
    private const val LOCK_TAG = "velora:sharing"
    private const val ADDRESS_CHECK_SECONDS = 3L
    private const val SCAN_CHECK_SECONDS = 4L
    private const val IDLE_CHECK_SECONDS = 30L
    private val starting = AtomicBoolean(false)
  }
}
