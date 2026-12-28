package local.posplatform.phone;

import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** From Android 17 an app has to ask before it may reach a computer on the same Wi-Fi, which is all this app does. */
@CapacitorPlugin(name = "StoreNetwork", permissions = { @Permission(alias = "local", strings = { "android.permission.ACCESS_LOCAL_NETWORK" }) })
public class StoreNetworkPlugin extends Plugin {
    @PluginMethod
    public void allow(PluginCall call) {
        if (Build.VERSION.SDK_INT < 37 || getPermissionState("local") == PermissionState.GRANTED) answer(call, true);
        else requestPermissionForAlias("local", call, "asked");
    }

    @PermissionCallback
    private void asked(PluginCall call) {
        answer(call, getPermissionState("local") == PermissionState.GRANTED);
    }

    private void answer(PluginCall call, boolean ok) {
        JSObject r = new JSObject();
        r.put("allowed", ok);
        call.resolve(r);
    }
}
