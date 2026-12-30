package com.klaragraff.lantern

import android.content.Intent
import android.net.Uri
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.after
import org.mockito.Mockito.mock
import org.mockito.Mockito.timeout
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`

/** Tauri creates one plugin per process, with the first activity, and Rust registers once. */
class BookIntakePluginTest {
  @get:Rule val cache = TemporaryFolder()

  /** The queue is the process's: leave no earlier test's plugin listening. */
  @After fun detach() = BookIntakeIntents.listen {}

  private val activity = mock(AppCompatActivity::class.java)
  private val channel = mock(Channel::class.java)
  private val invoke = mock(Invoke::class.java)

  private fun plugin(): BookIntakePlugin {
    `when`(activity.cacheDir).thenReturn(cache.root)
    `when`(activity.packageName).thenReturn("com.klaragraff.lantern")
    `when`(invoke.parseArgs(OpenHandlerArgs::class.java))
      .thenReturn(OpenHandlerArgs().apply { handler = channel })
    return BookIntakePlugin(activity)
  }

  private fun openIntent(authority: String = "media"): Intent {
    val uri = mock(Uri::class.java)
    `when`(uri.scheme).thenReturn("content")
    `when`(uri.authority).thenReturn(authority)
    return mock(Intent::class.java).apply {
      `when`(action).thenReturn(Intent.ACTION_VIEW)
      `when`(data).thenReturn(uri)
    }
  }

  private fun verifyDeliveredOnce(intent: Intent) {
    verify(channel, timeout(5000)).send(any(JSObject::class.java) ?: JSObject())
    // One book in it, read from its intent once.
    verify(intent).data
    // One delivery: no second copy follows from another delivery thread.
    verify(channel, after(500).times(1)).send(any(JSObject::class.java) ?: JSObject())
  }

  @Test fun bookOpenedBeforeRustListensIsDeliveredOnceItDoes() {
    val intent = openIntent()
    val plugin = plugin()
    BookIntakeIntents.offer(intent)
    plugin.setOpenHandler(invoke)
    verifyDeliveredOnce(intent)
  }

  @Test fun booksOpenedBeforeThePluginExistsAreAllDelivered() {
    val first = openIntent()
    val second = openIntent()
    BookIntakeIntents.offer(first)
    BookIntakeIntents.offer(second)
    plugin().setOpenHandler(invoke)
    verifyDeliveredOnce(first)
    verify(second).data
  }

  @Test fun providerNamesAreComparedExactly() {
    plugin().setOpenHandler(invoke)
    val own = listOf("com.klaragraff.lantern.fileprovider", "10@com.klaragraff.lantern.fileprovider")
      .map { openIntent(it) }
    own.forEach { BookIntakeIntents.offer(it) }
    own.forEach { verify(it).data }
    verify(channel, after(500).never()).send(any(JSObject::class.java) ?: JSObject())
    val other = openIntent("10@media")
    BookIntakeIntents.offer(other)
    verifyDeliveredOnce(other)
  }

  @Test fun activityRecreatedBeforeRustListensLosesNoBook() {
    val intent = openIntent()
    val plugin = plugin()
    BookIntakeIntents.offer(intent)
    `when`(activity.isDestroyed).thenReturn(true)
    plugin.onDestroy(activity)
    plugin.setOpenHandler(invoke)
    verify(invoke).resolve()
    verifyDeliveredOnce(intent)
  }

  @Test fun bookOfferedByARecreatedActivityIsDelivered() {
    val intent = openIntent()
    val plugin = plugin()
    plugin.setOpenHandler(invoke)
    `when`(activity.isDestroyed).thenReturn(true)
    plugin.onDestroy(activity)
    BookIntakeIntents.offer(intent)
    verifyDeliveredOnce(intent)
  }
}
