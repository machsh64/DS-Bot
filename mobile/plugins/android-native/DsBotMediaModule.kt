package io.github.fei2411.dsbot.system

import android.content.ContentValues
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Keeps a photo in the phone's gallery through MediaStore. From Android 10 on that
 * needs no storage permission: the app writes its own row and nothing else can read
 * it until the row leaves IS_PENDING. Older Android has no such path here, and the
 * phone app offers its share sheet there instead of asking for a storage permission.
 */
class DsBotMediaModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  companion object {
    const val NAME = "DsBotMedia"
    private const val ALBUM = "DS Bot"
    private val executor = Executors.newSingleThreadExecutor()
  }

  override fun getName(): String = NAME

  @ReactMethod
  fun saveImage(base64: String, name: String, mime: String, promise: Promise) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      promise.reject("unsupported", "Android 10 or later is needed to save into the gallery")
      return
    }
    if (!mime.startsWith("image/")) {
      promise.reject("unsupported-format", "Only images can be saved into the gallery")
      return
    }
    executor.execute {
      try {
        val bytes = Base64.decode(base64, Base64.DEFAULT)
        if (bytes.isEmpty()) throw IOException("The photo has no data")
        val resolver = reactApplicationContext.contentResolver
        val values = ContentValues().apply {
          put(MediaStore.Images.Media.DISPLAY_NAME, name)
          put(MediaStore.Images.Media.MIME_TYPE, mime)
          put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/$ALBUM")
          put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
          ?: throw IOException("The gallery did not accept the photo")
        try {
          val out = resolver.openOutputStream(uri) ?: throw IOException("The gallery did not open the photo")
          out.use { it.write(bytes) }
          values.clear()
          values.put(MediaStore.Images.Media.IS_PENDING, 0)
          resolver.update(uri, values, null, null)
        } catch (error: Exception) {
          // A half-written row would show in the gallery as an empty photo.
          runCatching { resolver.delete(uri, null, null) }
          throw error
        }
        promise.resolve(uri.toString())
      } catch (error: Exception) {
        promise.reject("save-failed", error.message, error)
      }
    }
  }
}
