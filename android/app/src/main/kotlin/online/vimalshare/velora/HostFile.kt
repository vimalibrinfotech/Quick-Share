package online.vimalshare.velora

import org.json.JSONObject
import java.io.File

/** What the Node server has told the app so far. */
sealed interface HostState {
  /** Nothing usable yet: no file, a half-read file, or a file left by an earlier run. */
  data object Waiting : HostState

  /** The server is listening. [url] opens the host dashboard and carries the secret host token. */
  data class Ready(val url: String, val port: Int) : HostState

  /** The server could not start. */
  data class Failed(val message: String) : HostState
}

/**
 * Reads host.json, which android/node/main.mjs writes when the server is up (or has failed).
 * The file is trusted only when it names this very process: Node runs inside the app, so its pid is
 * ours, while a file left by an earlier run names a process that no longer exists.
 */
object HostFile {
  const val NAME = "host.json"

  fun parse(text: String?, myPid: Int): HostState {
    if (text.isNullOrBlank()) return HostState.Waiting
    return try {
      val json = JSONObject(text)
      if (json.optInt("pid", -1) != myPid) return HostState.Waiting
      when {
        json.has("error") -> HostState.Failed(json.getString("error"))
        json.has("url") && json.has("port") -> HostState.Ready(json.getString("url"), json.getInt("port"))
        else -> HostState.Waiting
      }
    } catch (e: org.json.JSONException) {
      HostState.Waiting
    }
  }

  /** The text main.mjs writes when the server fails; Kotlin writes the same when it fails before Node runs. */
  fun failure(pid: Int, message: String): String =
    JSONObject().put("pid", pid).put("error", message).toString()

  /** Replaces the file in one step, so a reader never sees half of it. */
  fun write(file: File, text: String) {
    file.parentFile?.mkdirs()
    val next = File(file.path + ".new")
    next.writeText(text)
    if (!next.renameTo(file)) {
      next.delete()
      error("Could not write " + file.name)
    }
  }
}
