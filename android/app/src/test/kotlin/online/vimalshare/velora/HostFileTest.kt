package online.vimalshare.velora

import org.junit.Assert.assertEquals
import org.junit.Test

class HostFileTest {
  private val me = 4321

  @Test
  fun noFileMeansWaiting() {
    assertEquals(HostState.Waiting, HostFile.parse(null, me))
    assertEquals(HostState.Waiting, HostFile.parse("  ", me))
  }

  @Test
  fun aServerThatIsListeningIsReady() {
    val text = """{"pid":4321,"port":4242,"url":"http://127.0.0.1:4242/#host=abc"}"""
    assertEquals(HostState.Ready("http://127.0.0.1:4242/#host=abc", 4242), HostFile.parse(text, me))
  }

  @Test
  fun aFileFromAnotherProcessIsStaleAndIgnored() {
    // A restart gives the app a new pid; the old file still holds the old secret.
    val old = """{"pid":999,"port":4242,"url":"http://127.0.0.1:4242/#host=old"}"""
    assertEquals(HostState.Waiting, HostFile.parse(old, me))
    val oldError = """{"pid":999,"error":"boom"}"""
    assertEquals(HostState.Waiting, HostFile.parse(oldError, me))
  }

  @Test
  fun aStartupFailureCarriesItsMessage() {
    assertEquals(HostState.Failed("port in use"), HostFile.parse("""{"pid":4321,"error":"port in use"}""", me))
  }

  @Test
  fun aFailureWrittenByTheAppReadsBackAsFailed() {
    val text = HostFile.failure(me, "Could not unpack \"velora-app.zip\"")
    assertEquals(HostState.Failed("Could not unpack \"velora-app.zip\""), HostFile.parse(text, me))
  }

  @Test
  fun writeReplacesTheFileWholeAndLeavesNoTemporaryFile() {
    val dir = java.nio.file.Files.createTempDirectory("velora-host").toFile()
    try {
      val file = java.io.File(dir, "data/" + HostFile.NAME)
      HostFile.write(file, """{"pid":1,"error":"old"}""")
      HostFile.write(file, HostFile.failure(me, "new"))
      assertEquals(HostState.Failed("new"), HostFile.parse(file.readText(), me))
      assertEquals(listOf(HostFile.NAME), file.parentFile!!.list()!!.toList())
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun unreadableOrIncompleteFilesMeanWaiting() {
    assertEquals(HostState.Waiting, HostFile.parse("{not json", me))
    assertEquals(HostState.Waiting, HostFile.parse("""{"pid":4321}""", me))
    assertEquals(HostState.Waiting, HostFile.parse("""{"pid":4321,"port":4242}""", me))
    assertEquals(HostState.Waiting, HostFile.parse("""{"port":4242,"url":"http://127.0.0.1:4242/"}""", me))
  }
}
