package __PACKAGE__;

import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(UsbStereoPlugin.class);
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        // Tombol/gestur Kembali: dari halaman alat -> menu utama; dari menu utama -> keluar.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge().getWebView();
                String url = wv.getUrl();
                String seg = null;
                if (url != null) {
                    Uri u = Uri.parse(url);
                    seg = u.getLastPathSegment();
                    if (seg != null && !"index.html".equals(seg)) {
                        wv.loadUrl(u.getScheme() + "://" + u.getAuthority() + "/index.html");
                        return;
                    }
                }
                finish();
            }
        });
    }
}
