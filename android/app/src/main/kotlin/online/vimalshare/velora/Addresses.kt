package online.vimalshare.velora

import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * The phone's own addresses on the local network (Wi-Fi, hotspot), which the server puts into the
 * QR code and invite link. Kotlin finds them because Node's own os.networkInterfaces() can be
 * refused on Android 11 and later.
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

  /** (interface name, address) pairs as JSON, the form main.mjs reads from VELORA_ADDRESSES. */
  fun toJson(entries: List<Pair<String, String>>): String {
    val list = JSONArray()
    for ((label, address) in entries.filter { isPrivateIPv4(it.second) })
      list.put(JSONObject().put("label", label).put("address", address))
    return list.toString()
  }

  /** Reads the phone's current private IPv4 addresses. Empty when the system does not say. */
  fun current(): List<Pair<String, String>> =
    try {
      NetworkInterface.getNetworkInterfaces().toList()
        .filter { it.isUp && !it.isLoopback }
        .flatMap { network ->
          network.inetAddresses.toList()
            .filterIsInstance<Inet4Address>()
            .mapNotNull { it.hostAddress }
            .filter { isPrivateIPv4(it) }
            .map { network.name to it }
        }
    } catch (e: java.net.SocketException) {
      emptyList()
    }
}
