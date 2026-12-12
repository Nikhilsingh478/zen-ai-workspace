package com.aimatrix.app

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Restarts JarvisService automatically after device reboot or app update
 * if the user previously had always-on Jarvis enabled.
 */
class JarvisBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }

        val prefs = context.getSharedPreferences(JarvisService.PREFS_NAME, Context.MODE_PRIVATE)
        val enabled = prefs.getBoolean(JarvisService.KEY_SERVICE_ENABLED, false)
        if (!enabled) return

        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            Log.w("JarvisBootReceiver", "RECORD_AUDIO not granted — skipping auto-start")
            return
        }

        try {
            val serviceIntent = Intent(context, JarvisService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent)
            } else {
                context.startService(serviceIntent)
            }
            Log.i("JarvisBootReceiver", "Auto-started JarvisService after $action")
        } catch (e: Exception) {
            Log.e("JarvisBootReceiver", "Failed to auto-start JarvisService: ${e.message}")
        }
    }
}
