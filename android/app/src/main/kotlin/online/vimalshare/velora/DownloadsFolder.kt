package online.vimalshare.velora

import java.io.File

/**
 * Where files received from other devices are saved: a "Velora" folder inside the phone's Downloads.
 *
 * From Android 11 an app may create and read its own files under Download/ by path, with no
 * storage permission, and Android lists them in the Files app. Node writes straight there, so a
 * received file exists once, the app can still preview it, and the user can find it.
 *
 * Whether a phone really allows it is checked, not assumed: a small file is created, read back and
 * removed. If that fails, the server keeps using the app's private folder, so a transfer never
 * fails just because the Downloads folder is not usable (the files are then only visible to Velora).
 */
object DownloadsFolder {
  const val NAME = "Velora"

  fun choose(downloads: File, fallback: File, log: (String) -> Unit = {}): File {
    val folder = File(downloads, NAME)
    val problem = probe(folder)
    if (problem == null) return folder
    log("Cannot save received files in ${folder.path} ($problem); using the app's private folder instead")
    fallback.mkdirs()
    return fallback
  }

  /** Null when [folder] can be created, written to and read back; otherwise the reason. */
  private fun probe(folder: File): String? {
    if (!folder.isDirectory && !folder.mkdirs()) return "the folder cannot be created"
    val file = File(folder, ".velora-probe-" + System.nanoTime())
    return try {
      file.writeText("velora")
      if (file.readText() == "velora") null else "the test file reads back wrong"
    } catch (e: java.io.IOException) {
      e.message ?: e.javaClass.simpleName
    } finally {
      file.delete()
    }
  }
}
