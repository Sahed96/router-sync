import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Path, Polyline } from 'react-native-svg';
import { NetworkInfo } from 'react-native-network-info';
import { RouterClient } from './src/engine';
import { pingInternet, testDownload, testUpload } from './src/speedtest';

const DEFAULT_ROUTER_IP = '192.168.1.1';
const REFRESH_MS = 10000;

// Accept "192.168.0.1" or "http://192.168.0.1" and normalise to a base URL.
function normalizeHost(input) {
  let h = String(input || '').trim();
  if (!h) return `http://${DEFAULT_ROUTER_IP}`;
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  return h.replace(/\/+$/, '');
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

function fmtSpeed(bps) {
  if (!bps) return '0 B/s';
  return `${fmtBytes(bps)}/s`;
}

function fmtDuration(sec) {
  if (sec == null || sec === '') return '—';
  const s = Math.floor(Number(sec));
  if (Number.isNaN(s)) return String(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const min = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${min}m`;
  if (min > 0) return `${min}m`;
  return `${s}s`;
}

function fmtMbps(v) {
  if (v == null) return '—';
  return `${v.toFixed(1)} Mbps`;
}

function displayName(d) {
  const generic = !d.name || d.name.trim().toLowerCase() === 'network device';
  if (generic && d.deviceType === 'phone') return 'Unnamed phone';
  if (generic && d.deviceType === 'pc') return 'Unnamed PC';
  return d.name || 'Unknown device';
}

function kindLabel(d) {
  if (d.isC64) return 'Router · C64';
  if (d.deviceType === 'phone') return 'Phone';
  if (d.deviceType === 'pc') return 'PC';
  if (d.deviceType) return 'Device';
  return null;
}

// Secondary-router detection (Feature H): a connected device counts as
// a secondary router when its name / deviceTag / type / deviceType smells
// like a router, when it is a known mesh agent, or when it is the C64.
const ROUTER_KEYWORDS = [
  'router', 'archer', 'mercusys', 'tp-link', 'tplink',
  'netgear', 'asus', 'gateway',
];
const ROUTER_MODEL_RE = /(^|[^a-z0-9])(c64|c54|mr80x)([^a-z0-9]|$)/;

function looksLikeRouter(d) {
  const hay = `${d.name || ''} ${d.deviceTag || ''} ${d.type || ''} ${d.deviceType || ''}`
    .toLowerCase();
  if (ROUTER_KEYWORDS.some((k) => hay.includes(k))) return true;
  return ROUTER_MODEL_RE.test(hay);
}

function normMac(mac) {
  return String(mac || '').toUpperCase().replace(/:/g, '-');
}

const GAUGE_MAX = 250; // Mbps at full sweep

function polar(cx, cy, r, angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function arcPath(cx, cy, r, startAngle, endAngle) {
  const [sx, sy] = polar(cx, cy, r, startAngle);
  const [ex, ey] = polar(cx, cy, r, endAngle);
  const large = endAngle - startAngle > 180 ? 1 : 0;
  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${ex.toFixed(1)} ${ey.toFixed(1)}`;
}

function Gauge({ speed, label }) {
  const frac = Math.max(0, Math.min((speed || 0) / GAUGE_MAX, 1));
  const start = 150;
  const sweep = 240;
  const end = start + sweep * frac;
  return (
    <View style={styles.gaugeWrap}>
      <Svg width={220} height={170} viewBox="0 0 220 170">
        <Path d={arcPath(110, 105, 82, start, start + sweep)} stroke="#e3ecf5" strokeWidth={14} strokeLinecap="round" fill="none" />
        {frac > 0.005 && (
          <Path d={arcPath(110, 105, 82, start, end)} stroke="#1565c0" strokeWidth={14} strokeLinecap="round" fill="none" />
        )}
      </Svg>
      <View style={styles.gaugeCenter}>
        <Text style={styles.gaugeValue}>{(speed || 0).toFixed(1)}</Text>
        <Text style={styles.gaugeUnit}>Mbps{label ? ` · ${label}` : ''}</Text>
      </View>
    </View>
  );
}

function Bar({ label, pct }) {
  return (
    <View style={styles.barRow}>
      <Text style={styles.barLabel}>{label}</Text>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${Math.min(pct || 0, 100)}%` }]} />
      </View>
      <Text style={styles.barValue}>{pct == null ? '—' : `${pct}%`}</Text>
    </View>
  );
}

// Rolling CPU / memory history, fed by the fast perf poller
// (1s samples when the perf form answers, otherwise 3s samples).
function LiveGraph({ data, secsPerPoint = 10 }) {
  const W = 300;
  const H = 90;
  const toPoints = (key) =>
    data
      .map((p, i) => {
        const x = data.length > 1 ? (i / (data.length - 1)) * W : 0;
        const y = 86 - (Math.min(Math.max(p[key] || 0, 0), 100) / 100) * 80;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  return (
    <View>
      <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <Path d={`M 0 46 H ${W}`} stroke="#eceff1" strokeWidth={1} fill="none" />
        <Polyline points={toPoints('cpu')} fill="none" stroke="#1565c0" strokeWidth={2} />
        <Polyline points={toPoints('mem')} fill="none" stroke="#ef6c00" strokeWidth={2} />
      </Svg>
      <View style={styles.legendRow}>
        <View style={styles.legendItem}>
          <View style={[styles.legendDot, { backgroundColor: '#1565c0' }]} />
          <Text style={styles.legendText}>CPU</Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendDot, { backgroundColor: '#ef6c00' }]} />
          <Text style={styles.legendText}>Memory</Text>
        </View>
        <Text style={styles.legendText}>last {Math.round(data.length * secsPerPoint)}s</Text>
      </View>
    </View>
  );
}

function Row({ k, v }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowKey}>{k}</Text>
      <Text style={styles.rowVal}>{v}</Text>
    </View>
  );
}

function ListItem({ title, sub }) {
  return (
    <View style={styles.listItem}>
      <Text style={styles.listTitle}>{title}</Text>
      {!!sub && <Text style={styles.listSub}>{sub}</Text>}
    </View>
  );
}

const TABS = [
  { key: 'status', label: 'Status', icon: 'stats-chart', iconOff: 'stats-chart-outline' },
  { key: 'devices', label: 'Devices', icon: 'phone-portrait', iconOff: 'phone-portrait-outline' },
  { key: 'speed', label: 'Speed Test', icon: 'speedometer', iconOff: 'speedometer-outline' },
  { key: 'more', label: 'More', icon: 'list', iconOff: 'list-outline' },
];

function AppInner() {
  const [password, setPassword] = useState('');
  const [routerIp, setRouterIp] = useState(DEFAULT_ROUTER_IP);
  const [detecting, setDetecting] = useState(false);
  const [detectInfo, setDetectInfo] = useState(null);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState(null);
  const [firmware, setFirmware] = useState(null);
  const [ports, setPorts] = useState([]);
  const [extras, setExtras] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [warpState, setWarpState] = useState('unknown');
  const [tab, setTab] = useState('status');
  const [netLabel, setNetLabel] = useState('Main WiFi');
  const [testPhase, setTestPhase] = useState('');
  const [liveSpeed, setLiveSpeed] = useState(0);
  const [liveLabel, setLiveLabel] = useState('');
  const [results, setResults] = useState([]);
  const [history, setHistory] = useState([]);
  const [sampleSec, setSampleSec] = useState(10);
  const [newDevices, setNewDevices] = useState([]);
  const [rebooting, setRebooting] = useState(false);
  const knownMacsRef = useRef(null);
  const clientRef = useRef(null);
  const timerRef = useRef(null);
  const fastTimerRef = useRef(null);
  const fastAliveRef = useRef(false);
  const refreshingRef = useRef(false);
  const prevC64TrafficRef = useRef(null);
  const fadeRef = useRef(new Animated.Value(1));

  useEffect(() => {
    const anim = fadeRef.current;
    anim.setValue(0);
    Animated.timing(anim, {
      toValue: 1,
      duration: 230,
      useNativeDriver: true,
    }).start();
  }, [tab]);

  const applyStatus = (st) => {
    const c64 = st.devices.find((d) => d.isC64);
    if (!c64) {
      setWarpState('missing');
    } else {
      const flowing =
        c64.downBps + c64.upBps > 0 ||
        (prevC64TrafficRef.current != null &&
          c64.trafficBytes > prevC64TrafficRef.current);
      setWarpState(flowing ? 'active' : 'idle');
      prevC64TrafficRef.current = c64.trafficBytes;
    }
    if (st.cpuPct != null && st.memPct != null && !fastAliveRef.current) {
      // Seed the graph from the 10s refresh only until the fast
      // perf poller delivers its first sample; it owns the graph after that.
      setHistory((prev) => [...prev.slice(-149), { cpu: st.cpuPct, mem: st.memPct }]);
    }
    if (knownMacsRef.current === null) {
      // First load after login: everything present is the baseline.
      knownMacsRef.current = new Set(st.devices.map((d) => d.mac));
    } else {
      const fresh = st.devices.filter((d) => !knownMacsRef.current.has(d.mac));
      if (fresh.length) {
        fresh.forEach((d) => knownMacsRef.current.add(d.mac));
        setNewDevices((prev) => [...prev, ...fresh]);
      }
    }
    setStatus(st);
    setUpdatedAt(new Date());
  };

  const refresh = async () => {
    if (!clientRef.current || refreshingRef.current) return;
    refreshingRef.current = true;
    try {
      applyStatus(await clientRef.current.getStatus());
      setError('');
    } catch (e) {
      setError('Refresh failed — the router session may have expired. Disconnect and connect again.');
    } finally {
      refreshingRef.current = false;
    }
  };

  const applyPerfSample = (s) => {
    fastAliveRef.current = true;
    setSampleSec(s.fast ? 1 : 3);
    setStatus((prev) => (prev ? {
      ...prev,
      cpuPct: s.cpu != null ? s.cpu : prev.cpuPct,
      memPct: s.mem != null ? s.mem : prev.memPct,
    } : prev));
    setHistory((prev) => {
      const last = prev[prev.length - 1] || { cpu: 0, mem: 0 };
      const pt = {
        cpu: s.cpu != null ? s.cpu : last.cpu,
        mem: s.mem != null ? s.mem : last.mem,
      };
      const cap = s.fast ? 150 : 50; // ~2.5 minutes of samples either way
      return [...prev.slice(-(cap - 1)), pt];
    });
  };

  // Serialised fast poller: the next poll is scheduled only after the
  // previous one finished, so requests never overlap. Errors skip one
  // sample quietly and the 10s main refresh is untouched.
  const fastTick = async () => {
    fastTimerRef.current = null;
    if (!clientRef.current) return;
    let delay = 1000;
    try {
      const s = await clientRef.current.getPerfSample();
      if (s) {
        delay = s.fast ? 1000 : 3000;
        if (s.cpu != null || s.mem != null) applyPerfSample(s);
      }
    } catch { /* skip this sample */ }
    if (clientRef.current) {
      fastTimerRef.current = setTimeout(fastTick, delay);
    }
  };

  const startFastPoll = () => {
    if (fastTimerRef.current) return;
    fastTimerRef.current = setTimeout(fastTick, 1000);
  };

  const stopFastPoll = () => {
    if (fastTimerRef.current) clearTimeout(fastTimerRef.current);
    fastTimerRef.current = null;
    fastAliveRef.current = false;
  };

  // Feature I: fill the Router IP field with the gateway of the WiFi
  // this phone is connected to right now. Runs only on tap. Fail-soft:
  // any problem (no WiFi, native module unavailable in Expo Go, router
  // reports 0.0.0.0) just shows a hint to type the IP manually.
  const detectGateway = async () => {
    if (detecting) return;
    setDetecting(true);
    setDetectInfo(null);
    try {
      const gw = await NetworkInfo.getGatewayIPAddress();
      const ip = gw ? String(gw).trim() : '';
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== '0.0.0.0') {
        setRouterIp(ip);
        setDetectInfo({ ok: true, text: `Detected from your WiFi: ${ip}` });
      } else {
        setDetectInfo({ ok: false, text: 'Could not detect — please type the IP' });
      }
    } catch {
      setDetectInfo({ ok: false, text: 'Could not detect — please type the IP' });
    } finally {
      setDetecting(false);
    }
  };

  const connect = async () => {
    setBusy(true);
    setError('');
    let step = 'starting';
    try {
      const client = new RouterClient(normalizeHost(routerIp), password.trim());
      step = 'logging in';
      setBusyText('Logging in…');
      await client.authorize();
      clientRef.current = client;
      step = 'loading status';
      setBusyText('Loading status…');
      applyStatus(await client.getStatus());
      setFirmware(await client.getFirmware());
      setPorts(await client.getPorts());
      setExtras(await client.getExtras());
      setTab('status');
      startFastPoll();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setError(`Could not log in (step: ${step}). ${msg}`);
      clientRef.current = null;
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const disconnect = async () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    stopFastPoll();
    setSampleSec(10);
    const client = clientRef.current;
    clientRef.current = null;
    setStatus(null);
    setPassword('');
    setDetectInfo(null);
    setExtras(null);
    setResults([]);
    setHistory([]);
    setNewDevices([]);
    knownMacsRef.current = null;
    setTestPhase('');
    setTab('status');
    prevC64TrafficRef.current = null;
    if (client) { try { await client.logout(); } catch { /* ignore */ } }
  };

  const rebootRouter = () => {
    Alert.alert(
      'Reboot router',
      'The router will restart and the internet will drop for about a minute. '
      + 'The C64 network may need a WARP toggle in the panel afterwards. Continue?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reboot',
          style: 'destructive',
          onPress: async () => {
            const client = clientRef.current;
            if (timerRef.current) clearInterval(timerRef.current);
            timerRef.current = null;
            stopFastPoll();
            clientRef.current = null;
            if (client) { try { await client.reboot(); } catch { /* already sent */ } }
            setStatus(null);
            setPassword('');
            setDetectInfo(null);
            setExtras(null);
            setHistory([]);
            setNewDevices([]);
            knownMacsRef.current = null;
            setTab('status');
            setRebooting(true);
          },
        },
      ]);
  };

  useEffect(() => {
    if (status && clientRef.current && !timerRef.current) {
      timerRef.current = setInterval(refresh, REFRESH_MS);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [status]);

  const runSpeedTest = async () => {
    if (!clientRef.current || testPhase) return;
    try {
      setLiveSpeed(0);
      setLiveLabel('Ping');
      setTestPhase('Pinging…');
      const routerPing = await clientRef.current.pingRouter();
      const netPing = await pingInternet();
      setLiveLabel('Download');
      setTestPhase('Testing download…');
      const down = await testDownload(8000, (v) => setLiveSpeed(v));
      setLiveSpeed(0);
      setLiveLabel('Upload');
      setTestPhase('Testing upload…');
      const up = await testUpload(6000, (v) => setLiveSpeed(v));
      setResults((prev) => [{
        id: Date.now(),
        label: netLabel,
        time: new Date(),
        routerPing, netPing, down, up,
      }, ...prev]);
    } catch (e) {
      setError('Speed test failed — check the internet connection and try again.');
    } finally {
      setTestPhase('');
      setLiveSpeed(0);
      setLiveLabel('');
    }
  };

  if (rebooting) {
    return (
      <SafeAreaView style={styles.safe}>
        <StatusBar style="dark" />
        <View style={styles.loginWrap}>
          <Text style={styles.logo}>Rebooting…</Text>
          <Text style={styles.note}>
            The reboot command was sent. The router needs about a minute to
            come back. If the C64 network has no internet afterwards, toggle
            WARP off/on once in the panel (mwlogin.net).
          </Text>
          <Pressable style={styles.button} onPress={() => setRebooting(false)}>
            <Text style={styles.buttonText}>Back to login</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  if (!status) {
    return (
      <SafeAreaView style={styles.safe}>
        <StatusBar style="dark" />
        <View style={styles.loginWrap}>
          <Image source={require('./assets/icon.png')} style={styles.logoImg} />
          <Text style={styles.logo}>Router Sync</Text>
          <Text style={styles.subtitle}>Mercusys MR80X · {routerIp.trim() || DEFAULT_ROUTER_IP}</Text>
          <View style={styles.inputRow}>
            <TextInput
              style={styles.inputFlex}
              placeholder="Router IP"
              value={routerIp}
              onChangeText={(t) => { setRouterIp(t); setDetectInfo(null); }}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              style={styles.eyeBtn}
              onPress={detectGateway}
              disabled={detecting}>
              <Text style={styles.eyeText}>{detecting ? 'Detecting…' : 'Detect'}</Text>
            </Pressable>
          </View>
          {!!detectInfo && (
            <Text style={detectInfo.ok ? styles.detectOk : styles.detectErr}>
              {detectInfo.text}
            </Text>
          )}
          <View style={[styles.inputRow, styles.inputGap]}>
            <TextInput
              style={styles.inputFlex}
              placeholder="Router admin password"
              secureTextEntry={!showPassword}
              value={password}
              onChangeText={setPassword}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              style={styles.eyeBtn}
              onPress={() => setShowPassword((v) => !v)}>
              <Text style={styles.eyeText}>{showPassword ? 'Hide' : 'Show'}</Text>
            </Pressable>
          </View>
          {!!error && <Text style={styles.error}>{error}</Text>}
          <Pressable
            style={[styles.button, busy && styles.buttonDisabled]}
            onPress={connect}
            disabled={busy || !password.trim()}>
            {busy
              ? <ActivityIndicator color="#fff" />
              : <Text style={styles.buttonText}>Connect</Text>}
          </Pressable>
          {!!busyText && <Text style={styles.busyText}>{busyText}</Text>}
          <Text style={styles.note}>
            The password is used only to log in and is never saved.
            Connect while this phone is on the home WiFi.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  const connected = status.internetStatus === 'connected';
  const c64 = status.devices.find((d) => d.isC64);
  const warpText =
    warpState === 'active'
      ? 'Active — traffic is flowing through the C64'
      : warpState === 'idle'
        ? 'C64 connected — no traffic right now'
        : 'C64 not found on the network';
  const warpColor =
    warpState === 'active' ? '#2e7d32' : warpState === 'idle' ? '#ef6c00' : '#c62828';
  // Feature H: scan what the app already fetched for secondary routers —
  // the C64 (WARP link), router-looking devices, and EasyMesh agents.
  // The connected router itself (mesh controller / the host IP) is never
  // listed. When nothing is found the card below renders nothing at all.
  const secondaryRouters = (() => {
    const out = [];
    const seenKeys = new Set();
    const add = (entry) => {
      const key = entry.device
        ? entry.device.mac
        : normMac(entry.mesh && entry.mesh.mac) || (entry.mesh && entry.mesh.ip) || '';
      if (key) {
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
      }
      out.push(entry);
    };
    if (c64) add({ device: c64, warpLink: true });
    for (const d of status.devices) {
      if (!d.isC64 && looksLikeRouter(d)) add({ device: d, warpLink: false });
    }
    const hostIp = normalizeHost(routerIp).replace(/^https?:\/\//, '').split(':')[0];
    for (const n of (extras ? extras.mesh : [])) {
      const role = String(n.role || '').toLowerCase();
      if (/controller|master|main/.test(role)) continue; // the main router
      if (n.ip && n.ip === hostIp) continue; // also the main router
      const match = n.mac
        ? status.devices.find((d) => d.mac === normMac(n.mac))
        : null;
      if (match) {
        // Already listed as a device entry, or add it backed by its
        // live device data (mesh membership alone qualifies it).
        if (!out.some((e) => e.device && e.device.mac === match.mac)) {
          add({ device: match, warpLink: match.isC64, mesh: n });
        }
      } else {
        add({ mesh: n });
      }
    }
    return out;
  })();
  const sortedDevices = [...status.devices].sort((a, b) => {
    if (a.isC64) return -1;
    if (b.isC64) return 1;
    return (b.trafficBytes || 0) - (a.trafficBytes || 0);
  });
  const contentAnim = {
    opacity: fadeRef.current,
    transform: [{
      translateY: fadeRef.current.interpolate({
        inputRange: [0, 1],
        outputRange: [12, 0],
      }),
    }],
  };

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar style="dark" />
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Router Sync</Text>
        <View style={styles.headerRight}>
          <View style={[styles.dot, { backgroundColor: connected ? '#2e7d32' : '#c62828' }]} />
          <Text style={styles.headerStatus}>{connected ? 'Online' : 'Offline'}</Text>
          <Pressable onPress={disconnect} style={styles.headerBtn}>
            <Text style={styles.headerBtnText}>Disconnect</Text>
          </Pressable>
        </View>
      </View>

      <Animated.View key={tab} style={[styles.flex, contentAnim]}>
        <ScrollView contentContainerStyle={styles.scroll}>
          {tab === 'status' && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Internet</Text>
                <Row k="WAN IP" v={status.wanIp || '—'} />
                <Row k="Connection" v={status.connType || '—'} />
                <Row k="Gateway" v={status.gateway || '—'} />
                <Row k="DNS" v={status.dns.join(' · ') || '—'} />
                <Row k="Uptime" v={fmtDuration(status.uptimeSec)} />
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Router load</Text>
                <Bar label="CPU" pct={status.cpuPct} />
                <Bar label="Memory" pct={status.memPct} />
                {history.length >= 2
                  ? <LiveGraph data={history} secsPerPoint={sampleSec} />
                  : <Text style={styles.emptyText}>Live graph is collecting data…</Text>}
              </View>

              {secondaryRouters.length > 0 && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Secondary Router</Text>
                  {secondaryRouters.map((e, idx) => {
                    const d = e.device;
                    const n = e.mesh;
                    const key = d ? d.mac : normMac(n && n.mac) || (n && n.ip) || `sr-${idx}`;
                    return (
                      <View key={key} style={idx > 0 ? styles.secondaryItem : null}>
                        {e.warpLink ? (
                          <>
                            <View style={styles.warpRow}>
                              <View style={[styles.dot, { backgroundColor: warpColor }]} />
                              <Text style={styles.warpText}>{warpText}</Text>
                            </View>
                            <Text style={styles.warpSub}>
                              {displayName(d)} · {d.ip} · ↓ {fmtSpeed(d.downBps)} · ↑ {fmtSpeed(d.upBps)} · total {fmtBytes(d.trafficBytes)} · online {fmtDuration(d.onlineSec)}
                            </Text>
                            {warpState !== 'active' && (
                              <Text style={styles.warpHint}>
                                If the C64 network has no internet, WARP may be disconnected.
                                Check VPN Client in the router panel (mwlogin.net) and toggle
                                the WARP entry off/on.
                              </Text>
                            )}
                          </>
                        ) : d ? (
                          <>
                            <Text style={styles.warpText}>{displayName(d)}</Text>
                            <Text style={styles.warpSub}>
                              {d.ip} · ↓ {fmtSpeed(d.downBps)} · ↑ {fmtSpeed(d.upBps)} · total {fmtBytes(d.trafficBytes)} · online {fmtDuration(d.onlineSec)}
                            </Text>
                          </>
                        ) : (
                          <>
                            <Text style={styles.warpText}>{n.name || n.model || 'Mesh node'}</Text>
                            <Text style={styles.warpSub}>
                              {[n.ip, n.model, n.role, n.status,
                                n.clients != null ? `${n.clients} clients` : null,
                              ].filter(Boolean).join(' · ')}
                            </Text>
                          </>
                        )}
                      </View>
                    );
                  })}
                </View>
              )}

              <View style={styles.card}>
                <Text style={styles.cardTitle}>WiFi</Text>
                <Row
                  k="2.4 GHz"
                  v={status.wifi.on2g
                    ? `${status.wifi.ssid2g || ''} · ch ${status.wifi.ch2g || '—'}`
                    : 'Off'} />
                <Row
                  k="5 GHz"
                  v={status.wifi.on5g
                    ? `${status.wifi.ssid5g || ''} · ch ${status.wifi.ch5g || '—'}`
                    : 'Off'} />
                <Row k="Guest" v={status.wifi.guestOn ? 'On' : 'Off'} />
              </View>

              {ports.length > 0 && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Ports</Text>
                  {ports.map((p) => (
                    <Row
                      key={p.name}
                      k={p.name}
                      v={`${p.status || '—'}${p.speed ? ` · ${p.speed} Mbps` : ''}${p.duplex ? ` · ${p.duplex}` : ''}`} />
                  ))}
                </View>
              )}

              {firmware && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Router</Text>
                  <Row k="Model" v={firmware.model || 'MR80X'} />
                  <Row k="Firmware" v={firmware.firmware || '—'} />
                  <Row k="Hardware" v={firmware.hardware || '—'} />
                </View>
              )}
            </>
          )}

          {tab === 'devices' && (
            <>
            {newDevices.length > 0 && (
              <View style={styles.alertCard}>
                <Text style={styles.alertTitle}>
                  {newDevices.length} new device{newDevices.length > 1 ? 's' : ''} joined since you connected
                </Text>
                {newDevices.map((d) => (
                  <Text key={d.mac} style={styles.alertItem}>
                    {displayName(d)} · {d.ip} · {d.mac}
                  </Text>
                ))}
                <Pressable style={styles.dismissBtn} onPress={() => setNewDevices([])}>
                  <Text style={styles.dismissText}>Dismiss</Text>
                </Pressable>
              </View>
            )}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Devices ({sortedDevices.length})</Text>
              {sortedDevices.map((d) => {
                const kind = kindLabel(d);
                const band = d.type === 'wired' ? 'Wired' : d.type;
                const isNew = newDevices.some((n) => n.mac === d.mac);
                return (
                  <View key={d.mac} style={styles.deviceCard}>
                    <View style={styles.deviceTop}>
                      <Text style={styles.deviceName}>{displayName(d)}</Text>
                      {isNew && <Text style={styles.newBadge}>NEW</Text>}
                      <Text style={styles.bandBadge}>{band}</Text>
                    </View>
                    {!!kind && <Text style={styles.deviceKind}>{kind}</Text>}
                    <View style={styles.chipWrap}>
                      <Text style={styles.devChip}>IP {d.ip}</Text>
                      <Text style={styles.devChip}>↓ {fmtSpeed(d.downBps)}</Text>
                      <Text style={styles.devChip}>↑ {fmtSpeed(d.upBps)}</Text>
                      <Text style={styles.devChip}>Used {fmtBytes(d.trafficBytes)}</Text>
                      <Text style={styles.devChip}>Online {fmtDuration(d.onlineSec)}</Text>
                      {d.signal != null && (
                        <Text style={styles.devChip}>Signal {d.signal} dBm</Text>
                      )}
                      <Text style={styles.devChip}>MAC {d.mac}</Text>
                    </View>
                  </View>
                );
              })}
              <Text style={styles.devicesNote}>
                A device shown as “network device” has not shared its name with
                the router. The Phone / PC badge is the router’s own guess about
                what the device is.
              </Text>
            </View>
            </>
          )}

          {tab === 'speed' && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Speed test</Text>
                <Gauge speed={liveSpeed} label={liveLabel} />
                <Text style={styles.speedHint}>
                  Tests the internet speed of the WiFi this phone is on now.
                  Run it once on the main WiFi and once on the C64 WiFi to
                  compare the two networks.
                </Text>
                <View style={styles.chipRow}>
                  {['Main WiFi', 'C64 WiFi'].map((l) => (
                    <Pressable
                      key={l}
                      style={[styles.chip, netLabel === l && styles.chipActive]}
                      onPress={() => setNetLabel(l)}>
                      <Text style={[styles.chipText, netLabel === l && styles.chipTextActive]}>{l}</Text>
                    </Pressable>
                  ))}
                </View>
                <Pressable
                  style={[styles.button, !!testPhase && styles.buttonDisabled]}
                  onPress={runSpeedTest}
                  disabled={!!testPhase}>
                  <Text style={styles.buttonText}>{testPhase || 'Run speed test'}</Text>
                </Pressable>
              </View>

              {results.map((r) => (
                <View key={r.id} style={styles.card}>
                  <Text style={styles.cardTitle}>
                    {r.label} · {r.time.toLocaleTimeString()}
                  </Text>
                  <Row k="Download" v={fmtMbps(r.down)} />
                  <Row k="Upload" v={fmtMbps(r.up)} />
                  <Row k="Ping (internet)" v={r.netPing != null ? `${r.netPing} ms` : '—'} />
                  <Row k="Ping (router)" v={r.routerPing != null ? `${r.routerPing} ms` : '—'} />
                </View>
              ))}
            </>
          )}

          {tab === 'more' && extras && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>DHCP leases ({extras.leases.length})</Text>
                {extras.leases.length === 0 && <Text style={styles.emptyText}>No leases found.</Text>}
                {extras.leases.map((l, i) => (
                  <ListItem
                    key={`${l.mac}-${i}`}
                    title={l.name || 'Unnamed device'}
                    sub={`${l.ip} · ${l.mac}${l.lease != null ? ` · lease ${fmtDuration(l.lease)}` : ''}`} />
                ))}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Address reservations ({extras.reservations.length})</Text>
                {extras.reservations.length === 0 && <Text style={styles.emptyText}>No reservations.</Text>}
                {extras.reservations.map((r, i) => (
                  <ListItem
                    key={`${r.mac}-${i}`}
                    title={r.name || r.mac}
                    sub={`${r.ip} · ${r.mac} · ${r.enabled ? 'enabled' : 'disabled'}`} />
                ))}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Port forwards ({extras.forwards.length})</Text>
                {extras.forwards.length === 0 && <Text style={styles.emptyText}>No port forwarding rules.</Text>}
                {extras.forwards.map((f, i) => (
                  <ListItem
                    key={`${f.name}-${i}`}
                    title={f.name || 'Rule'}
                    sub={`${f.proto} ${f.extPort} → ${f.ip}:${f.intPort} · ${f.enabled ? 'enabled' : 'disabled'}`} />
                ))}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Access control</Text>
                <Row k="Status" v={extras.accessControl.enabled == null ? '—' : extras.accessControl.enabled ? 'On' : 'Off'} />
                <Row k="Mode" v={extras.accessControl.mode || '—'} />
                <Text style={styles.subTitle}>Blocked devices ({extras.accessControl.blocked.length})</Text>
                {extras.accessControl.blocked.length === 0 && <Text style={styles.emptyText}>None blocked.</Text>}
                {extras.accessControl.blocked.map((b, i) => (
                  <ListItem key={`${b.mac}-${i}`} title={b.name || 'Unnamed device'} sub={b.mac} />
                ))}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Mesh nodes ({extras.mesh.length})</Text>
                {extras.mesh.length === 0 && <Text style={styles.emptyText}>No mesh nodes reported.</Text>}
                {extras.mesh.map((n, i) => (
                  <ListItem
                    key={`${n.mac}-${i}`}
                    title={n.name || n.model || 'Mesh node'}
                    sub={`${n.ip || ''}${n.role ? ` · ${n.role}` : ''}${n.status ? ` · ${n.status}` : ''}${n.clients != null ? ` · ${n.clients} clients` : ''}`} />
                ))}
              </View>

            </>
          )}

          {tab === 'more' && (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Router control</Text>
              <Text style={styles.speedHint}>
                Restart the router from here. The internet will drop for about
                a minute while it boots.
              </Text>
              <Pressable style={styles.rebootBtn} onPress={rebootRouter}>
                <Text style={styles.buttonText}>Reboot router</Text>
              </Pressable>
            </View>
          )}

          {!!error && <Text style={styles.error}>{error}</Text>}
          <Text style={styles.updated}>
            {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()} · auto-refresh 10s` : ''}
          </Text>
        </ScrollView>
      </Animated.View>

      <View style={styles.tabBar}>
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <Pressable key={t.key} style={styles.tabBtn} onPress={() => setTab(t.key)}>
              <View>
                <Ionicons
                  name={active ? t.icon : t.iconOff}
                  size={22}
                  color={active ? '#1565c0' : '#90a4ae'} />
                {t.key === 'devices' && newDevices.length > 0 && (
                  <View style={styles.tabBadge}>
                    <Text style={styles.tabBadgeText}>{newDevices.length}</Text>
                  </View>
                )}
              </View>
              <Text style={[styles.tabText, active && styles.tabTextActive]}>{t.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppInner />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f4f7fb' },
  flex: { flex: 1 },
  scroll: { padding: 16, paddingBottom: 24 },
  loginWrap: { flex: 1, justifyContent: 'center', padding: 24 },
  logoImg: { width: 120, height: 120, borderRadius: 26, alignSelf: 'center', marginBottom: 14 },
  logo: { fontSize: 34, fontWeight: '700', color: '#1565c0', textAlign: 'center' },
  subtitle: { fontSize: 13, color: '#607d8b', textAlign: 'center', marginTop: 4, marginBottom: 28 },
  inputRow: {
    backgroundColor: '#fff', borderWidth: 1, borderColor: '#cfd8dc',
    borderRadius: 10, flexDirection: 'row', alignItems: 'center',
  },
  inputFlex: { flex: 1, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16 },
  inputGap: { marginTop: 10 },
  eyeBtn: { paddingHorizontal: 14, paddingVertical: 10 },
  eyeText: { color: '#1565c0', fontWeight: '600', fontSize: 13 },
  button: {
    backgroundColor: '#1565c0', borderRadius: 10, paddingVertical: 13,
    alignItems: 'center', marginTop: 14,
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  busyText: { fontSize: 13, color: '#607d8b', textAlign: 'center', marginTop: 10 },
  note: { fontSize: 12, color: '#78909c', textAlign: 'center', marginTop: 16, lineHeight: 17 },
  error: { color: '#c62828', fontSize: 13, marginTop: 10, lineHeight: 18 },
  header: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 16, paddingVertical: 10,
  },
  headerTitle: { fontSize: 22, fontWeight: '700', color: '#1565c0' },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headerStatus: { fontSize: 14, color: '#37474f', fontWeight: '600' },
  headerBtn: { marginLeft: 8, paddingVertical: 4, paddingHorizontal: 6 },
  headerBtnText: { color: '#c62828', fontSize: 13, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  card: {
    backgroundColor: '#fff', borderRadius: 12, padding: 14, marginBottom: 12,
    borderWidth: 1, borderColor: '#e3ecf5',
  },
  cardTitle: { fontSize: 13, fontWeight: '700', color: '#1565c0', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.5 },
  subTitle: { fontSize: 13, fontWeight: '700', color: '#37474f', marginTop: 10, marginBottom: 4 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 3 },
  rowKey: { fontSize: 14, color: '#607d8b' },
  rowVal: { fontSize: 14, color: '#263238', fontWeight: '500', flexShrink: 1, textAlign: 'right' },
  barRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 4 },
  barLabel: { width: 58, fontSize: 14, color: '#607d8b' },
  barTrack: { flex: 1, height: 8, backgroundColor: '#eceff1', borderRadius: 4, overflow: 'hidden' },
  barFill: { height: 8, backgroundColor: '#1565c0', borderRadius: 4 },
  barValue: { width: 42, textAlign: 'right', fontSize: 14, color: '#263238', fontWeight: '500' },
  warpRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  warpText: { fontSize: 14, color: '#263238', fontWeight: '500', flex: 1 },
  warpSub: { fontSize: 12, color: '#78909c', marginTop: 6, lineHeight: 17 },
  warpHint: { fontSize: 12, color: '#ef6c00', marginTop: 6, lineHeight: 17 },
  secondaryItem: {
    marginTop: 10, paddingTop: 10,
    borderTopWidth: 1, borderTopColor: '#f0f4f8',
  },
  detectOk: { fontSize: 12, color: '#2e7d32', marginTop: 6 },
  detectErr: { fontSize: 12, color: '#c62828', marginTop: 6 },
  deviceCard: {
    borderWidth: 1, borderColor: '#d7e5f2', backgroundColor: '#fbfdff',
    borderRadius: 12, padding: 10, marginTop: 10,
  },
  deviceTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  deviceName: { fontSize: 15, color: '#263238', fontWeight: '700', flex: 1 },
  bandBadge: {
    fontSize: 11, fontWeight: '700', color: '#fff', backgroundColor: '#1565c0',
    borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3, overflow: 'hidden',
  },
  deviceKind: { fontSize: 12, color: '#78909c', marginTop: 2 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  devChip: {
    fontSize: 11, fontWeight: '600', color: '#37474f', backgroundColor: '#eef4fa',
    borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, overflow: 'hidden',
  },
  devicesNote: { fontSize: 12, color: '#90a4ae', marginTop: 10, lineHeight: 17 },
  listItem: { paddingVertical: 6, borderTopWidth: 1, borderTopColor: '#f0f4f8' },
  listTitle: { fontSize: 14, color: '#263238', fontWeight: '600' },
  listSub: { fontSize: 12, color: '#78909c', marginTop: 2, lineHeight: 16 },
  emptyText: { fontSize: 13, color: '#90a4ae', paddingVertical: 4 },
  gaugeWrap: { alignItems: 'center', justifyContent: 'center', height: 180, position: 'relative' },
  gaugeCenter: { position: 'absolute', alignItems: 'center', top: 74, left: 0, right: 0 },
  gaugeValue: { fontSize: 38, fontWeight: '700', color: '#263238' },
  gaugeUnit: { fontSize: 12, color: '#78909c', fontWeight: '600' },
  speedHint: { fontSize: 13, color: '#607d8b', lineHeight: 18, marginBottom: 10 },
  chipRow: { flexDirection: 'row', gap: 8, marginBottom: 4 },
  chip: {
    borderWidth: 1, borderColor: '#90caf9', borderRadius: 16,
    paddingHorizontal: 14, paddingVertical: 7,
  },
  chipActive: { backgroundColor: '#1565c0', borderColor: '#1565c0' },
  chipText: { color: '#1565c0', fontSize: 13, fontWeight: '600' },
  chipTextActive: { color: '#fff' },
  updated: { fontSize: 12, color: '#90a4ae', textAlign: 'center', marginTop: 4 },
  tabBar: {
    flexDirection: 'row', backgroundColor: '#fff',
    borderTopWidth: 1, borderTopColor: '#e3ecf5',
    paddingTop: 6, paddingBottom: 8,
  },
  tabBtn: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 2 },
  tabText: { fontSize: 11, color: '#90a4ae', fontWeight: '600' },
  tabTextActive: { color: '#1565c0' },
  tabBadge: {
    position: 'absolute', top: -5, right: -11, minWidth: 17, height: 17,
    borderRadius: 9, backgroundColor: '#c62828', alignItems: 'center',
    justifyContent: 'center', paddingHorizontal: 4,
  },
  tabBadgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },
  alertCard: {
    backgroundColor: '#fff8e1', borderRadius: 12, padding: 14, marginBottom: 12,
    borderWidth: 1, borderColor: '#ffcc80',
  },
  alertTitle: { fontSize: 14, fontWeight: '700', color: '#e65100', marginBottom: 6 },
  alertItem: { fontSize: 13, color: '#4e342e', paddingVertical: 2 },
  dismissBtn: { alignSelf: 'flex-start', marginTop: 8, paddingVertical: 4, paddingHorizontal: 2 },
  dismissText: { color: '#e65100', fontWeight: '700', fontSize: 13 },
  newBadge: {
    fontSize: 10, fontWeight: '700', color: '#fff', backgroundColor: '#c62828',
    borderRadius: 7, paddingHorizontal: 6, paddingVertical: 2, overflow: 'hidden',
  },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 6 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  legendDot: { width: 9, height: 9, borderRadius: 5 },
  legendText: { fontSize: 11, color: '#78909c', fontWeight: '600' },
  rebootBtn: {
    backgroundColor: '#c62828', borderRadius: 10, paddingVertical: 12,
    alignItems: 'center', marginTop: 4,
  },
});
