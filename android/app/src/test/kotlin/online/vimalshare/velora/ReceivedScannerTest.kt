package online.vimalshare.velora

import org.junit.Assert.assertEquals
import org.junit.Test

class ReceivedScannerTest {
  private var clock = 100_000L
  private var files = listOf<ReceivedScanner.Entry>()
  private val scanned = mutableListOf<List<String>>()
  private val scanner = ReceivedScanner(
    list = { files },
    scan = { scanned += it },
    now = { clock },
    settleMs = 2_000,
  )

  private fun entry(name: String, modified: Long, size: Long = 10) =
    ReceivedScanner.Entry("/Download/Velora/$name", name, modified, size)

  @Test
  fun aFileIsScannedOnceItHasStoppedChanging() {
    files = listOf(entry("photo.jpg", modified = clock - 500)) // still being written
    assertEquals(0, scanner.tick())

    clock += 2_000 // two seconds without a change
    assertEquals(1, scanner.tick())
    assertEquals(listOf(listOf("/Download/Velora/photo.jpg")), scanned)

    assertEquals("not scanned again while unchanged", 0, scanner.tick())
    assertEquals(1, scanned.size)
  }

  @Test
  fun aFileThatChangesAgainIsScannedAgain() {
    files = listOf(entry("video.mp4", modified = clock - 5_000, size = 100))
    scanner.tick()
    files = listOf(entry("video.mp4", modified = clock - 4_000, size = 120)) // replaced or grown
    assertEquals(1, scanner.tick())
    assertEquals(2, scanned.size)
  }

  @Test
  fun hiddenAndTemporaryFilesAreLeftAlone() {
    files = listOf(
      entry(".velora-probe-123", modified = clock - 9_000),
      entry("done.pdf", modified = clock - 9_000),
    )
    assertEquals(1, scanner.tick())
    assertEquals(listOf(listOf("/Download/Velora/done.pdf")), scanned)
  }

  @Test
  fun severalReadyFilesAreScannedInOneCall() {
    files = listOf(entry("a.txt", clock - 9_000), entry("b.txt", clock - 9_000), entry("c.txt", clock - 100))
    assertEquals(2, scanner.tick())
    assertEquals(1, scanned.size)
    assertEquals(2, scanned.single().size)
  }

  @Test
  fun aFailedScanIsTriedAgainOnTheNextTick() {
    var fail = true
    val tries = mutableListOf<List<String>>()
    val flaky = ReceivedScanner(
      list = { listOf(entry("x.bin", clock - 9_000)) },
      scan = { if (fail) throw IllegalStateException("scanner busy"); tries += it },
      now = { clock },
    )
    try {
      flaky.tick()
      throw AssertionError("the failure should have been thrown")
    } catch (e: IllegalStateException) {
      // expected
    }
    fail = false
    assertEquals(1, flaky.tick())
    assertEquals(1, tries.size)
  }

  @Test
  fun fileThatWasRemovedIsForgottenSoANewFileOfThatNameIsScanned() {
    files = listOf(entry("same.jpg", clock - 9_000, size = 10))
    scanner.tick()
    files = emptyList()
    scanner.tick()
    files = listOf(entry("same.jpg", clock - 9_000, size = 10)) // identical signature, but it was gone in between
    assertEquals(1, scanner.tick())
  }
}
