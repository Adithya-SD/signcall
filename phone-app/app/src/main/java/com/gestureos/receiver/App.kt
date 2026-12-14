package com.gestureos.receiver

import android.app.Application

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        val prefs = Prefs(this)
        AlertStore.attach(prefs)
        Notifications.ensureChannels(this)
    }
}
