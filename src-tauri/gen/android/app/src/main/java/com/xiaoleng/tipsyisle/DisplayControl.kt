package com.xiaoleng.tipsyisle

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class ImmersiveArgs {
    var hidden: Boolean = false
}

@TauriPlugin
class DisplayControl(private val activity: Activity) : Plugin(activity) {
    @Command
    fun setImmersive(invoke: Invoke) {
        val args = invoke.parseArgs(ImmersiveArgs::class.java)
        activity.runOnUiThread {
            (activity as? MainActivity)?.setImmersiveStatusBar(args.hidden)
            invoke.resolve()
        }
    }
}
