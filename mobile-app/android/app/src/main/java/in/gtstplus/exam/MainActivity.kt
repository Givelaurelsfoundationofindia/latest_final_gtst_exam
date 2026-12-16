package `in`.gtstplus.exam

import android.app.ActivityManager
import android.os.Build
import android.os.Bundle
import android.content.Context
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {

  override fun onCreate(savedInstanceState: Bundle?) {
    // Set the theme before onCreate for Expo splash screen support.
    setTheme(R.style.AppTheme)

    // Prevent split-screen and multi-window where supported.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      setRequestedOrientation(
        android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LOCKED
      )
    }

    // Start React Native activity.
    super.onCreate(null)
  }

  override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean) {
    super.onMultiWindowModeChanged(isInMultiWindowMode)

    if (isInMultiWindowMode && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      moveTaskToFront()
    }
  }

  private fun moveTaskToFront() {
    val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    am.appTasks?.firstOrNull()?.moveToFront()
  }

  override fun getMainComponentName(): String = "main"

  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(
      this,
      BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
      object : DefaultReactActivityDelegate(
        this,
        mainComponentName,
        fabricEnabled
      ) {}
    )
  }

  override fun invokeDefaultOnBackPressed() {
    if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
      if (!moveTaskToBack(false)) {
        super.invokeDefaultOnBackPressed()
      }
      return
    }

    super.invokeDefaultOnBackPressed()
  }
}
