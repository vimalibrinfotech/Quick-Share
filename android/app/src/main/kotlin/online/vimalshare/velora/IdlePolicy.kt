package online.vimalshare.velora

import org.json.JSONException
import org.json.JSONObject

/**
 * When to stop sharing on its own.
 *
 * While Velora shares, the phone's CPU and Wi-Fi are kept awake so another device can join at any
 * time. That costs battery, and sharing that was forgotten would drain it for hours. So sharing ends
 * when nothing has happened for [limitMs]: no guest asked for anything, no transfer moved, and the app
 * was not on screen. The time of the last guest activity comes from activity.json, which Node keeps.
 */
class IdlePolicy(private val limitMs: Long) {
  fun shouldStop(
    startedAt: Long,
    lastGuestAt: Long,
    lastScreenAt: Long,
    screenOpen: Boolean,
    now: Long,
  ): Boolean {
    if (screenOpen) return false
    return now - maxOf(startedAt, lastGuestAt, lastScreenAt) > limitMs
  }
}

/** Reads the time Node last saw a guest (activity.json: {"at": <milliseconds>}). 0 when unknown. */
object ActivityFile {
  const val NAME = "activity.json"

  fun at(text: String?): Long {
    if (text.isNullOrBlank()) return 0
    return try {
      JSONObject(text).optLong("at", 0)
    } catch (e: JSONException) {
      0
    }
  }
}

/** Whether the app is on screen, which counts as someone using it. */
object ScreenState {
  @Volatile var open = false
  @Volatile var lastOpenAt = 0L
}
