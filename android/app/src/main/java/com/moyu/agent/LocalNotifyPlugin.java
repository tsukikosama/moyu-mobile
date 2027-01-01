package com.moyu.agent;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(
        name = "LocalNotify",
        permissions = {
                @Permission(
                        alias = "notifications",
                        strings = { Manifest.permission.POST_NOTIFICATIONS }
                )
        }
)
public class LocalNotifyPlugin extends Plugin {
    private static final String CHANNEL_ID = "moyu_agent_notify";
    private static final String CHANNEL_NAME = "对话与任务通知";
    private static final String CHANNEL_DESC = "Agent 对话回复与任务状态变更提醒";
    private static final String EXTRA_TASK_ID = "moyu_notify_task_id";
    private static final String EXTRA_SPACE_ID = "moyu_notify_space_id";
    private static final AtomicInteger NEXT_ID = new AtomicInteger(1000);

    @Override
    public void load() {
        ensureChannel();
        if (getActivity() != null && getActivity().getIntent() != null) {
            emitTapFromIntent(getActivity().getIntent());
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent != null) {
            emitTapFromIntent(intent);
        }
    }

    private void emitTapFromIntent(Intent intent) {
        String taskId = intent.getStringExtra(EXTRA_TASK_ID);
        if (taskId == null || taskId.isEmpty()) {
            return;
        }
        String spaceId = intent.getStringExtra(EXTRA_SPACE_ID);
        intent.removeExtra(EXTRA_TASK_ID);
        intent.removeExtra(EXTRA_SPACE_ID);

        JSObject data = new JSObject();
        data.put("taskId", taskId);
        data.put("spaceId", spaceId != null ? spaceId : "");
        notifyListeners("notificationTap", data, true);
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        Context context = getContext();
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        if (manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription(CHANNEL_DESC);
        channel.enableVibration(true);
        channel.enableLights(true);
        manager.createNotificationChannel(channel);
    }

    private boolean isNotificationGranted() {
        Context context = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    @PluginMethod
    public void checkPermission(PluginCall call) {
        boolean granted = isNotificationGranted();
        JSObject result = new JSObject();
        result.put("granted", granted);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            PermissionState state = getPermissionState("notifications");
            result.put("state", granted ? "granted" : (state != null ? state.toString() : "prompt"));
        } else {
            result.put("state", granted ? "granted" : "denied");
        }
        call.resolve(result);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (isNotificationGranted()) {
                JSObject result = new JSObject();
                result.put("granted", true);
                call.resolve(result);
                return;
            }
            requestPermissionForAlias("notifications", call, "notificationsPermsCallback");
            return;
        }
        JSObject result = new JSObject();
        result.put("granted", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        call.resolve(result);
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", isNotificationGranted());
        call.resolve(result);
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Context context = getContext();
        try {
            Intent intent = new Intent();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
            } else {
                intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(android.net.Uri.parse("package:" + context.getPackageName()));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {
            // Ignore settings launch failure
        }
        call.resolve();
    }

    @PluginMethod
    public void show(PluginCall call) {
        ensureChannel();
        if (!isNotificationGranted()) {
            JSObject result = new JSObject();
            result.put("shown", false);
            result.put("reason", "permission_denied");
            call.resolve(result);
            return;
        }

        String title = call.getString("title", "Moyu Agent");
        String body = call.getString("body", "");
        String taskId = call.getString("taskId", "");
        String spaceId = call.getString("spaceId", "");

        Context context = getContext();
        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (taskId != null && !taskId.isEmpty()) {
            launchIntent.putExtra(EXTRA_TASK_ID, taskId);
        }
        if (spaceId != null && !spaceId.isEmpty()) {
            launchIntent.putExtra(EXTRA_SPACE_ID, spaceId);
        }

        int notifyId = NEXT_ID.incrementAndGet();
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(
                context,
                notifyId,
                launchIntent,
                pendingFlags
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title != null && !title.isEmpty() ? title : "Moyu Agent")
                .setContentText(body != null ? body : "")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body != null ? body : ""))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

        try {
            NotificationManagerCompat.from(context).notify(notifyId, builder.build());
            JSObject result = new JSObject();
            result.put("shown", true);
            result.put("id", notifyId);
            call.resolve(result);
        } catch (SecurityException e) {
            JSObject result = new JSObject();
            result.put("shown", false);
            result.put("reason", "security_exception");
            call.resolve(result);
        }
    }
}
