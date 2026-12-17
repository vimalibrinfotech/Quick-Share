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
  fun noAddressesGiveAnEmptyList() {
    assertEquals("[]", Addresses.toJson(emptyList()))
  }
}
