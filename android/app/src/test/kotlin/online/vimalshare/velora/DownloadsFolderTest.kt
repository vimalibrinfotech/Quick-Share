package online.vimalshare.velora

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class DownloadsFolderTest {
  private lateinit var root: File
  private val reasons = mutableListOf<String>()

  @Before
  fun setUp() {
    root = Files.createTempDirectory("velora-downloads").toFile()
  }

  @After
  fun tearDown() {
    root.deleteRecursively()
  }

  @Test
  fun usesAVeloraFolderInsideDownloadsWhenItCanWriteThere() {
    val downloads = File(root, "Download").apply { mkdirs() }
    val fallback = File(root, "private")
    val chosen = DownloadsFolder.choose(downloads, fallback) { reasons += it }

    assertEquals(File(downloads, "Velora"), chosen)
    assertTrue(chosen.isDirectory)
    assertTrue("nothing is logged on success", reasons.isEmpty())
    assertFalse("the fallback is not even created", fallback.exists())
  }

  @Test
  fun theProbeLeavesNoFileBehindAndKeepsExistingFiles() {
    val downloads = File(root, "Download").apply { mkdirs() }
    val folder = File(downloads, "Velora").apply { mkdirs() }
    File(folder, "photo.jpg").writeText("already received")

    DownloadsFolder.choose(downloads, File(root, "private"))

    assertEquals(listOf("photo.jpg"), folder.list()!!.toList())
    assertEquals("already received", File(folder, "photo.jpg").readText())
  }

  @Test
  fun fallsBackToThePrivateFolderAndSaysWhyWhenDownloadsCannotBeWritten() {
    // A plain file where the Downloads folder should be: nothing can be created inside it.
    val downloads = File(root, "Download").apply { writeText("not a folder") }
    val fallback = File(root, "private")
    val chosen = DownloadsFolder.choose(downloads, fallback) { reasons += it }

    assertEquals(fallback, chosen)
    assertTrue("the private folder exists so the server can use it", fallback.isDirectory)
    assertEquals(1, reasons.size)
    assertTrue(reasons.single(), reasons.single().contains("Velora"))
  }
}
