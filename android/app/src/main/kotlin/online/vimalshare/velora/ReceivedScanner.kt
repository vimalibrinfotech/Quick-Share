package online.vimalshare.velora

/**
 * Tells Android about the files that arrived, so the Files app and the Gallery list them.
 *
 * Node saves a received file straight into Download/Velora. Android does not notice a file that
 * is created that way until something scans it, so it would stay invisible in the "Downloads" and
 * photo views. [tick] runs every few seconds, finds files that are new or changed and have been left
 * alone for a moment (a copy in progress keeps changing), and hands them to [scan].
 *
 * [list], [scan] and [now] are passed in so this can be tested without a phone.
 */
class ReceivedScanner(
  private val list: () -> List<Entry>,
  private val scan: (List<String>) -> Unit,
  private val now: () -> Long = System::currentTimeMillis,
  private val settleMs: Long = 2_000,
) {
  data class Entry(val path: String, val name: String, val modified: Long, val size: Long)

  // What was last scanned for each path: a changed file is scanned again.
  private val scanned = mutableMapOf<String, Pair<Long, Long>>()

  /** Returns how many files were handed to the scanner. A failed scan is tried again next time. */
  @Synchronized
  fun tick(): Int {
    val all = list()
    scanned.keys.retainAll(all.map { it.path }.toSet()) // a removed file is forgotten
    val ready = all.filter {
      !it.name.startsWith(".") &&
        now() - it.modified >= settleMs &&
        scanned[it.path] != it.modified to it.size
    }
    if (ready.isEmpty()) return 0
    scan(ready.map { it.path })
    ready.forEach { scanned[it.path] = it.modified to it.size }
    return ready.size
  }
}
