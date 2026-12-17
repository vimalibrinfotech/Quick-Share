package online.vimalshare.velora

import android.content.Context
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.zip.ZipInputStream

/**
 * The Nearby server and the web UI travel inside the APK as one zip (assets/velora-app.zip).
 * An APK's assets are not real files, so the app unpacks the zip once into its own folder.
 * It unpacks again only when the zip changed, which it tells by the zip's SHA-256.
 *
 * Everything except [prepare] is plain Java I/O, so it is tested on the laptop (AppBundleTest).
 */
object AppBundle {
  const val ASSET = "velora-app.zip"
  private const val STAMP = ".bundle-sha256"

  fun sha256(input: InputStream): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    while (true) {
      val n = input.read(buffer)
      if (n < 0) break
      digest.update(buffer, 0, n)
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  /**
   * Unpacks [zip] into the folder [into]. Returns how many files it wrote.
   * A zip entry may be named "../something". Trusting that name would let a bad zip write
   * outside [into] ("zip-slip"), so every entry's real path must stay inside it.
   */
  fun extract(zip: InputStream, into: File): Int {
    val base = into.canonicalFile
    base.mkdirs()
    var files = 0
    ZipInputStream(zip).use { entries ->
      while (true) {
        val entry = entries.nextEntry ?: break
        val target = File(base, entry.name).canonicalFile
        if (target != base && !target.path.startsWith(base.path + File.separator))
          throw SecurityException("Unsafe path in the app bundle: " + entry.name)
        if (entry.isDirectory) {
          target.mkdirs()
        } else {
          target.parentFile?.mkdirs()
          target.outputStream().use { entries.copyTo(it) }
          files++
        }
      }
    }
    return files
  }

  /**
   * Makes sure [dir] holds the unpacked bundle. Returns true if it had to unpack.
   * The new copy is built in a sibling folder and moved into place at the end, with the
   * SHA-256 stamp written last, so a crash half way never leaves a half-unpacked app behind.
   */
  fun install(open: () -> InputStream, dir: File): Boolean {
    val hash = open().use { sha256(it) }
    val stamp = File(dir, STAMP)
    if (stamp.isFile && stamp.readText() == hash) return false
    val fresh = File(dir.parentFile, dir.name + ".new")
    fresh.deleteRecursively()
    try {
      open().use { extract(it, fresh) }
      File(fresh, STAMP).writeText(hash)
      dir.deleteRecursively()
      check(fresh.renameTo(dir)) { "Could not move the unpacked app into place" }
    } finally {
      fresh.deleteRecursively()
    }
    return true
  }

  /** The folder with the unpacked bundle (server/, out/, node_modules/), unpacking it first if needed. */
  fun prepare(context: Context): File {
    val dir = File(context.filesDir, "velora")
    install({ context.assets.open(ASSET) }, dir)
    return dir
  }
}
