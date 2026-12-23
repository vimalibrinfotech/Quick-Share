package online.vimalshare.velora

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IdlePolicyTest {
  private val minute = 60_000L
  private val policy = IdlePolicy(limitMs = 30 * minute)
  private val start = 1_000_000L

  private fun stop(
    now: Long,
    lastGuestAt: Long = 0,
    lastScreenAt: Long = 0,
    screenOpen: Boolean = false,
  ) = policy.shouldStop(startedAt = start, lastGuestAt = lastGuestAt, lastScreenAt = lastScreenAt, screenOpen = screenOpen, now = now)

  @Test
  fun keepsSharingWhileTheLimitIsNotPassed() {
    assertFalse(stop(now = start + 10 * minute))
    assertFalse("exactly at the limit is still fine", stop(now = start + 30 * minute))
  }

  @Test
  fun stopsOnceNothingHasHappenedForLongerThanTheLimit() {
    assertTrue(stop(now = start + 30 * minute + 1))
  }

  @Test
  fun aGuestDoingSomethingStartsTheCountAgain() {
    val guest = start + 25 * minute
    assertFalse(stop(now = start + 50 * minute, lastGuestAt = guest))
    assertTrue(stop(now = guest + 30 * minute + 1, lastGuestAt = guest))
  }

  @Test
  fun theMomentTheScreenWasClosedCountsAsActivity() {
    val closed = start + 40 * minute
    assertFalse(stop(now = closed + 20 * minute, lastScreenAt = closed))
    assertTrue(stop(now = closed + 30 * minute + 1, lastScreenAt = closed))
  }

  @Test
  fun neverStopsWhileTheAppIsOnScreen() {
    assertFalse(stop(now = start + 500 * minute, screenOpen = true))
  }

  @Test
  fun aTimeFromAnEarlierRunDoesNotCount() {
    // activity.json can only hold an older time than the service start: the start time wins.
    assertFalse(stop(now = start + 10 * minute, lastGuestAt = 5))
  }

  @Test
  fun readsTheTimeFromActivityJson() {
    assertEquals(1_700_000_123_456L, ActivityFile.at("""{"at":1700000123456}"""))
    assertEquals(0L, ActivityFile.at(null))
    assertEquals(0L, ActivityFile.at(""))
    assertEquals(0L, ActivityFile.at("{broken"))
    assertEquals(0L, ActivityFile.at("""{"other":1}"""))
  }
}
