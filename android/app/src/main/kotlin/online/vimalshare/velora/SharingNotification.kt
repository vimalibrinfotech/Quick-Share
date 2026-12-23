package online.vimalshare.velora

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat

/**
 * The notification shown while Velora shares. A foreground service must show one: it tells the
 * user that something runs in the background and gives them a way to stop it.
 */
object SharingNotification {
  const val ID = 1
  private const val STOPPED_ID = 2
  private const val CHANNEL = "sharing"
  const val READY = "Other devices can join and send files."

  private fun ensureChannel(context: Context) {
    // Low importance: it stays in the shade without sound or a pop-up.
    context.getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(CHANNEL, "Sharing", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Shows while Velora shares with nearby devices."
        setShowBadge(false)
      },
    )
  }

  fun build(context: Context, text: String = READY): Notification {
    ensureChannel(context)
    // Immutable: no other app can change what these do.
    val open = PendingIntent.getActivity(
      context, 0,
      context.packageManager.getLaunchIntentForPackage(context.packageName),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val stop = PendingIntent.getService(
      context, 1,
      Intent(context, ShareService::class.java).setAction(ShareService.ACTION_STOP),
      PendingIntent.FLAG_IMMUTABLE,
    )
    return NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(R.drawable.ic_launcher_foreground)
      .setContentTitle("Velora is sharing")
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(open)
      .addAction(0, "Stop sharing", stop)
      .build()
  }

  /**
   * Said once when sharing ended by itself, so the user knows it is off and why. Not ongoing: the
   * user can swipe it away. It stays after the process is gone. Silent when notifications are off.
   */
  fun stoppedByItself(context: Context, minutes: Long) {
    ensureChannel(context)
    val open = PendingIntent.getActivity(
      context, 2,
      context.packageManager.getLaunchIntentForPackage(context.packageName),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val note = NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(R.drawable.ic_launcher_foreground)
      .setContentTitle("Velora stopped sharing")
      .setContentText("Nothing happened for $minutes ${if (minutes == 1L) "minute" else "minutes"}. Open Velora to share again.")
      .setAutoCancel(true)
      .setContentIntent(open)
      .build()
    context.getSystemService(NotificationManager::class.java).notify(STOPPED_ID, note)
  }

  /** Changes the text, for example to report that the server could not start. */
  fun show(context: Context, text: String) =
    context.getSystemService(NotificationManager::class.java).notify(ID, build(context, text))
}
