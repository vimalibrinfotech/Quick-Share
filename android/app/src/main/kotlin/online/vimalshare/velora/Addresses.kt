package online.vimalshare.velora

import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * The phone's own addresses on the local network (Wi-Fi, hotspot), which the server puts into the
 * QR code and invite link. Kotlin finds them because Node's own os.networkInterfaces() can be
 * refused on Android 11 and later.
 *
 * A phone has several network interfaces: Wi-Fi (wlan0), a hotspot it hosts (ap0, swlan0, wlan1 ...),
 * and mobile data (rmnet...). Mobile data also gets private looking addresses, but another device
 * can never reach them, so they must not end up in a QR code.
 */
object Addresses {
  /** The ranges the server offers: 10.x, 172.16-31.x, 192.168.x and link-local 169.254.x. */
  fun isPrivateIPv4(address: String): Boolean {
    val parts = address.split(".")
    if (parts.size != 4) return false
    val n = parts.map { it.toIntOrNull() ?: return false }
    if (n.any { it !in 0..255 }) return false
    return n[0] == 10 ||
      (n[0] == 172 && n[1] in 16..31) ||
      (n[0] == 192 && n[1] == 168) ||
      (n[0] == 169 && n[1] == 254)
  }

  // Interfaces that carry mobile data, VPNs and plumbing: never reachable by a device next to us.
  private val NOT_REACHABLE = listOf(
    "rmnet", "r_rmnet", "v4-", "clat", "ccmni", "ccinet", "seth", "pdp", "ppp",
    "tun", "tap", "wg", "ipsec", "dummy", "ifb", "sit", "ip6", "gre",
  )

  // Names a phone gives the interface that shares its connection: the hotspot, USB or Bluetooth
  // tethering and Wi-Fi Direct. A second Wi-Fi interface (wlan1 and up) is usually the hotspot too.
  private val SHARING = listOf("ap", "swlan", "softap", "rndis", "usb", "bt-pan", "p2p")

  fun isReachableInterface(name: String): Boolean {
    val n = name.lowercase()
    return n != "lo" && NOT_REACHABLE.none { n.startsWith(it) }
  }

  /** 0 for an interface that shares this phone's connection, 1 for Wi-Fi or Ethernet, 2 for the rest. */
  fun rank(name: String): Int {
    val n = name.lowercase()
    return when {
      SHARING.any { n.startsWith(it) } || Regex("wlan[1-9][0-9]*").matches(n) -> 0
      n == "wlan0" || n.startsWith("eth") -> 1
      else -> 2
    }
  }

  /**
   * The addresses worth offering to another device: private IPv4 on a reachable interface, the
   * sharing interface first. The server puts the first one in the QR code, and a phone that hosts
   * a hotspot wants guests to use that one. The sort is stable, so equal ranks keep their order.
   */
  fun usable(entries: List<Pair<String, String>>): List<Pair<String, String>> =
    entries.filter { isPrivateIPv4(it.second) && isReachableInterface(it.first) }.sortedBy { rank(it.first) }

  /** (interface name, address) pairs as JSON, the form main.mjs reads from VELORA_ADDRESSES. */
  fun toJson(entries: List<Pair<String, String>>): String {
    val list = JSONArray()
    for ((label, address) in entries.filter { isPrivateIPv4(it.second) })
      list.put(JSONObject().put("label", label).put("address", address))
    return list.toString()
  }

  /** Reads the phone's current usable addresses. Empty when the system does not say. */
  fun current(): List<Pair<String, String>> =
    try {
      usable(
        NetworkInterface.getNetworkInterfaces().toList()
          .filter { it.isUp && !it.isLoopback }
          .flatMap { network ->
            network.inetAddresses.toList()
              .filterIsInstance<Inet4Address>()
              .mapNotNull { it.hostAddress }
              .map { network.name to it }
          },
      )
    } catch (e: java.net.SocketException) {
      emptyList()
    }
}
