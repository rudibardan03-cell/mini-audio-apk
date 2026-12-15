/* usb-stereo-shim.js
 * Dipakai hanya di dalam aplikasi Android (Capacitor). Di browser biasa tidak melakukan apa-apa.
 *
 * Tugasnya:
 *  1. navigator.mediaDevices.getUserMedia  -> ambil audio stereo dari plugin native (AudioRecord, USB)
 *  2. AudioContext.createMediaStreamSource -> sumber audio stereo yang diisi dari plugin
 *  3. navigator.mediaDevices.enumerateDevices -> daftar input milik Android (termasuk USB)
 *  4. unduhan <a download> dari blob      -> disimpan ke Download/MiniAudio
 *
 * Aplikasi HTML tidak perlu diubah. Kalau plugin gagal, otomatis kembali ke cara browser biasa.
 */
(function () {
  'use strict';

  var installed = false;

  function toast(msg) {
    try {
      var d = document.createElement('div');
      d.textContent = msg;
      d.style.cssText = 'position:fixed;left:12px;right:12px;bottom:18px;z-index:2147483647;background:#222;color:#fff;' +
        'padding:10px 14px;border-radius:10px;font:14px system-ui,sans-serif;text-align:center;opacity:.95';
      (document.body || document.documentElement).appendChild(d);
      setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 3500);
    } catch (e) { /* abaikan */ }
  }

  /* ---------- worklet sumber audio (ring buffer + resample linear) ---------- */
  var WK = [
    "class UsbSrc extends AudioWorkletProcessor {",
    "  constructor(o) {",
    "    super();",
    "    var p = (o && o.processorOptions) || {};",
    "    this.inRate = p.inRate || 48000;",
    "    this.M = (1 << 17) - 1;",
    "    this.L = new Float32Array(this.M + 1);",
    "    this.R = new Float32Array(this.M + 1);",
    "    this.w = 0; this.r = 0; this.primed = false;",
    "    this.target = Math.round(this.inRate * 0.12);",
    "    this.maxBuf = Math.round(this.inRate * 0.5);",
    "    var self = this;",
    "    this.port.onmessage = function (e) {",
    "      var d = e.data, l = d.l, r = d.r, n = l.length;",
    "      for (var i = 0; i < n; i++) { self.L[(self.w + i) & self.M] = l[i]; self.R[(self.w + i) & self.M] = r[i]; }",
    "      self.w += n;",
    "      if (self.w - self.r > self.maxBuf) { self.r = self.w - self.target; }",
    "    };",
    "  }",
    "  process(inputs, outputs) {",
    "    var out = outputs[0], oL = out[0], oR = out[1] || out[0], n = oL.length;",
    "    var buffered = this.w - this.r;",
    "    if (!this.primed) { if (buffered >= this.target) this.primed = true; else return true; }",
    "    var err = (buffered - this.target) / (this.inRate * 0.05);",
    "    if (err > 1) err = 1; else if (err < -1) err = -1;",
    "    var step = (this.inRate / sampleRate) * (1 + 0.001 * err);",
    "    for (var i = 0; i < n; i++) {",
    "      if (this.w - this.r < 2) { this.primed = false; break; }",
    "      var idx = Math.floor(this.r), f = this.r - idx;",
    "      var a = idx & this.M, b = (idx + 1) & this.M;",
    "      oL[i] = this.L[a] * (1 - f) + this.L[b] * f;",
    "      oR[i] = this.R[a] * (1 - f) + this.R[b] * f;",
    "      this.r += step;",
    "    }",
    "    return true;",
    "  }",
    "}",
    "registerProcessor('usb-stereo-src', UsbSrc);"
  ].join('\n');

  function install(P) {
    if (installed) return;
    installed = true;
    var md = navigator.mediaDevices;
    if (!md) { return; }

    var origGUM = md.getUserMedia ? md.getUserMedia.bind(md) : null;
    var origEnum = md.enumerateDevices ? md.enumerateDevices.bind(md) : null;

    var STATE = { sess: 0, channels: 2, rate: 48000, info: null, tracks: [], sources: [] };
    var modUrl = null;
    var modByCtx = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

    function ensureModule(ctx) {
      var p = modByCtx && modByCtx.get(ctx);
      if (p) return p;
      if (!modUrl) modUrl = URL.createObjectURL(new Blob([WK], { type: 'application/javascript' }));
      p = ctx.audioWorklet.addModule(modUrl);
      if (modByCtx) modByCtx.set(ctx, p);
      return p;
    }

    /* ---------- data audio dari native ---------- */
    function s16(bin, k) {
      var v = bin.charCodeAt(k) | (bin.charCodeAt(k + 1) << 8);
      return (v & 0x8000 ? v - 0x10000 : v) / 32768;
    }
    function onAudio(ev) {
      if (!ev || !ev.d) return;
      var bin = atob(ev.d), ch = STATE.channels;
      var frames = ch === 2 ? (bin.length >> 2) : (bin.length >> 1);
      var l = new Float32Array(frames), r = new Float32Array(frames);
      for (var i = 0; i < frames; i++) {
        if (ch === 2) { l[i] = s16(bin, i * 4); r[i] = s16(bin, i * 4 + 2); }
        else { l[i] = r[i] = s16(bin, i * 2); }
      }
      for (var k = 0; k < STATE.sources.length; k++) {
        var s = STATE.sources[k];
        if (s.w && !s.dead) s.w.port.postMessage({ l: l.slice(), r: r.slice() });
      }
    }

    function killSources() {
      for (var i = 0; i < STATE.sources.length; i++) {
        var s = STATE.sources[i];
        s.dead = true;
        if (s.w) { try { s.w.disconnect(); } catch (e) { } }
      }
      STATE.sources = [];
    }

    function endTracks(fire) {
      var list = STATE.tracks;
      STATE.tracks = [];
      list.forEach(function (t) {
        if (t.readyState === 'ended') return;
        t.readyState = 'ended';
        if (fire) {
          try { if (typeof t.onended === 'function') t.onended({ type: 'ended', target: t }); } catch (e) { }
          (t._l.ended || []).slice().forEach(function (f) { try { f({ type: 'ended', target: t }); } catch (e) { } });
        }
      });
    }

    function onEnded() {
      killSources();
      endTracks(true);
    }

    var listenersReady = null;
    function ensureListeners() {
      if (listenersReady) return listenersReady;
      listenersReady = Promise.all([
        Promise.resolve(P.addListener('audio', onAudio)),
        Promise.resolve(P.addListener('ended', onEnded)),
        Promise.resolve(P.addListener('devicechange', function () {
          try { md.dispatchEvent(new Event('devicechange')); } catch (e) { }
        }))
      ]);
      return listenersReady;
    }

    /* ---------- track & stream palsu ---------- */
    function makeStream(info, sess) {
      var track = {
        kind: 'audio',
        id: 'usbstereo-' + info.deviceId + '-' + sess,
        label: info.deviceName + (info.usb ? ' (USB)' : ''),
        enabled: true, muted: false, readyState: 'live', onended: null,
        _l: {}, _sess: sess,
        getSettings: function () {
          return {
            deviceId: String(info.deviceId), groupId: '', channelCount: info.channels,
            sampleRate: info.sampleRate, sampleSize: 16, latency: 0,
            echoCancellation: false, noiseSuppression: false, autoGainControl: false
          };
        },
        getCapabilities: function () {
          return { channelCount: { min: 1, max: 2 }, sampleRate: { min: info.sampleRate, max: info.sampleRate } };
        },
        getConstraints: function () { return {}; },
        applyConstraints: function () { return Promise.resolve(); },
        addEventListener: function (t, f) { (this._l[t] = this._l[t] || []).push(f); },
        removeEventListener: function (t, f) {
          var a = this._l[t]; if (!a) return;
          var i = a.indexOf(f); if (i >= 0) a.splice(i, 1);
        },
        dispatchEvent: function () { return true; },
        clone: function () { return this; },
        stop: function () {
          if (this.readyState === 'ended') return;
          this.readyState = 'ended';
          var i = STATE.tracks.indexOf(this);
          if (i >= 0) STATE.tracks.splice(i, 1);
          if (this._sess === STATE.sess && STATE.tracks.length === 0) {
            killSources();
            Promise.resolve(P.stop()).catch(function () { });
          }
        }
      };
      STATE.tracks.push(track);
      return {
        __usbStereo: true, id: 'usbstereo-' + sess, active: true,
        getTracks: function () { return [track]; },
        getAudioTracks: function () { return [track]; },
        getVideoTracks: function () { return []; },
        getTrackById: function (id) { return id === track.id ? track : null; },
        addTrack: function () { }, removeTrack: function () { },
        clone: function () { return this; },
        addEventListener: function () { }, removeEventListener: function () { }, dispatchEvent: function () { return true; }
      };
    }

    /* ---------- createMediaStreamSource ---------- */
    var proto = (window.AudioContext || window.webkitAudioContext || {}).prototype;
    var origCMSS = proto && proto.createMediaStreamSource;
    if (origCMSS) {
      proto.createMediaStreamSource = function (stream) {
        if (!(stream && stream.__usbStereo)) return origCMSS.apply(this, arguments);
        var ctx = this;
        var out = ctx.createGain();
        out.channelCount = 2; out.channelCountMode = 'explicit'; out.channelInterpretation = 'discrete';
        var rec = { w: null, dead: false };
        STATE.sources.push(rec);
        ensureModule(ctx).then(function () {
          if (rec.dead) return;
          var w = new AudioWorkletNode(ctx, 'usb-stereo-src', {
            numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
            processorOptions: { inRate: STATE.rate }
          });
          w.connect(out);
          rec.w = w;
        }).catch(function (e) { console.error('[usb-stereo] worklet gagal', e); toast('Worklet audio gagal: ' + (e && e.message || e)); });
        return out;
      };
    }

    /* ---------- getUserMedia ---------- */
    function pickId(a) {
      var d = a && a.deviceId;
      if (!d) return 0;
      if (typeof d === 'string') d = { exact: d };
      var v = d.exact !== undefined ? d.exact : d.ideal;
      if (Array.isArray(v)) v = v[0];
      v = String(v == null ? '' : v);
      return /^\d+$/.test(v) ? parseInt(v, 10) : 0;
    }
    function wantChannels(a) {
      var c = a && a.channelCount;
      if (c == null) return 1;
      if (typeof c === 'number') return c >= 2 ? 2 : 1;
      var v = c.exact !== undefined ? c.exact : (c.ideal !== undefined ? c.ideal : c.min);
      return v >= 2 ? 2 : 1;
    }

    if (origGUM) {
      md.getUserMedia = function (constraints) {
        if (!constraints || !constraints.audio) return origGUM(constraints);
        var a = constraints.audio === true ? {} : constraints.audio;
        return ensureListeners().then(function () {
          return P.start({ deviceId: pickId(a), channels: wantChannels(a), sampleRate: 48000 });
        }).then(function (info) {
          killSources();
          endTracks(false);
          STATE.sess++;
          STATE.channels = info.channels;
          STATE.rate = info.sampleRate;
          STATE.info = info;
          return makeStream(info, STATE.sess);
        }).catch(function (e) {
          var code = e && (e.code || e.errorMessage || e.message) || '';
          if (String(code).indexOf('PERMISSION_DENIED') >= 0 || /izin/i.test(String(e && e.message))) {
            var err = new Error('Izin mikrofon ditolak');
            err.name = 'NotAllowedError';
            throw err;
          }
          console.warn('[usb-stereo] plugin native gagal, pakai cara browser biasa:', e);
          toast('USB stereo native gagal, memakai mode browser (mono).');
          return origGUM(constraints);
        });
      };
    }

    /* ---------- enumerateDevices ---------- */
    if (origEnum) {
      md.enumerateDevices = function () {
        return Promise.resolve(P.listDevices()).then(function (r) {
          var list = [];
          ((r && r.devices) || []).forEach(function (d) {
            list.push({
              deviceId: String(d.id), kind: 'audioinput', groupId: d.usb ? 'usb' : 'builtin',
              label: String(d.name) + (d.usb ? ' (USB)' : ''),
              toJSON: function () { return { deviceId: String(d.id), kind: 'audioinput', label: String(d.name) }; }
            });
          });
          return origEnum().then(function (all) {
            all.forEach(function (x) { if (x.kind !== 'audioinput') list.push(x); });
            return list;
          }, function () { return list; });
        }).catch(function () { return origEnum(); });
      };
    }

    /* ---------- unduhan blob -> Download/MiniAudio ---------- */
    function saveBlobUrl(url, name) {
      name = String(name || 'file').replace(/[\\/:*?"<>|]+/g, '_');
      fetch(url).then(function (r) { return r.blob(); }).then(function (b) {
        return new Promise(function (res, rej) {
          var fr = new FileReader();
          fr.onload = function () { res(String(fr.result).split(',')[1] || ''); };
          fr.onerror = rej;
          fr.readAsDataURL(b);
        }).then(function (b64) {
          return P.saveFile({ name: name, mime: b.type || 'application/octet-stream', data: b64 });
        });
      }).then(function (r) {
        toast('Tersimpan: ' + ((r && r.path) || name));
      }).catch(function (e) {
        toast('Gagal menyimpan: ' + ((e && e.message) || e));
      });
    }

    var AP = window.HTMLAnchorElement && window.HTMLAnchorElement.prototype;
    if (AP && P.saveFile) {
      var origClick = AP.click;
      AP.click = function () {
        if (this.hasAttribute('download') && /^blob:/.test(this.href)) {
          saveBlobUrl(this.href, this.getAttribute('download'));
          return;
        }
        return origClick.apply(this, arguments);
      };
      document.addEventListener('click', function (ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
        if (a && /^blob:/.test(a.href)) {
          ev.preventDefault(); ev.stopPropagation();
          saveBlobUrl(a.href, a.getAttribute('download'));
        }
      }, true);
    }

    window.__usbStereo = { ready: true };
    try { setTimeout(function () { md.dispatchEvent(new Event('devicechange')); }, 0); } catch (e) { }
  }

  /* ---------- mulai: tunggu jembatan Capacitor siap ---------- */
  function boot() {
    var Cap = window.Capacitor;
    if (!Cap) return false;
    var native = Cap.isNativePlatform ? Cap.isNativePlatform() : (Cap.getPlatform ? Cap.getPlatform() !== 'web' : false);
    if (!native) return true; // browser biasa: tidak melakukan apa-apa
    var P = null;
    try {
      P = (Cap.Plugins && Cap.Plugins.UsbStereo) || (Cap.registerPlugin ? Cap.registerPlugin('UsbStereo') : null);
    } catch (e) { P = null; }
    if (!P) {
      window.__usbStereo = { ready: false, reason: 'plugin tidak ditemukan' };
      setTimeout(function () { toast('Plugin USB stereo tidak ditemukan, memakai mode browser (mono).'); }, 800);
      return true;
    }
    install(P);
    return true;
  }

  if (!boot()) {
    var tries = 0;
    var iv = setInterval(function () {
      if (boot() || ++tries > 60) clearInterval(iv);
    }, 100);
  }
})();


/* Tombol kembali ke menu utama (tidak muncul di index.html) */
(function () {
  var path = location.pathname.split('/').pop();
  if (path === '' || path === 'index.html') return;
  function add() {
    if (document.getElementById('mat-back-btn')) return;
    var a = document.createElement('a');
    a.id = 'mat-back-btn';
    a.href = 'index.html';
    a.textContent = '\u2190 Menu';
    a.style.cssText = 'position:fixed;left:8px;bottom:calc(8px + env(safe-area-inset-bottom,0px));z-index:2147483647;' +
      'background:rgba(31,111,235,.92);color:#fff;font:600 13px system-ui,sans-serif;padding:8px 14px;' +
      'border-radius:999px;text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.35)';
    document.body.appendChild(a);
  }
  if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
})();
