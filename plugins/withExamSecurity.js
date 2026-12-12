const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const KIOSK_MODULE_SRC = `package edu.tcc.entranceexam

import android.app.Activity
import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.os.Build
import android.os.PowerManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.net.Uri
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log
import java.net.Inet4Address
import java.net.NetworkInterface
import android.view.View
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * ExamKioskModule — Native Kiosk / Lock Task Mode bridge for MasterExam.
 *
 * Security features for personal (BYOD) student phones:
 * - Hides non-system overlay windows (chatheads, floating screens) via setHideOverlayWindows (API 31+).
 * - Filters touches when obscured (prevents tap-jacking / overlays).
 * - Window focus loss detection: if a student taps any floating screen/bubble, triggers onWindowFocusLost.
 * - startLockTask: Triggers Android Screen Pinning (locks status bar, quick settings, and navigation bar).
 * - stopLockTask: Unpins the app cleanly upon exam submission or termination.
 * - setImmersiveMode: Hides system status bar and navigation bar (Immersive Sticky Mode).
 */
class ExamKioskModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private val lockTaskHandler = Handler(Looper.getMainLooper())
    private var lockTaskMonitorRunning = false
    private var lastLockTaskPinned: Boolean? = null
    private var screenStateReceiver: BroadcastReceiver? = null
    private var screenWakeLock: PowerManager.WakeLock? = null
    private val lockTaskMonitor = object : Runnable {
        override fun run() {
            if (!lockTaskMonitorRunning) return
            if (isScreenOff || !isScreenInteractive(reactContext)) {
                // Display is off (power button / timeout). Some OEMs transiently
                // report LOCK_TASK_MODE_NONE here; do not latch or emit it. The
                // real state is compared again once the display is interactive.
                lockTaskHandler.postDelayed(this, 1000)
                return
            }
            val activity = reactContext.currentActivity
            val state = readLockTaskModeState(activity)
            val pinned = isAcceptedLockTaskState(state)
            if (!pinned && isWithinWakeGraceWindow()) {
                // Screen just turned back on; wait for Android / OEM to settle
                // Lock Task state before emitting an unpinned transition.
                lockTaskHandler.postDelayed(this, 300)
                return
            }
            val previous = lastLockTaskPinned
            if (previous == null || previous != pinned) {
                lastLockTaskPinned = pinned
                Log.i("EXAMDIAG", "lock_task_monitor state=$state pinned=$pinned initial=\${previous == null}")
                sendEvent("onLockTaskModeChanged", Arguments.createMap().apply {
                    putBoolean("pinned", pinned)
                    putInt("state", state)
                    putBoolean("initial", previous == null)
                })
            }
            lockTaskHandler.postDelayed(this, 1000)
        }
    }

    init {
        instance = this
    }

    override fun getName(): String = "ExamKioskModule"

    @Suppress("DEPRECATION")
    private fun wakeScreenImmediately() {
        try {
            val powerManager = reactContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
                ?: return
            releaseScreenWakeLock()
            val wakeLock = powerManager.newWakeLock(
                PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
                reactContext.packageName + ":ExamScreenWake"
            ).apply {
                setReferenceCounted(false)
                acquire(SCREEN_WAKE_LOCK_TIMEOUT_MS)
            }
            screenWakeLock = wakeLock
            Log.i("EXAMDIAG", "screen_wake_lock_acquired timeoutMs=$SCREEN_WAKE_LOCK_TIMEOUT_MS")
        } catch (e: Exception) {
            Log.w("EXAMDIAG", "screen_wake_lock_failed", e)
        }
    }

    private fun releaseScreenWakeLock() {
        val wakeLock = screenWakeLock ?: return
        screenWakeLock = null
        try {
            if (wakeLock.isHeld) {
                wakeLock.release()
            }
        } catch (_: Exception) {
            // Already released or timed out
        }
    }

    private fun registerScreenStateReceiver() {
        if (screenStateReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                when (intent?.action) {
                    Intent.ACTION_SCREEN_OFF -> {
                        isScreenOff = true
                        Log.i("EXAMDIAG", "screen_broadcast action=ACTION_SCREEN_OFF kioskActive=$isKioskActive")
                        if (isKioskActive) {
                            wakeScreenImmediately()
                            sendEvent("onScreenOffAttempt", Arguments.createMap().apply {
                                putDouble("timestamp", System.currentTimeMillis().toDouble())
                            })
                        }
                    }
                    Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                        isScreenOff = false
                        wakeGraceUntilMs = SystemClock.elapsedRealtime() + SCREEN_WAKE_GRACE_MS
                        Log.i("EXAMDIAG", "screen_broadcast action=\${intent.action}")
                    }
                }
            }
        }
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            if (Build.VERSION.SDK_INT >= 33) {
                reactContext.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                reactContext.registerReceiver(receiver, filter)
            }
            screenStateReceiver = receiver
        } catch (_: Exception) {
            screenStateReceiver = null
        }
    }

    private fun unregisterScreenStateReceiver() {
        val receiver = screenStateReceiver ?: return
        screenStateReceiver = null
        try {
            reactContext.unregisterReceiver(receiver)
        } catch (_: Exception) {
            // Already unregistered
        }
    }

    private fun unregisterScreenStateReceiverIfIdle() {
        if (!isKioskActive && !lockTaskMonitorRunning) {
            unregisterScreenStateReceiver()
        }
    }

    override fun invalidate() {
        isKioskActive = false
        lockTaskMonitorRunning = false
        lockTaskHandler.removeCallbacks(lockTaskMonitor)
        releaseScreenWakeLock()
        unregisterScreenStateReceiver()
        val activity = reactContext.currentActivity
        if (activity != null) {
            activity.runOnUiThread {
                applyAlwaysOnScreenFlags(activity, false)
            }
        }
        super.invalidate()
    }

    @ReactMethod
    fun startLockTaskMonitoring(promise: Promise) {
        lockTaskMonitorRunning = true
        isScreenOff = !isScreenInteractive(reactContext)
        registerScreenStateReceiver()
        lockTaskHandler.removeCallbacks(lockTaskMonitor)
        lastLockTaskPinned = null
        lockTaskHandler.post(lockTaskMonitor)
        promise.resolve(null)
    }

    @ReactMethod
    fun stopLockTaskMonitoring(promise: Promise) {
        lockTaskMonitorRunning = false
        lockTaskHandler.removeCallbacks(lockTaskMonitor)
        unregisterScreenStateReceiverIfIdle()
        lastLockTaskPinned = null
        promise.resolve(null)
    }

    companion object {
        private const val SCREEN_WAKE_GRACE_MS = 1500L
        private const val SCREEN_WAKE_LOCK_TIMEOUT_MS = 1500L
        private var instance: ExamKioskModule? = null
        var isKioskActive: Boolean = false
        @Volatile private var notificationPermissionRequested: Boolean = false
        @Volatile private var isScreenOff: Boolean = false
        @Volatile private var wakeGraceUntilMs: Long = 0L

        private fun isWithinWakeGraceWindow(): Boolean =
            SystemClock.elapsedRealtime() < wakeGraceUntilMs

        private fun readLockTaskModeState(activity: Activity?): Int {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || activity == null) {
                return android.app.ActivityManager.LOCK_TASK_MODE_NONE
            }
            return try {
                val manager = activity.getSystemService(android.content.Context.ACTIVITY_SERVICE)
                    as? android.app.ActivityManager
                manager?.lockTaskModeState ?: android.app.ActivityManager.LOCK_TASK_MODE_NONE
            } catch (_: Exception) {
                android.app.ActivityManager.LOCK_TASK_MODE_NONE
            }
        }

        private fun isAcceptedLockTaskState(state: Int): Boolean =
            state == android.app.ActivityManager.LOCK_TASK_MODE_LOCKED ||
                state == android.app.ActivityManager.LOCK_TASK_MODE_PINNED

        /** False while the display is off (power button or screen timeout). */
        fun isScreenInteractive(context: android.content.Context): Boolean =
            try {
                (context.getSystemService(android.content.Context.POWER_SERVICE) as? PowerManager)
                    ?.isInteractive ?: true
            } catch (_: Exception) {
                true
            }

        private fun emitLockTaskState(cause: String) {
            val module = instance ?: return
            val state = readLockTaskModeState(module.reactContext.currentActivity)
            val pinned = isAcceptedLockTaskState(state)
            val interactive = !isScreenOff && isScreenInteractive(module.reactContext)
            if (!pinned && (!interactive || isWithinWakeGraceWindow())) {
                // Suppress premature unpinned events while screen is off or waking up.
                Log.i("EXAMDIAG", "lock_task_check_suppressed cause=$cause state=$state interactive=$interactive")
                return
            }
            Log.i("EXAMDIAG", "lock_task_check cause=$cause state=$state pinned=$pinned interactive=$interactive")
            module.sendEvent("onLockTaskStateCheck", Arguments.createMap().apply {
                putBoolean("pinned", pinned)
                putInt("state", state)
                putString("cause", cause)
                putBoolean("interactive", interactive)
            })
        }

        fun onWindowFocusChanged(hasFocus: Boolean) {
            if (isKioskActive) {
                emitLockTaskState(if (hasFocus) "window_focus_gained" else "window_focus_lost")
                if (!hasFocus) {
                    // Focus was lost to an overlay, floating window, or notification shade!
                    instance?.sendEvent("onWindowFocusLost", null)
                } else {
                    // Focus was regained
                    instance?.sendEvent("onWindowFocusGained", null)
                }
            }
        }

        fun onActivityResumed() {
            val module = instance
            if (isScreenOff && module != null && isScreenInteractive(module.reactContext)) {
                isScreenOff = false
                wakeGraceUntilMs = SystemClock.elapsedRealtime() + SCREEN_WAKE_GRACE_MS
            }
            if (isKioskActive && module != null) {
                val activity = module.reactContext.currentActivity
                if (activity != null) {
                    activity.runOnUiThread {
                        module.applyAlwaysOnScreenFlags(activity, true)
                    }
                }
            }
            emitLockTaskState("activity_resumed")
        }
    }

    fun sendEvent(eventName: String, params: Any?) {
        try {
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        } catch (e: Exception) {
            // Context might be uninitialized or tearing down
        }
    }

    @ReactMethod
    fun startLockTask(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.resolve(null)
            return
        }
        activity.runOnUiThread {
            try {
                activity.startLockTask()
                isKioskActive = true
                registerScreenStateReceiver()
                applyOverlayProtections(activity, true)
                applyAlwaysOnScreenFlags(activity, true)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("LOCK_TASK_START_FAILED", e)
            }
        }
    }

    @ReactMethod
    fun pin(promise: Promise) {
        startLockTask(promise)
    }

    @ReactMethod
    fun stopLockTask(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            isKioskActive = false
            releaseScreenWakeLock()
            unregisterScreenStateReceiverIfIdle()
            promise.resolve(null)
            return
        }
        activity.runOnUiThread {
            try {
                val am = activity.getSystemService(android.content.Context.ACTIVITY_SERVICE)
                    as android.app.ActivityManager
                if (am.lockTaskModeState != android.app.ActivityManager.LOCK_TASK_MODE_NONE) {
                    activity.stopLockTask()
                }
                isKioskActive = false
                releaseScreenWakeLock()
                unregisterScreenStateReceiverIfIdle()
                applyOverlayProtections(activity, false)
                applyAlwaysOnScreenFlags(activity, false)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("LOCK_TASK_STOP_FAILED", e)
            }
        }
    }

    @ReactMethod
    fun unpin(promise: Promise) {
        stopLockTask(promise)
    }

    @ReactMethod
    fun setImmersiveMode(enabled: Boolean, promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            if (!enabled) {
                isKioskActive = false
                releaseScreenWakeLock()
                unregisterScreenStateReceiverIfIdle()
            }
            promise.resolve(null)
            return
        }
        activity.runOnUiThread {
            try {
                isKioskActive = enabled
                if (enabled) {
                    registerScreenStateReceiver()
                } else {
                    releaseScreenWakeLock()
                    unregisterScreenStateReceiverIfIdle()
                }
                applyOverlayProtections(activity, enabled)
                applyAlwaysOnScreenFlags(activity, enabled)

                val window = activity.window
                val insetsController = WindowCompat.getInsetsController(window, window.decorView)
                insetsController.systemBarsBehavior =
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE

                if (enabled) {
                    insetsController.hide(WindowInsetsCompat.Type.systemBars())
                } else {
                    insetsController.show(WindowInsetsCompat.Type.systemBars())
                }
                promise.resolve(null)
            } catch (e: Exception) {
                promise.resolve(null)
            }
        }
    }

    private fun applyOverlayProtections(activity: Activity, enable: Boolean) {
        try {
            val window = activity.window
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                window.setHideOverlayWindows(enable)
            }
            window.decorView.filterTouchesWhenObscured = enable
        } catch (e: Exception) {
            // ignore non-critical window exceptions
        }
    }

    @Suppress("DEPRECATION")
    private fun applyAlwaysOnScreenFlags(activity: Activity, enable: Boolean) {
        try {
            val window = activity.window
            if (enable) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    activity.setShowWhenLocked(true)
                    activity.setTurnScreenOn(true)
                } else {
                    window.addFlags(
                        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    )
                }
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    activity.setShowWhenLocked(false)
                    activity.setTurnScreenOn(false)
                } else {
                    window.clearFlags(
                        WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    )
                }
            }
        } catch (e: Exception) {
            // ignore non-critical window exceptions
        }
    }

    @ReactMethod
    fun blockMultiWindow(enabled: Boolean, promise: Promise) {
        promise.resolve(null)
    }

    // TEMPORARY DEBUG-ONLY: invoked only when EXAM_DIAGNOSTICS_ENABLED is true.
    @ReactMethod
    fun logExamDiagnostic(message: String) {
        val chunks = message.chunked(3000)
        chunks.forEachIndexed { index, chunk ->
            val part = if (chunks.size == 1) chunk else \"\${index + 1}/\${chunks.size} $chunk\"
            Log.i(\"EXAMDIAG\", part)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Keep for RN Event Emitter contract
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Keep for RN Event Emitter contract
    }

    @ReactMethod
    fun isLocked(promise: Promise) {
        try {
            val activity = reactContext.currentActivity
            if (activity == null) {
                promise.resolve(false)
                return
            }
            val state = readLockTaskModeState(activity)
            promise.resolve(isAcceptedLockTaskState(state))
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun getLockTaskModeState(promise: Promise) {
        promise.resolve(readLockTaskModeState(reactContext.currentActivity))
    }

    /** Distinguishes a display-off (power button) from an app switch or unpin. */
    @ReactMethod
    fun isInteractive(promise: Promise) {
        promise.resolve(isScreenInteractive(reactContext))
    }

    @ReactMethod
    fun isPinned(promise: Promise) {
        isLocked(promise)
    }

    @ReactMethod
    fun openWifiSettings(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.resolve(false)
            return
        }
        activity.runOnUiThread {
            try {
                val am = activity.getSystemService(android.content.Context.ACTIVITY_SERVICE)
                    as android.app.ActivityManager
                if (am.lockTaskModeState != android.app.ActivityManager.LOCK_TASK_MODE_NONE) {
                    sendEvent("onExpectedUnpin", Arguments.createMap().apply { putString("reason", "wifi_recovery") })
                    activity.stopLockTask()
                }
                isKioskActive = false
                releaseScreenWakeLock()
                unregisterScreenStateReceiverIfIdle()
                applyOverlayProtections(activity, false)
                applyAlwaysOnScreenFlags(activity, false)
                activity.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS))
                promise.resolve(true)
            } catch (e: Exception) {
                promise.reject("WIFI_SETTINGS_OPEN_FAILED", e)
            }
        }
    }

    @ReactMethod
    fun moveTaskToBackground(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.resolve(false)
            return
        }
        activity.runOnUiThread {
            try {
                promise.resolve(activity.moveTaskToBack(true))
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun getPreferredLanIp(promise: Promise) {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            val preferredPrefixes = listOf("wlan", "wifi", "ap", "swlan", "softap", "eth", "rndis")
            while (interfaces != null && interfaces.hasMoreElements()) {
                val networkInterface = interfaces.nextElement()
                val name = networkInterface.name.lowercase()
                if (!networkInterface.isUp || networkInterface.isLoopback ||
                    preferredPrefixes.none { name.startsWith(it) }) continue

                val addresses = networkInterface.inetAddresses
                while (addresses.hasMoreElements()) {
                    val address = addresses.nextElement()
                    if (address is Inet4Address && !address.isLoopbackAddress && !address.isLinkLocalAddress) {
                        val ip = address.hostAddress ?: continue
                        if (ip.startsWith("10.") || ip.startsWith("192.168.") ||
                            Regex("^172\\\\.(1[6-9]|2[0-9]|3[01])\\\\.").containsMatchIn(ip)) {
                            promise.resolve(ip)
                            return
                        }
                    }
                }
            }
            promise.resolve(null)
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun startExamHostService(promise: Promise) {
        startExamService(false, promise)
    }

    @ReactMethod
    fun startStudentExamService(promise: Promise) {
        startExamService(true, promise)
    }

    private fun startExamService(studentSession: Boolean, promise: Promise) {
        try {
            val activity = reactContext.currentActivity
            if (Build.VERSION.SDK_INT >= 33 && activity != null &&
                !ExamHostForegroundService.isRunning &&
                !notificationPermissionRequested &&
                reactContext.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notificationPermissionRequested = true
                activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 9778)
            }
            val intent = Intent(reactContext, ExamHostForegroundService::class.java)
                .putExtra(ExamHostForegroundService.EXTRA_STUDENT_SESSION, studentSession)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                reactContext.startForegroundService(intent)
            } else {
                reactContext.startService(intent)
            }
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("EXAM_HOST_SERVICE_START", e)
        }
    }

    @ReactMethod
    fun stopExamHostService(promise: Promise) {
        try {
            reactContext.stopService(Intent(reactContext, ExamHostForegroundService::class.java))
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("EXAM_HOST_SERVICE_STOP", e)
        }
    }

    @ReactMethod
    fun getExamHostServiceStatus(promise: Promise) {
        try {
            promise.resolve(Arguments.createMap().apply {
                putBoolean("running", ExamHostForegroundService.isRunning)
                putBoolean("partialWakeLockHeld", ExamHostForegroundService.isWakeLockHeld)
                putBoolean("wifiLockHeld", ExamHostForegroundService.isWifiLockHeld)
            })
        } catch (e: Exception) {
            promise.reject("EXAM_HOST_SERVICE_STATUS", e)
        }
    }

    @ReactMethod
    fun isIgnoringBatteryOptimizations(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                promise.resolve(true)
                return
            }
            val powerManager = reactContext.getSystemService(android.content.Context.POWER_SERVICE) as PowerManager
            promise.resolve(powerManager.isIgnoringBatteryOptimizations(reactContext.packageName))
        } catch (e: Exception) {
            promise.reject("BATTERY_OPTIMIZATION_STATUS", e)
        }
    }

    @ReactMethod
    fun requestBatteryOptimizationExemption(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                promise.resolve(true)
                return
            }
            val powerManager = reactContext.getSystemService(android.content.Context.POWER_SERVICE) as PowerManager
            if (powerManager.isIgnoringBatteryOptimizations(reactContext.packageName)) {
                promise.resolve(true)
                return
            }
            val activity = reactContext.currentActivity
            if (activity == null) {
                promise.resolve(false)
                return
            }
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + reactContext.packageName)
            )
            activity.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("BATTERY_OPTIMIZATION_REQUEST", e)
        }
    }
}
`;

const KIOSK_PACKAGE_SRC = `package edu.tcc.entranceexam

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class ExamKioskPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(ExamKioskModule(reactContext))
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
`;

const EXAM_HOST_SERVICE_SRC = `package edu.tcc.entranceexam

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/** Keeps the proctor LAN host process foreground-prioritized during a room. */
class ExamHostForegroundService : Service() {
    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        showOngoingNotification()
        acquireKeepAliveLocks()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            releaseKeepAliveLocks()
            isRunning = false
            stopForeground(true)
            stopSelf()
            return START_NOT_STICKY
        }
        showOngoingNotification(intent?.getBooleanExtra(EXTRA_STUDENT_SESSION, false) == true)
        if (wakeLock?.isHeld != true || wifiLock?.isHeld != true) {
            acquireKeepAliveLocks()
        } else {
            isRunning = true
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseKeepAliveLocks()
        isRunning = false
        super.onDestroy()
    }

    private fun acquireKeepAliveLocks() {
        try {
            val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "$packageName:ExamHostCpu"
            ).apply {
                setReferenceCounted(false)
                acquire()
            }
            isWakeLockHeld = wakeLock?.isHeld == true
        } catch (error: Exception) {
            isWakeLockHeld = false
            Log.w(TAG, "Could not acquire exam-host partial wake lock", error)
        }

        try {
            val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            wifiLock = wifiManager.createWifiLock(
                WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                "$packageName:ExamHostWifi"
            ).apply {
                setReferenceCounted(false)
                acquire()
            }
            isWifiLockHeld = wifiLock?.isHeld == true
        } catch (error: Exception) {
            isWifiLockHeld = false
            Log.w(TAG, "Could not acquire exam-host Wi-Fi lock", error)
        }

        isRunning = true
    }

    private fun releaseKeepAliveLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (error: Exception) {
            Log.w(TAG, "Could not release exam-host partial wake lock", error)
        } finally {
            wakeLock = null
            isWakeLockHeld = false
        }
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (error: Exception) {
            Log.w(TAG, "Could not release exam-host Wi-Fi lock", error)
        } finally {
            wifiLock = null
            isWifiLockHeld = false
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Active examination room",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps the local exam room available to connected student phones."
            setShowBadge(false)
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun showOngoingNotification(isStudentSession: Boolean = false) {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val pendingIntent = launchIntent?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            Notification.Builder(this)
        }
        val notification = builder
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(applicationInfo.loadLabel(packageManager))
            .setContentText(
                if (isStudentSession) "Exam active. Answers are saved on this phone."
                else "Room is active. Stay connected to exam Wi-Fi."
            )
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(pendingIntent)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    companion object {
        private const val TAG = "ExamHostService"
        const val ACTION_STOP = "edu.tcc.entranceexam.STOP_EXAM_HOST"
        const val EXTRA_STUDENT_SESSION = "student_exam_session"
        private const val CHANNEL_ID = "exam_room_host"
        private const val NOTIFICATION_ID = 9777
        @Volatile var isRunning = false
        @Volatile var isWakeLockHeld = false
        @Volatile var isWifiLockHeld = false
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
}
`;

/**
 * Hardens the Android exam build:
 * - resizeableActivity=false blocks split-screen / multi-window
 * - supportsPictureInPicture=false blocks PiP
 * - lockTaskMode=if_whitelisted enables silent kiosk on MDM / Device Owner
 * - HIDE_OVERLAY_WINDOWS permission hides chatheads and floating windows
 * - registers ExamKioskModule for immersive mode & screen pinning
 *
 * @param {import('@expo/config-plugins').ExpoConfig} config
 */
function withExamSecurity(config) {
  // 1. AndroidManifest hardening
  config = withAndroidManifest(config, (config) => {
    const manifest = config.modResults;
    const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);

    // Required for LAN peer exam hosting (HTTP on the proctor phone) and local API.
    mainApplication.$['android:usesCleartextTraffic'] = 'true';

    mainActivity.$['android:resizeableActivity'] = 'false';
    mainActivity.$['android:supportsPictureInPicture'] = 'false';

    // Keep the app available in Recent Apps outside an intentionally pinned exam.
    delete mainActivity.$['android:excludeFromRecents'];
    delete mainActivity.$['android:noHistory'];
    delete mainActivity.$['android:clearTaskOnLaunch'];
    delete mainActivity.$['android:finishOnTaskLaunch'];
    delete mainActivity.$['android:documentLaunchMode'];

    // Lock Task Mode — active only when the device is Device Owner / MDM whitelisted.
    // No-op on regular BYOD phones, but enables full kiosk lock on institution-managed devices.
    mainActivity.$['android:lockTaskMode'] = 'if_whitelisted';

    // Enforce singleTask so Recent Apps and unlock resumes cannot fan out extra exam windows.
    mainActivity.$['android:launchMode'] = 'singleTask';

    // Permission to hide all non-system overlay windows (chat heads, floating apps)
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.HIDE_OVERLAY_WINDOWS');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.WAKE_LOCK');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.ACCESS_WIFI_STATE');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.FOREGROUND_SERVICE');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.POST_NOTIFICATIONS');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.CHANGE_NETWORK_STATE');
    AndroidConfig.Permissions.addPermission(manifest, 'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS');

    const services = mainApplication.service ?? (mainApplication.service = []);
    if (!services.some((service) => service.$?.['android:name'] === '.ExamHostForegroundService')) {
      services.push({
        $: {
          'android:name': '.ExamHostForegroundService',
          'android:enabled': 'true',
          'android:exported': 'false',
          'android:foregroundServiceType': 'connectedDevice',
        },
      });
    }

    return config;
  });

  // 2. Ensure Kotlin files exist in android/app/src/main/java/edu/tcc/entranceexam/
  config = withDangerousMod(config, [
    'android',
    async (config) => {
      const targetDir = path.join(
        config.modRequest.platformProjectRoot,
        'app/src/main/java/edu/tcc/entranceexam'
      );
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const modulePath = path.join(targetDir, 'ExamKioskModule.kt');
      const packagePath = path.join(targetDir, 'ExamKioskPackage.kt');
      const servicePath = path.join(targetDir, 'ExamHostForegroundService.kt');
      const mainActivityPath = path.join(targetDir, 'MainActivity.kt');

      fs.writeFileSync(modulePath, KIOSK_MODULE_SRC, 'utf8');
      fs.writeFileSync(packagePath, KIOSK_PACKAGE_SRC, 'utf8');
      fs.writeFileSync(servicePath, EXAM_HOST_SERVICE_SRC, 'utf8');

      if (fs.existsSync(mainActivityPath)) {
        let activityContent = fs.readFileSync(mainActivityPath, 'utf8');
        if (!activityContent.includes('ExamKioskModule.onActivityResumed()')) {
          if (/override fun onResume\s*\(/.test(activityContent)) {
            activityContent = activityContent.replace(
              /(override fun onResume\s*\([^)]*\)\s*\{[\s\S]*?super\.onResume\(\))/,
              '$1\n      ExamKioskModule.onActivityResumed()'
            );
          } else {
            activityContent = activityContent.replace(
              /\}\s*$/,
              `  override fun onResume() {
      super.onResume()
      ExamKioskModule.onActivityResumed()
  }
}
`
            );
          }
        }
        if (!activityContent.includes('onWindowFocusChanged')) {
          activityContent = activityContent.replace(
            /\}\s*$/,
            `  override fun onWindowFocusChanged(hasFocus: Boolean) {
      super.onWindowFocusChanged(hasFocus)
      ExamKioskModule.onWindowFocusChanged(hasFocus)
  }
}
`
          );
        }
        // Write unconditionally so the onResume hook (post screen-on lock-task
        // check) is persisted even when onWindowFocusChanged already existed.
        fs.writeFileSync(mainActivityPath, activityContent, 'utf8');
      }

      return config;
    },
  ]);

  // 3. Register ExamKioskPackage in MainApplication.kt
  config = withMainApplication(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes('ExamKioskPackage')) {
      contents = contents.replace(
        /PackageList\(this\)\.packages\.apply\s*\{/,
        'PackageList(this).packages.apply {\n              add(ExamKioskPackage())'
      );
      config.modResults.contents = contents;
    }
    return config;
  });

  return config;
}

module.exports = withExamSecurity;
