package com.moyu.agent;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(MeetingAsrPlugin.class);
        registerPlugin(LocalNotifyPlugin.class);
        registerPlugin(KeepAliveWsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
