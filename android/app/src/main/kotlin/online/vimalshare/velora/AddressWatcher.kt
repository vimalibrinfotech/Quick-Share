package online.vimalshare.velora

/**
 * Tells the Node server which addresses this phone has right now.
 *
 * A hotspot is usually turned on after Velora has started, and then the phone gets a new address
 * (192.168.43.1 or similar). The server only accepts a guest whose connection arrives on an address
 * it knows, so it must hear about the new one. [tick] is called every few seconds; it writes the
 * list to a file only when it changed, and Node reads that file (see android/node/main.mjs).
 *
 * [read] and [write] are passed in so this can be tested without a phone.
 */
class AddressWatcher(
  private val read: () -> List<Pair<String, String>>,
  private val write: (String) -> Unit,
) {
  private var published: String? = null

  /** Returns true when it wrote a new list. A failed write is tried again on the next tick. */
  @Synchronized
  fun tick(): Boolean {
    val json = Addresses.toJson(read())
    if (json == published) return false
    write(json)
    published = json
    return true
  }
}
