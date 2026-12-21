package online.vimalshare.velora

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressesTest {
  @Test
  fun privateRangesAreAccepted() {
    for (ok in listOf("10.0.2.15", "192.168.43.1", "172.16.0.1", "172.31.255.254", "169.254.1.1"))
      assertTrue(ok, Addresses.isPrivateIPv4(ok))
  }

  @Test
  fun everythingElseIsRejected() {
    for (bad in listOf("8.8.8.8", "172.15.0.1", "172.32.0.1", "127.0.0.1", "192.169.1.1", "fe80::1",
      "1.2.3", "1.2.3.4.5", "256.1.1.1", "a.b.c.d", ""))
      assertFalse(bad, Addresses.isPrivateIPv4(bad))
  }

  @Test
  fun jsonHoldsOnlyPrivateAddressesWithTheirNames() {
    val json = JSONArray(
      Addresses.toJson(listOf("wlan0" to "192.168.43.1", "rmnet0" to "100.64.1.2", "eth0" to "10.0.2.15")),
    )
    assertEquals(2, json.length())
    assertEquals("wlan0", json.getJSONObject(0).getString("label"))
    assertEquals("192.168.43.1", json.getJSONObject(0).getString("address"))
    assertEquals("10.0.2.15", json.getJSONObject(1).getString("address"))
  }

  @Test
  fun mobileDataVpnAndPlumbingInterfacesAreNotReachable() {
    for (name in listOf("lo", "rmnet_data0", "r_rmnet_data1", "v4-rmnet_data0", "clat4", "ccmni0", "ccinet0",
      "seth_w0", "pdp0", "ppp0", "tun0", "tap0", "wg0", "ipsec0", "dummy0", "ifb0", "sit0", "ip6tnl0", "gre0", "RMNET0"))
      assertFalse(name, Addresses.isReachableInterface(name))
    for (name in listOf("wlan0", "wlan1", "ap0", "swlan0", "softap0", "eth0", "rndis0", "usb0", "bt-pan", "p2p-wlan0-0"))
      assertTrue(name, Addresses.isReachableInterface(name))
  }

  @Test
  fun interfacesThatShareTheConnectionComeFirst() {
    assertEquals(0, Addresses.rank("ap0"))
    assertEquals(0, Addresses.rank("swlan0"))
    assertEquals(0, Addresses.rank("softap0"))
    assertEquals(0, Addresses.rank("wlan1"))
    assertEquals(0, Addresses.rank("wlan12"))
    assertEquals(0, Addresses.rank("rndis0"))
    assertEquals(0, Addresses.rank("bt-pan"))
    assertEquals(0, Addresses.rank("p2p-wlan0-0"))
    assertEquals(1, Addresses.rank("wlan0"))
    assertEquals(1, Addresses.rank("eth0"))
    assertEquals(2, Addresses.rank("br0"))
  }

  @Test
  fun usableKeepsReachablePrivateAddressesAndPutsTheHotspotFirst() {
    val found = listOf(
      "wlan0" to "192.168.1.20",
      "rmnet_data0" to "10.80.3.7", // mobile data: private looking, but nobody can reach it
      "eth0" to "10.0.2.15",
      "swlan0" to "192.168.43.1",
      "wlan0" to "8.8.8.8", // not a private address
      "tun0" to "10.8.0.2",
    )
    assertEquals(
      listOf("swlan0" to "192.168.43.1", "wlan0" to "192.168.1.20", "eth0" to "10.0.2.15"),
      Addresses.usable(found),
    )
  }

  @Test
  fun usableKeepsTheOrderOfEqualRanks() {
    val found = listOf("eth1" to "10.0.0.2", "wlan0" to "10.0.0.3", "eth0" to "10.0.0.4", "wlan1" to "10.0.0.5", "ap0" to "10.0.0.6")
    assertEquals(
      listOf("wlan1" to "10.0.0.5", "ap0" to "10.0.0.6", "eth1" to "10.0.0.2", "wlan0" to "10.0.0.3", "eth0" to "10.0.0.4"),
      Addresses.usable(found),
    )
  }

  @Test
  fun noAddressesGiveAnEmptyList() {
    assertEquals("[]", Addresses.toJson(emptyList()))
  }
}
