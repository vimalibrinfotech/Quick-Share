package online.vimalshare.velora

import android.app.ActivityManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.util.Log
import androidx.core.app.ServiceCompat
import java.io.File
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

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSharing()
      return START_NOT_STICKY
    }
    // First thing: Android ends an app whose foreground service does not show its notification in time.
    ServiceCompat.startForeground(
      this, SharingNotification.ID, SharingNotification.build(this),
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0,
    )
    holdLocks()
    if (starting.compareAndSet(false, true)) Thread { startServer() }.start()
    // If Android ends the process anyway, sharing stays off until the user opens Velora again.
    return START_NOT_STICKY
  }

  private fun startServer() {
    try {
      NodeRuntime.start(applicationContext, AppBundle.prepare(applicationContext))
    } catch (e: Throwable) {
      Log.e(TAG, "Could not start the server", e)
      val message = e.message ?: e.javaClass.simpleName
      // The screen reads host.json, so it shows this at once instead of waiting.
      runCatching {
        HostFile.write(File(NodeRuntime.dataDir(applicationContext), HostFile.NAME), HostFile.failure(Process.myPid(), message))
      }
      SharingNotification.show(this, "Velora could not start: $message")
      Handler(Looper.getMainLooper()).post {
        releaseLocks()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
        stopSelf()
      }
    }
  }

  private fun holdLocks() {
    if (wakeLock == null)
      wakeLock = getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, LOCK_TAG)
        .apply { setReferenceCounted(false); acquire() }
    if (wifiLock == null) {
      // FULL_HIGH_PERF is the only choice before Android 10; Android 14 and later turn it into LOW_LATENCY anyway.
      @Suppress("DEPRECATION")
      val mode =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        else WifiManager.WIFI_MODE_FULL_HIGH_PERF
      wifiLock = applicationContext.getSystemService(WifiManager::class.java)
        ?.createWifiLock(mode, LOCK_TAG)
        ?.apply { setReferenceCounted(false); acquire() }
    }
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
    releaseLocks()
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    getSystemService(ActivityManager::class.java).appTasks.forEach { it.finishAndRemoveTask() }
    stopSelf()
    Handler(Looper.getMainLooper()).postDelayed({ Process.killProcess(Process.myPid()) }, 300)
  }

  override fun onDestroy() {
    releaseLocks()
    super.onDestroy()
  }

  companion object {
    const val ACTION_STOP = "online.vimalshare.velora.STOP_SHARING"
    private const val TAG = "Velora"
    private const val LOCK_TAG = "velora:sharing"
    private val starting = AtomicBoolean(false)
  }
}
