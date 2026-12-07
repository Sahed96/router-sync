// Router Sync engine (React Native) — JavaScript port of the classic
// LuCI (C6U) protocol used by the Mercusys MR80X panel. Wire behaviour is
// identical to the verified Node version. Pure-JS crypto (node-forge +
// crypto-js) so it runs inside Expo Go. Read-only.
import forge from 'node-forge';
import CryptoJS from 'crypto-js';

export const C64_MAC = '40-ED-00-54-6D-BD';

function md5hex(s) {
  return CryptoJS.MD5(s).toString();
}

// RSA PKCS#1 v1.5 encryption with a raw (n, e) public key given as hex.
// Built key objects are cached: rebuilding them for every operation is
// slow in pure JS, and each login/refresh performs many RSA operations.
const rsaKeyCache = new Map();
function rsaEncryptHex(text, nnHex, eeHex) {
  let pub = rsaKeyCache.get(nnHex);
  if (!pub) {
    const n = new forge.jsbn.BigInteger(nnHex, 16);
    const e = new forge.jsbn.BigInteger(eeHex, 16);
    pub = forge.pki.rsa.setPublicKey(n, e);
    if (rsaKeyCache.size > 4) rsaKeyCache.clear();
    rsaKeyCache.set(nnHex, pub);
  }
  const enc = pub.encrypt(text, 'RSAES-PKCS1-V1_5');
  return forge.util.bytesToHex(enc);
}

class AesSession {
  constructor() {
    // The panel protocol uses the hex text of 8 random bytes as a
    // 16-character ASCII AES-128 key and IV.
    this.key = forge.util.bytesToHex(forge.random.getBytesSync(8));
    this.iv = forge.util.bytesToHex(forge.random.getBytesSync(8));
  }
  encrypt(text) {
    const enc = CryptoJS.AES.encrypt(text, CryptoJS.enc.Utf8.parse(this.key), {
      iv: CryptoJS.enc.Utf8.parse(this.iv),
      mode: CryptoJS.mode.CBC,
      padding: CryptoJS.pad.Pkcs7,
    });
    return enc.ciphertext.toString(CryptoJS.enc.Base64);
  }
  decrypt(b64) {
    const dec = CryptoJS.AES.decrypt(
      { ciphertext: CryptoJS.enc.Base64.parse(b64) },
      CryptoJS.enc.Utf8.parse(this.key),
      {
        iv: CryptoJS.enc.Utf8.parse(this.iv),
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7,
      });
    return dec.toString(CryptoJS.enc.Utf8);
  }
  // The signature string is RSA-encrypted in 53-character chunks.
  signature(seq, isLogin, hash, nn, ee) {
    const s = isLogin
      ? `k=${this.key}&i=${this.iv}&h=${hash}&s=${seq}`
      : `h=${hash}&s=${seq}`;
    let sign = '';
    for (let pos = 0; pos < s.length; pos += 53) {
      sign += rsaEncryptHex(s.slice(pos, pos + 53), nn, ee);
    }
    return sign;
  }
}

export class RouterClient {
  constructor(host, pass, username = 'admin') {
    this.host = host.replace(/\/$/, '');
    this.password = pass;
    this.username = username;
    this.stok = '';
    this.sysauth = null;
    this.logged = false;
    this.seq = null;
    this.nn = '';
    this.ee = '';
    this.pwdNN = '';
    this.pwdEE = '';
    this.aes = new AesSession();
    this.referer = `${this.host}/webpages/index.html`;
  }

  _prepare(dataStr, isLogin) {
    const enc = this.aes.encrypt(dataStr);
    const hash = md5hex(this.username + this.password);
    const sign = this.aes.signature(
      parseInt(this.seq, 10) + enc.length, isLogin, hash, this.nn, this.ee);
    return `sign=${encodeURIComponent(sign)}&data=${encodeURIComponent(enc)}`;
  }

  async _requestKeys() {
    const res = await fetch(
      `${this.host}/cgi-bin/luci/;stok=/login?form=keys&operation=read`,
      { method: 'POST' });
    const j = JSON.parse(await res.text());
    this.pwdNN = j.data.password[0];
    this.pwdEE = j.data.password[1];
  }

  async _requestSeq() {
    const res = await fetch(
      `${this.host}/cgi-bin/luci/;stok=/login?form=auth&operation=read`,
      { method: 'POST' });
    const j = JSON.parse(await res.text());
    this.seq = j.data.seq;
    this.nn = j.data.key[0];
    this.ee = j.data.key[1];
  }

  async _tryLogin() {
    const crypted = rsaEncryptHex(this.password, this.pwdNN, this.pwdEE);
    const body = this._prepare(
      `operation=login&password=${crypted}&confirm=true`, true);
    const res = await fetch(
      `${this.host}/cgi-bin/luci/;stok=/login?form=login`,
      {
        method: 'POST',
        headers: {
          Referer: this.referer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
    const text = await res.text();
    return { res, text };
  }

  async authorize() {
    let stage = 'keys';
    try {
      if (!this.pwdNN) await this._requestKeys();
      stage = 'seq';
      if (this.seq === null || this.seq === '') await this._requestSeq();
      stage = 'login';
      return await this._authorizeInner();
    } catch (e) {
      throw new Error(`${stage}: ${e && e.message ? e.message : e}`);
    }
  }

  async _authorizeInner() {
    let { res, text } = await this._tryLogin();
    let ok = true;
    try { JSON.parse(text); } catch { ok = false; }
    if (!ok || res.status === 403) {
      // Classic LuCI behaviour: refresh keys and retry once.
      await this._requestKeys();
      await this._requestSeq();
      ({ res, text } = await this._tryLogin());
    }

    let cookieHeader = '';
    if (typeof res.headers.getSetCookie === 'function') {
      cookieHeader = res.headers.getSetCookie().join('; ');
    } else if (typeof res.headers.get === 'function') {
      cookieHeader = res.headers.get('set-cookie') || '';
    }
    if (!cookieHeader && res.headers && res.headers.map) {
      const sc = res.headers.map['set-cookie'];
      cookieHeader = Array.isArray(sc) ? sc.join('; ') : (sc || '');
    }
    const m = /sysauth=([^;]+)/.exec(cookieHeader);
    if (m) this.sysauth = m[1];

    const j = JSON.parse(text);
    const dec = JSON.parse(this.aes.decrypt(j.data));
    const stok = dec && dec.data ? dec.data.stok : null;
    if (!stok) {
      throw new Error('Login failed — check the password and try again.');
    }
    this.stok = stok;
    this.logged = true;
    return true;
  }

  // Form params move into the URL; the body becomes a JSON object
  // before encryption (same as the reference implementation).
  async request(path, dataStr, ignoreResponse = false) {
    if (!this.logged) throw new Error('Not authorised');
    let p = path;
    let d = dataStr;
    if (typeof d === 'string' && d.includes('=')) {
      const obj = {};
      for (const pair of d.split('&')) {
        const idx = pair.indexOf('=');
        if (idx < 0) continue;
        const k = decodeURIComponent(pair.slice(0, idx));
        const v = decodeURIComponent(pair.slice(idx + 1));
        obj[k] = v;
        if (!p.includes(`${k}=`)) p += `&${k}=${v}`;
      }
      d = JSON.stringify(obj);
    }
    const body = this._prepare(d, false);
    const res = await fetch(
      `${this.host}/cgi-bin/luci/;stok=${this.stok}/${p}`,
      {
        method: 'POST',
        headers: {
          Referer: this.referer,
          Origin: this.host,
          'Content-Type': 'application/json',
          Cookie: `sysauth=${this.sysauth}`,
        },
        body,
      });
    if (ignoreResponse) return null;
    const j = JSON.parse(await res.text());
    if (typeof j.data === 'string') {
      const dec = JSON.parse(this.aes.decrypt(j.data));
      if (dec.success && 'data' in dec) return dec.data;
      throw new Error('Router returned an error response.');
    }
    return j;
  }

  async _getStatusRaw() {
    const main = await this.request(
      'admin/status?form=all&operation=read', 'operation=read');
    let perf = null;
    if (main && (main.mem_usage == null || main.cpu_usage == null)) {
      try {
        perf = await this.request(
          'admin/status?form=perf&operation=read', 'operation=read');
      } catch { /* perf form unsupported */ }
    }
    let smart = null;
    try {
      smart = await this.request(
        'admin/smart_network?form=game_accelerator', 'operation=loadDevice');
    } catch { /* smart network unsupported */ }
    let internet = null;
    try {
      internet = await this.request(
        'admin/status?form=internet', 'operation=read');
    } catch { /* internet form unsupported */ }
    return { main, perf, smart, internet };
  }

  // Parsed, UI-ready status. Raw router responses are never stored.
  async getStatus() {
    const raw = await this._getStatusRaw();
    const m = raw.main || {};
    if (raw.perf) {
      if (m.cpu_usage == null) m.cpu_usage = raw.perf.cpu_usage;
      if (m.mem_usage == null) m.mem_usage = raw.perf.mem_usage;
    }
    const smartByMac = {};
    if (Array.isArray(raw.smart)) {
      for (const r of raw.smart) {
        if (r && r.mac) smartByMac[String(r.mac).toUpperCase()] = r;
      }
    }
    const devices = [];
    const seen = new Set();
    const push = (name, ip, macRaw, type, smart) => {
      const mac = String(macRaw || '').toUpperCase();
      if (!mac || seen.has(mac)) return;
      seen.add(mac);
      const s = smart || smartByMac[mac] || {};
      devices.push({
        mac,
        name: name || s.deviceName || 'Unknown device',
        ip: ip || s.ip || '',
        type: type || s.deviceTag || '',
        downBps: s.downloadSpeed || 0,
        upBps: s.uploadSpeed || 0,
        trafficBytes: s.trafficUsage || 0,
        onlineSec: s.onlineTime || 0,
        signal: typeof s.signal === 'number' ? s.signal : null,
        deviceType: s.deviceType || null,
        isC64: mac === C64_MAC,
      });
    };
    (m.access_devices_wired || []).forEach((d) =>
      push(d.hostname, d.ipaddr, d.macaddr, 'wired'));
    (m.access_devices_wireless_host || []).forEach((d) =>
      push(d.hostname, d.ipaddr, d.macaddr, d.wire_type));
    (m.access_devices_wireless_guest || []).forEach((d) =>
      push(d.hostname, d.ipaddr, d.macaddr, d.wire_type));
    // Devices only present in the smart list (with live traffic data).
    for (const mac of Object.keys(smartByMac)) {
      const s = smartByMac[mac];
      if (s.onlineTime) push(s.deviceName, s.ip, mac, s.deviceTag, s);
    }
    return {
      internetStatus: raw.internet ? raw.internet.internet_status : null,
      wanIp: m.wan_ipv4_ipaddr || null,
      connType: m.wan_ipv4_conntype || null,
      gateway: m.wan_ipv4_gateway || null,
      dns: [m.wan_ipv4_pridns, m.wan_ipv4_snddns].filter(Boolean),
      uptimeSec: m.wan_ipv4_uptime != null ? Number(m.wan_ipv4_uptime) : null,
      cpuPct: m.cpu_usage != null ? Math.round(m.cpu_usage * 100) : null,
      memPct: m.mem_usage != null ? Math.round(m.mem_usage * 100) : null,
      wifi: {
        ssid2g: m.wireless_2g_ssid || null,
        ssid5g: m.wireless_5g_ssid || null,
        on2g: m.wireless_2g_enable === 'on',
        on5g: m.wireless_5g_enable === 'on',
        ch2g: m.wireless_2g_current_channel || m.wireless_2g_channel || null,
        ch5g: m.wireless_5g_current_channel || m.wireless_5g_channel || null,
        guestOn: m.guest_2g_enable === 'on' || m.guest_5g_enable === 'on',
      },
      devices,
    };
  }

  // One fast CPU/memory sample for the live graph. Prefers the light
  // perf form; if this firmware answers it without values, falls back
  // to the main status form (CPU/memory values only, nothing else is
  // parsed from it). Returns { cpu, mem, fast } or null on failure.
  async getPerfSample() {
    if (this._perfFormOk !== false) {
      try {
        const d = await this.request('admin/status?form=perf', 'operation=read');
        if (d && (d.cpu_usage != null || d.mem_usage != null)) {
          this._perfFormOk = true;
          this._perfFails = 0;
          return {
            cpu: d.cpu_usage != null ? Math.round(d.cpu_usage * 100) : null,
            mem: d.mem_usage != null ? Math.round(d.mem_usage * 100) : null,
            fast: true,
          };
        }
        this._perfFormOk = false; // answered, but no CPU/memory values
      } catch {
        this._perfFails = (this._perfFails || 0) + 1;
        if (this._perfFails >= 3) this._perfFormOk = false;
        if (this._perfFormOk !== false) return null; // retry perf next tick
      }
    }
    try {
      const m = await this.request(
        'admin/status?form=all&operation=read', 'operation=read');
      if (!m) return null;
      return {
        cpu: m.cpu_usage != null ? Math.round(m.cpu_usage * 100) : null,
        mem: m.mem_usage != null ? Math.round(m.mem_usage * 100) : null,
        fast: false,
      };
    } catch { return null; }
  }

  async getFirmware() {
    try {
      const d = await this.request('admin/firmware?form=upgrade', 'operation=read');
      if (!d) return null;
      return {
        model: d.model || null,
        hardware: d.hardware_version || null,
        firmware: d.firmware_version || null,
      };
    } catch {
      return null;
    }
  }

  async getPorts() {
    try {
      const d = await this.request('admin/status?form=router', 'operation=read');
      if (!d) return [];
      const rows = Array.isArray(d) ? d : [d];
      const ports = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const name = String(row.name || '').toLowerCase();
        if (/^wan\d*$/.test(name) || /^lan\d+$/.test(name)) {
          ports.push({
            name: name.toUpperCase(),
            status: row.status || null,
            speed: row.speed != null ? Number(row.speed) : null,
            duplex: row.duplex || null,
          });
        }
      }
      return ports;
    } catch {
      return [];
    }
  }

  // Load-style tables come back either as a bare list or wrapped in an
  // envelope object; normalise both shapes to a row array.
  _rows(data, key) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      if (key && Array.isArray(data[key])) return data[key];
      if (Array.isArray(data.list)) return data.list;
    }
    return [];
  }

  async getDhcpLeases() {
    try {
      const d = await this.request('admin/dhcps?form=client', 'operation=load');
      return this._rows(d, 'dhcp_clients').map((r) => ({
        name: r.name || '',
        mac: r.macaddr || '',
        ip: r.ipaddr || '',
        lease: r.leasetime != null ? r.leasetime : null,
      }));
    } catch { return []; }
  }

  async getReservations() {
    try {
      const d = await this.request('admin/dhcps?form=reservation', 'operation=load');
      return this._rows(d, 'list').map((r) => ({
        name: r.comment || r.hostname || '',
        mac: r.mac || '',
        ip: r.ip || '',
        enabled: r.enable === 'on' || r.enable === true,
      }));
    } catch { return []; }
  }

  async getPortForwards() {
    try {
      const d = await this.request('admin/nat?form=vs', 'operation=load');
      return this._rows(d, 'list').map((r) => ({
        name: r.name || '',
        ip: r.ipaddr || '',
        extPort: r.external_port != null ? String(r.external_port) : '',
        intPort: r.internal_port != null ? String(r.internal_port) : '',
        proto: String(r.protocol || '').toUpperCase(),
        enabled: r.enable === 'on' || r.enable === true,
      }));
    } catch { return []; }
  }

  async getAccessControl() {
    const out = { enabled: null, mode: null, blocked: [] };
    try {
      const d = await this.request('admin/access_control?form=enable', 'operation=read');
      if (d) out.enabled = d.enable === 'on';
    } catch { /* unsupported */ }
    try {
      const d = await this.request('admin/access_control?form=mode', 'operation=read');
      if (d) out.mode = d.access_mode === 'white' ? 'Whitelist' : 'Blacklist';
    } catch { /* unsupported */ }
    try {
      const d = await this.request('admin/access_control?form=black_list', 'operation=load');
      out.blocked = this._rows(d, 'list')
        .filter((r) => r && r.mac && !/^0+$/.test(String(r.mac).replace(/[-:]/g, '')))
        .map((r) => ({ name: r.name || '', mac: r.mac }));
    } catch { /* unsupported */ }
    return out;
  }

  async getMeshNodes() {
    try {
      const d = await this.request(
        'admin/easymesh_network?form=get_mesh_device_list_all', 'operation=read');
      return this._rows(d, 'list').map((r) => ({
        name: r.name || '',
        model: r.model || '',
        ip: r.ip || '',
        mac: r.mac || '',
        role: r.role || '',
        status: r.status || '',
        clients: r.client_num != null && r.client_num !== '' ? Number(r.client_num) : null,
      }));
    } catch { return []; }
  }

  // System log rows (form verified against the reference library):
  // each row is { time, type, level, content }, oldest first.
  async getSystemLog() {
    try {
      const d = await this.request('admin/syslog?form=log', 'operation=load');
      const entries = this._rows(d, 'log').map((r) => ({
        time: r.time || '',
        type: r.type || '',
        level: r.level || '',
        text: r.content || '',
      })).filter((e) => e.text || e.time);
      // Normalise to newest first for display.
      if (entries.length > 1 && entries[0].time &&
          entries[entries.length - 1].time > entries[0].time) {
        entries.reverse();
      }
      return entries;
    } catch { return []; }
  }

  // Everything the "More" tab shows, fetched once after login.
  async getExtras() {
    const [leases, reservations, forwards, accessControl, mesh, syslog] =
      await Promise.all([
        this.getDhcpLeases(),
        this.getReservations(),
        this.getPortForwards(),
        this.getAccessControl(),
        this.getMeshNodes(),
        this.getSystemLog(),
      ]);
    return { leases, reservations, forwards, accessControl, mesh, syslog };
  }

  // Round-trip time to the router itself (unauthenticated keys form).
  async pingRouter(samples = 3) {
    const times = [];
    for (let i = 0; i < samples; i += 1) {
      const t0 = Date.now();
      try {
        const res = await fetch(
          `${this.host}/cgi-bin/luci/;stok=/login?form=keys&operation=read`,
          { method: 'POST' });
        await res.text();
        times.push(Date.now() - t0);
      } catch { /* skip failed sample */ }
    }
    if (!times.length) return null;
    return Math.min(...times);
  }

  async logout() {
    try {
      await this.request('admin/system?form=logout', 'operation=write', true);
    } catch { /* ignore */ }
    this.stok = '';
    this.sysauth = null;
    this.logged = false;
  }

  // Reboot the router (same form the reference library uses). The
  // router may drop the connection as it goes down, so a failed
  // response after the write is sent still counts as sent.
  async reboot() {
    try {
      await this.request('admin/system?form=reboot', 'operation=write', true);
    } catch { /* connection dropped by the reboot itself */ }
    this.stok = '';
    this.sysauth = null;
    this.logged = false;
  }
}
