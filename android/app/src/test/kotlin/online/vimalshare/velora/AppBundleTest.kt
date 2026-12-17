package online.vimalshare.velora

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class AppBundleTest {
  @get:Rule val tmp = TemporaryFolder()

  private fun zipOf(vararg files: Pair<String, String>): ByteArray {
    val out = ByteArrayOutputStream()
    ZipOutputStream(out).use { z ->
      for ((name, text) in files) {
        z.putNextEntry(ZipEntry(name))
        z.write(text.toByteArray())
        z.closeEntry()
      }
    }
    return out.toByteArray()
  }

  private fun opener(bytes: ByteArray) = { ByteArrayInputStream(bytes) }

  @Test
  fun sha256MatchesTheKnownValueForAbc() {
    val hash = AppBundle.sha256(ByteArrayInputStream("abc".toByteArray()))
    assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", hash)
  }

  @Test
  fun extractWritesNestedFiles() {
    val into = File(tmp.root, "app")
    val zip = zipOf("server/local.mjs" to "server", "out/_next/static/a.js" to "js")
    val count = AppBundle.extract(ByteArrayInputStream(zip), into)
    assertEquals(2, count)
    assertEquals("server", File(into, "server/local.mjs").readText())
    assertEquals("js", File(into, "out/_next/static/a.js").readText())
  }

  @Test
  fun extractRefusesAnEntryThatEscapesTheFolder() {
    val into = File(tmp.root, "app")
    val zip = zipOf("fine.txt" to "ok", "../evil.txt" to "bad")
    assertThrows(SecurityException::class.java) { AppBundle.extract(ByteArrayInputStream(zip), into) }
    assertFalse("nothing may be written outside the folder", File(tmp.root, "evil.txt").exists())
  }

  @Test
  fun installUnpacksOnceAndThenSkipsWhileTheZipIsUnchanged() {
    val dir = File(tmp.root, "velora")
    val zip = zipOf("out/index.html" to "v1")
    assertTrue(AppBundle.install(opener(zip), dir))
    assertEquals("v1", File(dir, "out/index.html").readText())
    File(dir, "marker.txt").writeText("still here")
    assertFalse("same zip: no second unpack", AppBundle.install(opener(zip), dir))
    assertTrue(File(dir, "marker.txt").exists())
  }

  @Test
  fun installReplacesTheOldFilesWhenTheZipChanges() {
    val dir = File(tmp.root, "velora")
    AppBundle.install(opener(zipOf("old.txt" to "1")), dir)
    assertTrue(AppBundle.install(opener(zipOf("new.txt" to "2")), dir))
    assertTrue(File(dir, "new.txt").exists())
    assertFalse("files of the old version are gone", File(dir, "old.txt").exists())
    assertFalse("no leftover work folder", File(tmp.root, "velora.new").exists())
  }

  @Test
  fun aBadZipLeavesTheWorkingInstallUntouched() {
    val dir = File(tmp.root, "velora")
    AppBundle.install(opener(zipOf("good.txt" to "1")), dir)
    assertThrows(SecurityException::class.java) {
      AppBundle.install(opener(zipOf("../evil.txt" to "bad")), dir)
    }
    assertEquals("1", File(dir, "good.txt").readText())
    assertFalse(File(tmp.root, "velora.new").exists())
  }
}
