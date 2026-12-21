package online.vimalshare.velora

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressWatcherTest {
  private fun addressesIn(json: String) =
    JSONArray(json).let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("address") } }

  @Test
  fun writesOnTheFirstTickAndAgainOnlyWhenTheListChanges() {
    var found = listOf("wlan0" to "192.168.1.5")
    val written = mutableListOf<String>()
    val watcher = AddressWatcher({ found }, { written += it })

    assertTrue(watcher.tick())
    assertFalse(watcher.tick())
    assertFalse(watcher.tick())
    assertEquals(1, written.size)

    // The hotspot starts.
    found = listOf("ap0" to "192.168.43.1", "wlan0" to "192.168.1.5")
    assertTrue(watcher.tick())
    assertEquals(listOf("192.168.43.1", "192.168.1.5"), addressesIn(written.last()))
    assertFalse(watcher.tick())
    assertEquals(2, written.size)
  }

  @Test
  fun anEmptyListIsPublishedToo() {
    var found = listOf("wlan0" to "192.168.1.5")
    val written = mutableListOf<String>()
    val watcher = AddressWatcher({ found }, { written += it })
    watcher.tick()
    found = emptyList() // Wi-Fi and hotspot both off
    assertTrue(watcher.tick())
    assertEquals("[]", written.last())
  }

  @Test
  fun aFailedWriteIsTriedAgainOnTheNextTick() {
    var fail = true
    val written = mutableListOf<String>()
    val watcher = AddressWatcher({ listOf("wlan0" to "192.168.1.5") }, {
      if (fail) throw java.io.IOException("disk full")
      written += it
    })
    try {
      watcher.tick()
      throw AssertionError("the failure should have been thrown")
    } catch (e: java.io.IOException) {
      // expected
    }
    assertEquals(0, written.size)
    fail = false
    assertTrue(watcher.tick())
    assertEquals(1, written.size)
    assertFalse(watcher.tick())
  }
}
