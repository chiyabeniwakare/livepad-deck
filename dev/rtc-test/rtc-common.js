// LIVEPAD 返し0 試作：送る側・受け取る側で共通のもの
//   ・OBS WebSocket（v5）につなぎ、BroadcastCustomEvent で合図をやりとりする
//   ・WebRTC の音を高音質のステレオにする（Opus 510kbps）
'use strict';

const RTC_APP = 'livepad-rtc';

async function rtcSha256Base64(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  let bin = '';
  new Uint8Array(buf).forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

/** OBS WebSocket の小さな窓口。onSignal にはほかの人からの合図（自分の分は来ない）が届く */
class ObsLink {
  constructor({ url, password, me, onStatus, onSignal }) {
    this.url = url;
    this.password = password || '';
    this.me = me;
    this.onStatus = onStatus || (() => {});
    this.onSignal = onSignal || (() => {});
    this.ws = null;
    this.pending = new Map();
    this.n = 0;
    this.ready = false;
  }

  open() {
    this.close();
    let ws;
    try { ws = new WebSocket(this.url, 'obswebsocket.json'); } catch (err) { this.onStatus('error', 'アドレスの形が正しくありません（例：ws://127.0.0.1:4455）'); return; }
    this.ws = ws;
    this.onStatus('connecting', 'OBSにつないでいます…');
    ws.onmessage = async (ev) => {
      if (this.ws !== ws) return;
      let m;
      try { m = JSON.parse(ev.data); } catch (err) { return; }
      const d = m.d || {};
      if (m.op === 0) {
        let authentication;
        if (d.authentication) {
          if (!this.password) { this.onStatus('auth', 'パスワードを入れてください'); ws.close(); return; }
          const secret = await rtcSha256Base64(this.password + d.authentication.salt);
          authentication = await rtcSha256Base64(secret + d.authentication.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, authentication, eventSubscriptions: 1 /* General（CustomEvent を受け取る） */ } }));
      } else if (m.op === 2) {
        this.ready = true;
        this.onStatus('connected', 'OBSにつながりました');
      } else if (m.op === 5) {
        const e = d.eventData || {};
        if (d.eventType === 'CustomEvent' && e.app === RTC_APP && e.from !== this.me) this.onSignal(e);
      } else if (m.op === 7) {
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId);
        const st = d.requestStatus || {};
        if (st.result) p.resolve(d.responseData || {});
        else { const err = new Error(st.comment || `OBSのエラー（${st.code}）`); err.code = st.code; p.reject(err); }
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ready = false;
      this.ws = null;
      this.pending.forEach(p => p.reject(new Error('OBSとの接続が切れました')));
      this.pending.clear();
      this.onStatus(ev.code === 4009 ? 'auth' : 'closed', ev.code === 4009 ? 'パスワードが違います' : 'OBSとの接続が切れました');
    };
  }

  close() {
    if (this.ws) { const ws = this.ws; this.ws = null; try { ws.close(); } catch (err) { /* もう閉じている */ } }
    this.ready = false;
  }

  request(requestType, requestData = {}) {
    if (!this.ws || !this.ready) return Promise.reject(new Error('OBSにつながっていません'));
    const requestId = `r${++this.n}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  /** 合図を送る（OBSにつながっているほかの人全員に届く） */
  signal(msg) {
    return this.request('BroadcastCustomEvent', { eventData: { app: RTC_APP, from: this.me, ...msg } }).catch(() => {});
  }
}

/** Opus を高音質のステレオにする（相手から来た説明書きを書き換えてから受け取る） */
function rtcTuneOpus(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) => {
    const p = {};
    params.split(';').forEach((kv) => { const [k, v] = kv.trim().split('='); if (k) p[k] = v; });
    Object.assign(p, { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: '510000', maxplaybackrate: '48000', useinbandfec: '1', usedtx: '0' });
    return `a=fmtp:${pt} ${Object.entries(p).map(([k, v]) => `${k}=${v}`).join(';')}`;
  });
}

/** 自分の場所の候補が出そろうまで待つ（同じPCの中なのですぐ終わる。最大2秒） */
function rtcWaitIce(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, 2000);
    function done() { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); resolve(); }
    function check() { if (pc.iceGatheringState === 'complete') done(); }
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** 音の大きさ（dB） */
function rtcLevelDb(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  const rms = Math.sqrt(s / buf.length);
  return rms > 0 ? Math.max(-90, 20 * Math.log10(rms)) : -90;
}
