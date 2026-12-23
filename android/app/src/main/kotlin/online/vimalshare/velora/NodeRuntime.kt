package online.vimalshare.velora

import android.content.Context
import android.os.Build
import android.os.Environment
import android.system.Os
import android.util.Log
import java.io.File

/**
 * Runs Node inside this app process. Node is a C++ program shipped as libnode.so; native-lib.cpp
 * (our small bridge) calls its start function. Node cannot be started twice in one process, so
 * [start] does nothing on later calls and the server keeps running until the process ends.
 */
object NodeRuntime {
  private const val TAG = "Velora"
  private var started = false

  // Loaded the first time this object is used. libnode must come first: native-lib depends on it.
  init {
    System.loadLibrary("node")
    System.loadLibrary("native-lib")
  }

  /** Returns Node's exit code when it stops. Implemented in native-lib.cpp. */
  private external fun startNode(arguments: Array<String>): Int

  /** Where the private data lives: outside the unpacked bundle, so an app update keeps it. */
  fun dataDir(context: Context) = File(context.filesDir, "data")

  /** The phone's current addresses, rewritten by ShareService whenever they change. Node follows it. */
  fun addressesFile(context: Context) = File(dataDir(context), "addresses.json")

  /** Where Node saves received files, known once [start] has chosen it. */
  @Volatile
  var receivedFolder: File? = null
    private set

  /** The app's private folder for received files: only used when Downloads/Velora cannot be written. */
  fun receivedDir(context: Context) = File(context.filesDir, "received")

  @Synchronized
  fun start(context: Context, bundle: File) {
    if (started) return
    started = true
    val data = dataDir(context).apply { mkdirs() }
    // Received files go to Downloads/Velora, where the user sees them (see DownloadsFolder).
    val received = DownloadsFolder.choose(
      downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
      fallback = receivedDir(context),
      log = { Log.w(TAG, it) },
    )
    receivedFolder = received
    // Node reads these from the process environment when it starts.
    mapOf(
      "HOME" to context.filesDir.path,
      "TMPDIR" to context.cacheDir.path,
      "VELORA_ROOT" to bundle.path,
      "VELORA_DATA" to data.path,
      "VELORA_DOWNLOADS" to received.path,
      "VELORA_NAME" to Build.MODEL,
      "VELORA_ADDRESSES" to Addresses.toJson(Addresses.current()), // the list at start; the file below updates it
      "VELORA_ADDRESSES_FILE" to addressesFile(context).path,
    ).forEach { (name, value) -> Os.setenv(name, value, true) }

    // A stack of 4 MB: Node's default thread stack on Android is too small for it.
    Thread(null, {
      try {
        val code = startNode(arrayOf("node", File(bundle, "main.mjs").path))
        Log.i(TAG, "Node stopped with code $code")
      } catch (e: Throwable) {
        Log.e(TAG, "Node could not run", e)
      }
    }, "velora-node", 4L * 1024 * 1024).start()
  }
}
