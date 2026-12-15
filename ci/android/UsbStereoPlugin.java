package __PACKAGE__;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.OutputStream;

/**
 * Rekam audio stereo (16-bit PCM) langsung dari Android AudioRecord,
 * dengan pilihan perangkat USB. Data dikirim ke halaman web lewat event "audio"
 * (base64, Int16 little-endian, interleaved).
 */
@CapacitorPlugin(
    name = "UsbStereo",
    permissions = { @Permission(alias = "mic", strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class UsbStereoPlugin extends Plugin {

    private AudioRecord rec;
    private Thread worker;
    private volatile boolean running = false;
    private AudioDeviceCallback deviceCb;

    @Override
    public void load() {
        try {
            AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            deviceCb = new AudioDeviceCallback() {
                @Override
                public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                    notifyListeners("devicechange", new JSObject());
                }

                @Override
                public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                    notifyListeners("devicechange", new JSObject());
                }
            };
            am.registerAudioDeviceCallback(deviceCb, new Handler(Looper.getMainLooper()));
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void handleOnDestroy() {
        stopInternal();
        try {
            AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (deviceCb != null) am.unregisterAudioDeviceCallback(deviceCb);
        } catch (Exception ignored) {
        }
    }

    private static boolean isUsb(AudioDeviceInfo d) {
        int t = d.getType();
        return t == AudioDeviceInfo.TYPE_USB_DEVICE || t == AudioDeviceInfo.TYPE_USB_HEADSET;
    }

    @PluginMethod
    public void listDevices(PluginCall call) {
        try {
            AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            JSArray arr = new JSArray();
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                JSObject o = new JSObject();
                o.put("id", d.getId());
                o.put("name", String.valueOf(d.getProductName()));
                o.put("usb", isUsb(d));
                o.put("type", d.getType());
                arr.put(o);
            }
            JSObject ret = new JSObject();
            ret.put("devices", arr);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("listDevices gagal: " + e.getMessage());
        }
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("mic") != PermissionState.GRANTED) {
            requestPermissionForAlias("mic", call, "micPermsCallback");
            return;
        }
        doStart(call);
    }

    @PermissionCallback
    private void micPermsCallback(PluginCall call) {
        if (getPermissionState("mic") == PermissionState.GRANTED) {
            doStart(call);
        } else {
            call.reject("Izin mikrofon ditolak", "PERMISSION_DENIED");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopInternal();
        call.resolve();
    }

    private AudioRecord tryCreate(int ch, int sr, AudioDeviceInfo dev) {
        int mask = (ch == 2) ? AudioFormat.CHANNEL_IN_STEREO : AudioFormat.CHANNEL_IN_MONO;
        int min = AudioRecord.getMinBufferSize(sr, mask, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) return null;
        int buf = Math.max(min * 2, sr * ch * 2 / 5); // sekitar 200 ms
        int[] sources = { MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.MIC };
        for (int src : sources) {
            AudioRecord r = null;
            try {
                r = new AudioRecord.Builder()
                    .setAudioSource(src)
                    .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sr)
                        .setChannelMask(mask)
                        .build())
                    .setBufferSizeInBytes(buf)
                    .build();
                if (r.getState() != AudioRecord.STATE_INITIALIZED) {
                    r.release();
                    continue;
                }
                if (dev != null) r.setPreferredDevice(dev);
                return r;
            } catch (Exception e) {
                if (r != null) {
                    try { r.release(); } catch (Exception ignored) { }
                }
            }
        }
        return null;
    }

    private synchronized void doStart(PluginCall call) {
        stopInternal();
        int reqId = call.getInt("deviceId", 0);
        int wantCh = call.getInt("channels", 2);
        int rate = call.getInt("sampleRate", 48000);

        AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        AudioDeviceInfo dev = null;
        AudioDeviceInfo[] ins = am.getDevices(AudioManager.GET_DEVICES_INPUTS);
        if (reqId > 0) {
            for (AudioDeviceInfo d : ins) {
                if (d.getId() == reqId) { dev = d; break; }
            }
        } else {
            for (AudioDeviceInfo d : ins) {
                if (isUsb(d)) { dev = d; break; }
            }
        }

        int[] chTry = (wantCh >= 2) ? new int[] { 2, 1 } : new int[] { 1 };
        int[] rateTry = (rate == 44100) ? new int[] { 44100, 48000 } : new int[] { rate, 44100 };

        AudioRecord r = null;
        int chOk = 0;
        int rateOk = 0;
        outer:
        for (int ch : chTry) {
            for (int sr : rateTry) {
                r = tryCreate(ch, sr, dev);
                if (r != null) {
                    chOk = ch;
                    rateOk = sr;
                    break outer;
                }
            }
        }
        if (r == null) {
            call.reject("Gagal membuka perangkat audio", "OPEN_FAILED");
            return;
        }

        try {
            r.startRecording();
        } catch (Exception e) {
            try { r.release(); } catch (Exception ignored) { }
            call.reject("Gagal memulai rekaman: " + e.getMessage(), "OPEN_FAILED");
            return;
        }
        if (r.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
            try { r.release(); } catch (Exception ignored) { }
            call.reject("Perangkat tidak mulai merekam", "OPEN_FAILED");
            return;
        }

        final AudioRecord fr = r;
        final int fch = chOk;
        final int frames = Math.max(512, rateOk / 25); // sekitar 40 ms
        final short[] sbuf = new short[frames * fch];
        final byte[] bbuf = new byte[sbuf.length * 2];

        running = true;
        rec = fr;
        worker = new Thread(new Runnable() {
            @Override
            public void run() {
                while (running) {
                    int n = fr.read(sbuf, 0, sbuf.length);
                    if (n < 0) {
                        running = false;
                        JSObject o = new JSObject();
                        o.put("code", n);
                        notifyListeners("ended", o);
                        break;
                    }
                    if (n == 0) {
                        try { Thread.sleep(5); } catch (InterruptedException ie) { break; }
                        continue;
                    }
                    for (int i = 0; i < n; i++) {
                        short s = sbuf[i];
                        bbuf[2 * i] = (byte) (s & 0xff);
                        bbuf[2 * i + 1] = (byte) ((s >> 8) & 0xff);
                    }
                    JSObject o = new JSObject();
                    o.put("d", Base64.encodeToString(bbuf, 0, n * 2, Base64.NO_WRAP));
                    o.put("n", n / fch);
                    notifyListeners("audio", o);
                }
            }
        }, "UsbStereoReader");
        worker.setPriority(Thread.MAX_PRIORITY);
        worker.start();

        AudioDeviceInfo routed = null;
        try { routed = fr.getRoutedDevice(); } catch (Exception ignored) { }
        AudioDeviceInfo shown = (routed != null) ? routed : dev;

        JSObject ret = new JSObject();
        ret.put("channels", chOk);
        ret.put("sampleRate", fr.getSampleRate());
        ret.put("deviceId", shown != null ? shown.getId() : 0);
        ret.put("deviceName", shown != null ? String.valueOf(shown.getProductName()) : "Mikrofon bawaan");
        ret.put("usb", shown != null && isUsb(shown));
        call.resolve(ret);
    }

    private synchronized void stopInternal() {
        running = false;
        AudioRecord r = rec;
        Thread t = worker;
        rec = null;
        worker = null;
        if (r != null) {
            try { r.stop(); } catch (Exception ignored) { }
        }
        if (t != null) {
            try { t.join(500); } catch (InterruptedException ignored) { }
        }
        if (r != null) {
            try { r.release(); } catch (Exception ignored) { }
        }
    }

    /** Simpan file (teks atau gambar) ke folder Download/MiniAudio. */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = call.getString("name", "file.txt");
        String mime = call.getString("mime", "application/octet-stream");
        String b64 = call.getString("data");
        if (b64 == null) {
            call.reject("data kosong");
            return;
        }
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            ContentValues v = new ContentValues();
            v.put(MediaStore.Downloads.DISPLAY_NAME, name);
            v.put(MediaStore.Downloads.MIME_TYPE, mime);
            v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MiniAudio");
            ContentResolver cr = getContext().getContentResolver();
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri == null) throw new Exception("tidak bisa membuat file");
            OutputStream os = cr.openOutputStream(uri);
            if (os == null) throw new Exception("tidak bisa membuka file");
            try {
                os.write(bytes);
            } finally {
                os.close();
            }
            JSObject ret = new JSObject();
            ret.put("path", "Download/MiniAudio/" + name);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Gagal menyimpan: " + e.getMessage());
        }
    }
}
