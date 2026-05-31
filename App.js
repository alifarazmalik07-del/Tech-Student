import { useState, useEffect, useRef } from "react";
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  Alert, AppState, ScrollView, SafeAreaView, Platform
} from "react-native";
import { Camera, CameraType } from "expo-camera";
import * as Location from "expo-location";
import * as Device from "expo-device";
import * as Battery from "expo-battery";
import * as Network from "expo-network";
import * as FileSystem from "expo-file-system";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  RTCPeerConnection, RTCSessionDescription, RTCIceCandidate,
  mediaDevices, MediaStream
} from "react-native-webrtc";
import { db } from "./src/firebase";
import { ref, set, onValue, off, get } from "firebase/database";

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" }
];
const HEARTBEAT_MS = 8000;

function makeDeviceId() {
  const raw = `${Device.modelName||"dev"}_${Device.osInternalBuildId||Date.now()}`;
  return raw.replace(/[^a-zA-Z0-9_]/g, "_").substring(0, 40);
}

function fmtBytes(b) {
  if (!b) return "-";
  const gb = b / 1073741824;
  return gb >= 1 ? `${gb.toFixed(1)}GB` : `${(b/1048576).toFixed(0)}MB`;
}

async function getIP() {
  try {
    const r = await fetch("https://api.ipify.org?format=json");
    return (await r.json()).ip;
  } catch { return "unknown"; }
}

export default function App() {
  const [step, setStep] = useState("loading"); // loading | name | permissions | monitoring
  const [nameInput, setNameInput] = useState("");
  const [studentName, setStudentName] = useState("");
  const [deviceId] = useState(makeDeviceId);
  const [status, setStatus] = useState("Starting...");
  const [camGranted, setCamGranted] = useState(false);
  const [locGranted, setLocGranted] = useState(false);
  const heartbeatRef = useRef(null);
  const camPcRef = useRef(null);
  const screenPcRef = useRef(null);
  const localStreamRef = useRef(null);
  const screenStreamRef = useRef(null);

  // Load saved name
  useEffect(() => {
    async function loadName() {
      try {
        const saved = await AsyncStorage.getItem(`teacheye_name_${deviceId}`);
        if (saved) { setStudentName(saved); setStep("permissions"); }
        else setStep("name");
      } catch { setStep("name"); }
    }
    loadName();
  }, []);

  async function submitName() {
    const n = nameInput.trim();
    if (n.length < 2) { Alert.alert("Naam likhein", "Apna poora naam enter karein."); return; }
    await AsyncStorage.setItem(`teacheye_name_${deviceId}`, n);
    setStudentName(n);
    setStep("permissions");
  }

  async function requestPerms() {
    const cam = await Camera.requestCameraPermissionsAsync();
    const loc = await Location.requestForegroundPermissionsAsync();
    const camOk = cam.status === "granted";
    const locOk = loc.status === "granted";
    setCamGranted(camOk);
    setLocGranted(locOk);
    if (!camOk || !locOk) {
      Alert.alert("Permissions chahiye", "Camera aur Location dono allow karein.", [{ text: "Retry", onPress: requestPerms }]);
    } else {
      setStep("monitoring");
    }
  }

  // Start monitoring
  useEffect(() => {
    if (step !== "monitoring" || !studentName) return;
    registerAndMonitor();
    heartbeatRef.current = setInterval(pushLiveData, HEARTBEAT_MS);
    return () => {
      clearInterval(heartbeatRef.current);
      stopWebRTC();
    };
  }, [step, studentName]);

  async function registerAndMonitor() {
    // Save student info
    await set(ref(db, `students/${deviceId}/name`), studentName);
    await set(ref(db, `students/${deviceId}/deviceName`), Device.modelName || "Android Device");
    await set(ref(db, `students/${deviceId}/deviceId`), deviceId);

    // Log visit
    await logVisit();
    // Push first live data
    await pushLiveData();
    // Start WebRTC camera
    startCameraWebRTC();
    // Start screen share
    startScreenShare();
    setStatus("Monitoring active ✅");
  }

  async function logVisit() {
    const ip = await getIP();
    const battery = await Battery.getBatteryLevelAsync();
    const charging = await Battery.getBatteryStateAsync();
    const network = await Network.getNetworkStateAsync();
    const free = await FileSystem.getFreeDiskStorageAsync();
    const total = await FileSystem.getTotalDiskCapacityAsync();
    const ram = getRamInfo();
    let lat = null, lng = null, acc = null;
    try {
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, timeout: 4000 });
      lat = loc.coords.latitude; lng = loc.coords.longitude; acc = Math.round(loc.coords.accuracy);
    } catch {}

    const visitKey = `visit_${Date.now()}`;
    await set(ref(db, `students/${deviceId}/visits/${visitKey}`), {
      time: Date.now(),
      ip,
      battery: Math.round(battery * 100),
      charging: charging === Battery.BatteryState.CHARGING || charging === Battery.BatteryState.FULL,
      wifi: network.type === "WIFI" ? (network.details?.ssid || "WiFi") : "No WiFi",
      storageUsed: fmtBytes(total - free),
      storageTotal: fmtBytes(total),
      ramUsed: ram.used,
      ramTotal: ram.total,
      lat, lng, locationAccuracy: acc
    });
  }

  function getRamInfo() {
    // React Native: get JS heap as approximation
    // For real RAM we use Device info
    const totalRAM = Device.totalMemory;
    if (!totalRAM) return { used: "-", total: "-" };
    const totalGB = fmtBytes(totalRAM);
    // Estimate used as ~60-70% when app running
    const usedApprox = fmtBytes(totalRAM * 0.65);
    return { used: usedApprox, total: totalGB };
  }

  async function pushLiveData() {
    try {
      const battery = await Battery.getBatteryLevelAsync();
      const charging = await Battery.getBatteryStateAsync();
      const network = await Network.getNetworkStateAsync();
      const free = await FileSystem.getFreeDiskStorageAsync();
      const total = await FileSystem.getTotalDiskCapacityAsync();
      const ram = getRamInfo();
      let lat = null, lng = null, acc = null;
      try {
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, timeout: 3000 });
        lat = loc.coords.latitude; lng = loc.coords.longitude; acc = Math.round(loc.coords.accuracy);
      } catch {}

      await set(ref(db, `students/${deviceId}/live`), {
        lastSeen: Date.now(),
        battery: Math.round(battery * 100),
        charging: charging === Battery.BatteryState.CHARGING || charging === Battery.BatteryState.FULL,
        wifi: network.type === "WIFI" ? (network.details?.ssid || "WiFi Connected") : "No WiFi",
        storageUsed: fmtBytes(total - free),
        storageTotal: fmtBytes(total),
        ramUsed: ram.used,
        ramTotal: ram.total,
        lat, lng, locationAccuracy: acc,
        appState: AppState.currentState
      });
    } catch (e) { console.log("heartbeat error", e); }
  }

  // WebRTC Camera (foreground only)
  async function startCameraWebRTC() {
    try {
      const stream = await mediaDevices.getUserMedia({ video: { facingMode: "user", width: 320, height: 240 }, audio: false });
      localStreamRef.current = stream;

      const offerRef = ref(db, `webrtc/${deviceId}/offer`);

      // Watch for admin offer
      onValue(offerRef, async (snap) => {
        if (!snap.exists()) return;
        const offer = snap.val();
        if (!offer?.sdp) return;

        // Close previous
        if (camPcRef.current) { camPcRef.current.close(); }

        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        camPcRef.current = pc;

        stream.getTracks().forEach(track => pc.addTrack(track, stream));

        pc.onicecandidate = async (event) => {
          if (event.candidate) {
            const key = `cand_${Date.now()}_${Math.random().toString(36).substr(2,5)}`;
            await set(ref(db, `webrtc/${deviceId}/studentCandidates/${key}`), event.candidate.toJSON());
          }
        };

        // Listen for admin ICE candidates
        onValue(ref(db, `webrtc/${deviceId}/adminCandidates`), (snap) => {
          if (snap.exists()) {
            Object.values(snap.val()).forEach(async (c) => {
              try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
            });
          }
        });

        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await set(ref(db, `webrtc/${deviceId}/answer`), { sdp: answer.sdp, type: answer.type });
      });
    } catch (e) {
      console.log("Camera WebRTC error:", e);
    }
  }

  // Screen Share (works in background via MediaProjection)
  async function startScreenShare() {
    try {
      // Get screen capture stream - this uses MediaProjection (background capable)
      const stream = await mediaDevices.getDisplayMedia({ video: { frameRate: 5, width: 720, height: 1280 } });
      screenStreamRef.current = stream;

      const screenOfferRef = ref(db, `screen_webrtc/${deviceId}/offer`);

      onValue(screenOfferRef, async (snap) => {
        if (!snap.exists()) return;
        const offer = snap.val();
        if (!offer?.sdp) return;

        if (screenPcRef.current) { screenPcRef.current.close(); }

        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        screenPcRef.current = pc;

        stream.getTracks().forEach(track => pc.addTrack(track, stream));

        pc.onicecandidate = async (event) => {
          if (event.candidate) {
            const key = `cand_${Date.now()}_${Math.random().toString(36).substr(2,5)}`;
            await set(ref(db, `screen_webrtc/${deviceId}/studentCandidates/${key}`), event.candidate.toJSON());
          }
        };

        onValue(ref(db, `screen_webrtc/${deviceId}/adminCandidates`), (snap) => {
          if (snap.exists()) {
            Object.values(snap.val()).forEach(async (c) => {
              try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
            });
          }
        });

        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await set(ref(db, `screen_webrtc/${deviceId}/answer`), { sdp: answer.sdp, type: answer.type });
      });

      setStatus("Monitoring + Screen Share active ✅");
    } catch (e) {
      console.log("Screen share error:", e);
      setStatus("Monitoring active ✅ (Screen share allow nahi hua)");
    }
  }

  function stopWebRTC() {
    if (camPcRef.current) { camPcRef.current.close(); camPcRef.current = null; }
    if (screenPcRef.current) { screenPcRef.current.close(); screenPcRef.current = null; }
    if (localStreamRef.current) { localStreamRef.current.getTracks().forEach(t => t.stop()); }
    if (screenStreamRef.current) { screenStreamRef.current.getTracks().forEach(t => t.stop()); }
    set(ref(db, `webrtc/${deviceId}`), null);
    set(ref(db, `screen_webrtc/${deviceId}`), null);
  }

  // AppState listener
  useEffect(() => {
    const sub = AppState.addEventListener("change", state => {
      if (step === "monitoring") {
        set(ref(db, `students/${deviceId}/live/appState`), state);
        if (state === "active") pushLiveData();
      }
    });
    return () => sub.remove();
  }, [step]);

  // ─── UI ───────────────────────────────────────────────────────────

  if (step === "loading") return (
    <SafeAreaView style={s.root}>
      <View style={s.center}>
        <Text style={s.logo}>👁</Text>
        <Text style={s.title}>TeachEye</Text>
        <Text style={s.sub}>Loading...</Text>
      </View>
    </SafeAreaView>
  );

  if (step === "name") return (
    <SafeAreaView style={s.root}>
      <View style={s.center}>
        <Text style={s.logo}>👁</Text>
        <Text style={s.title}>TeachEye</Text>
        <Text style={s.sub}>Apna naam enter karein</Text>
        <TextInput
          style={s.input} placeholder="Poora naam likhein..."
          placeholderTextColor="#64748b" value={nameInput}
          onChangeText={setNameInput} onSubmitEditing={submitName} autoFocus
        />
        <TouchableOpacity style={s.btn} onPress={submitName}>
          <Text style={s.btnTxt}>Aage Jaen →</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );

  if (step === "permissions") return (
    <SafeAreaView style={s.root}>
      <ScrollView contentContainerStyle={s.center}>
        <Text style={s.logo}>🔐</Text>
        <Text style={s.title}>Permissions</Text>
        <Text style={s.sub}>Class monitoring ke liye yeh permissions den</Text>
        <View style={s.card}>
          {[
            ["📷","Camera","Live class monitoring"],
            ["📍","Location","Attendance tracking"],
            ["🖥️","Screen Share","Study activity monitoring"],
            ["📊","Device Info","Battery, RAM, WiFi, Storage"],
          ].map(([icon,title,desc])=>(
            <View key={title} style={s.permRow}>
              <Text style={{ fontSize:22 }}>{icon}</Text>
              <View style={{ flex:1 }}>
                <Text style={s.permTitle}>{title}</Text>
                <Text style={s.permDesc}>{desc}</Text>
              </View>
            </View>
          ))}
        </View>
        <Text style={s.note}>Student: {studentName}{"\n"}Sirf jab app khuli ho tab monitoring active rehti hai.</Text>
        <TouchableOpacity style={s.btn} onPress={requestPerms}>
          <Text style={s.btnTxt}>Allow & Start →</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );

  // Monitoring screen
  return (
    <SafeAreaView style={s.root}>
      <View style={s.center}>
        <View style={s.dot} />
        <Text style={s.logo}>👁</Text>
        <Text style={s.title}>TeachEye</Text>
        <Text style={[s.sub, { color:"#4ade80" }]}>{status}</Text>
        <View style={s.card}>
          <Text style={s.permDesc}>Logged in as</Text>
          <Text style={[s.permTitle, { fontSize:20 }]}>{studentName}</Text>
          <Text style={s.permDesc}>{Device.modelName}</Text>
        </View>
        <Text style={s.note}>App band mat karo — jab tak app khuli hai teacher monitor kar sakte hain.{"\n"}Screen share background mein bhi chal sakti hai.</Text>
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: { flex:1, backgroundColor:"#0f172a" },
  center: { flex:1, alignItems:"center", justifyContent:"center", padding:24 },
  logo: { fontSize:56, marginBottom:12 },
  title: { fontSize:28, fontWeight:"700", color:"#f1f5f9", marginBottom:8 },
  sub: { fontSize:14, color:"#94a3b8", marginBottom:24, textAlign:"center" },
  input: { width:"100%", padding:14, borderRadius:12, borderWidth:1, borderColor:"#334155", backgroundColor:"#1e293b", color:"#f1f5f9", fontSize:16, marginBottom:16 },
  btn: { width:"100%", padding:16, borderRadius:12, backgroundColor:"#6366f1", alignItems:"center" },
  btnTxt: { color:"#fff", fontSize:16, fontWeight:"700" },
  card: { width:"100%", backgroundColor:"#1e293b", borderRadius:12, padding:16, marginBottom:16, alignItems:"center" },
  permRow: { flexDirection:"row", alignItems:"center", gap:12, paddingVertical:10, width:"100%", borderBottomWidth:0.5, borderBottomColor:"#334155" },
  permTitle: { fontSize:15, fontWeight:"600", color:"#f1f5f9" },
  permDesc: { fontSize:12, color:"#94a3b8", marginTop:2 },
  note: { fontSize:12, color:"#64748b", textAlign:"center", lineHeight:18, marginBottom:20 },
  dot: { width:10, height:10, borderRadius:5, backgroundColor:"#22c55e", position:"absolute", top:20, right:20 },
});
