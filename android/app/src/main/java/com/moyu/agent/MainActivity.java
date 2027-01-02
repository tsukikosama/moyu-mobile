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

    @Override
    public void onResume() {
        super.onResume();
        KeepAliveWsService.setNativeActivityForeground(true);
    }

    @Override
    public void onPause() {
        KeepAliveWsService.setNativeActivityForeground(false);
        super.onPause();
    }

    @Override
    public void onStop() {
        KeepAliveWsService.setNativeActivityForeground(false);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        KeepAliveWsService.setNativeActivityForeground(false);
        super.onDestroy();
    }
}
