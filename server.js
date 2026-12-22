const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const SOURCE_URL = process.env.SOURCE_URL || "https://bcf-ayt4.onrender.com/sexy/all";
const CACHE_MS = Number(process.env.CACHE_MS || 3000);
const HISTORY_FILE = path.join(__dirname, "data", "history.json");

app.use(express.json());


const banThuong = Array.from({ length: 10 }, (_, i) => `BAN${String(i + 1).padStart(2, "0")}`);
const banC = Array.from({ length: 16 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`);
const banList = [...banThuong, ...banC];

let cache = null;
let lastFetch = 0;
let sourceError = null;

// Theo dõi thời điểm từng bàn thực sự đổi kết quả.
// Mặc định loại bàn đứng yên quá 2 phút; có thể chỉnh 1-3 phút bằng STALE_MINUTES.
const STALE_MINUTES = Math.min(3, Math.max(1, Number(process.env.STALE_MINUTES || 2)));
const POLL_INTERVAL_MS = Math.max(5000, Number(process.env.POLL_INTERVAL_MS || 10000));
const lastChangedAt = new Map();
const lastKnownResult = new Map();
let pollRunning = false;
let historyStore = { predictions: [], settings: { stake: 1, bankerCommission: 0.05 } };

function ensureStore() {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  if (fs.existsSync(HISTORY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
      historyStore = {
        predictions: Array.isArray(parsed.predictions) ? parsed.predictions : [],
        settings: { stake: 1, bankerCommission: 0.05, ...(parsed.settings || {}) }
      };
    } catch (e) {
      console.error("Không đọc được history.json:", e.message);
    }
  } else {
    saveStore();
  }
}
function saveStore() {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(historyStore, null, 2), "utf8");
}
ensureStore();

function normalizeBanId(value = "") {
  const s = String(value).toUpperCase().trim().replace(/\s+/g, "").replace(/O/g, "0");
  if (/^\d+$/.test(s)) return `BAN${s.padStart(2, "0")}`;
  if (/^BAN\d+$/.test(s)) return `BAN${s.slice(3).padStart(2, "0")}`;
  if (/^C\d+$/.test(s)) return `C${s.slice(1).padStart(2, "0")}`;
  return s;
}
function cleanResults(value = "") {
  return String(value).toUpperCase().replace(/[^PBT]/g, "");
}
function runsOf(sequence) {
  const runs = [];
  for (const c of sequence) {
    const last = runs[runs.length - 1];
    if (last && last.side === c) last.length++;
    else runs.push({ side: c, length: 1 });
  }
  return runs;
}
function alternatingTail(sequence) {
  let count = 1;
  for (let i = sequence.length - 1; i > 0; i--) {
    if (sequence[i] !== sequence[i - 1]) count++;
    else break;
  }
  return count;
}
function detectPattern(results) {
  const s = cleanResults(results).slice(-24);
  if (s.length < 4) return { type: "Dữ liệu chưa đủ", next: null, strength: 0, detail: "Cần ít nhất 4 kết quả P/B." };

  const runs = runsOf(s);
  const lastRun = runs[runs.length - 1];
  const prevRun = runs[runs.length - 2];
  const last = s[s.length - 1];

  // Bệt: chuỗi cuối cùng kéo dài từ 3 tay trở lên.
  if (lastRun.length >= 3) {
    const sameCount = runs.slice(-4).filter(r => r.side === last).length;
    return {
      type: "Cầu bệt",
      next: last,
      strength: Math.min(0.72, 0.56 + Math.min(lastRun.length, 6) * 0.025 + sameCount * 0.015),
      detail: `Bên ${last} đang có ${lastRun.length} tay liên tiếp.`
    };
  }

  // Cầu 1-1: 6 nhịp luân phiên cuối.
  const alt = alternatingTail(s);
  if (alt >= 6) {
    return { type: "Cầu 1-1", next: last === "P" ? "B" : "P", strength: Math.min(0.70, 0.57 + (alt - 6) * 0.025), detail: `${alt} kết quả gần nhất luân phiên.` };
  }

  // Các cầu lặp theo độ dài chuỗi run: 1-2, 2-1, 2-2, 3-3...
  const recentRuns = runs.slice(-7);
  if (recentRuns.length >= 4) {
    const lengths = recentRuns.map(r => r.length);
    const sideSequence = recentRuns.map(r => r.side);
    const sameAlternation = sideSequence.every((v, i) => i === 0 || v !== sideSequence[i - 1]);
    if (sameAlternation) {
      for (const [a, b, name] of [[1,2,"Cầu 1-2"],[2,1,"Cầu 2-1"],[2,2,"Cầu 2-2"],[3,3,"Cầu 3-3"],[1,3,"Cầu 1-3"],[3,1,"Cầu 3-1"]]) {
        const tail = lengths.slice(-4);
        if (tail.length === 4 && tail.every((v, i) => v === (i % 2 === 0 ? a : b))) {
          const expected = lastRun.length >= (a === b ? a : b) ? (last === "P" ? "B" : "P") : last;
          return { type: name, next: expected, strength: 0.62, detail: `Độ dài các nhịp gần nhất khớp mẫu ${a}-${b}.` };
        }
      }
    }
  }

  // Chu kỳ ký tự lặp: XYXY hoặc XYZXYZ (không tính chuỗi bệt).
  for (const period of [2, 3, 4]) {
    const tail = s.slice(-period * 3);
    if (tail.length === period * 3 &&
        tail.slice(0, period) === tail.slice(period, period * 2) &&
        tail.slice(0, period) === tail.slice(period * 2)) {
      return { type: `Cầu chu kỳ ${period}`, next: tail[tail.length - period], strength: 0.60, detail: `Mẫu ${tail.slice(0, period)} lặp lại 3 lần.` };
    }
  }

  // Cầu đảo / bẻ nhịp: 2 run gần nhất đổi độ dài đột ngột.
  if (lastRun.length === 1 && prevRun && prevRun.length >= 3) {
    return { type: "Cầu gãy / đảo nhịp", next: last === "P" ? "B" : "P", strength: 0.54, detail: "Nhịp dài vừa bị ngắt; tín hiệu đảo chiều còn yếu." };
  }

  // Nghiêng theo cửa sổ ngắn.
  const window = s.slice(-10);
  const p = [...window].filter(x => x === "P").length;
  const b = window.length - p;
  if (Math.abs(p - b) >= 4) {
    const side = p > b ? "P" : "B";
    return { type: `Cầu nghiêng ${side === "P" ? "Con" : "Cái"}`, next: side, strength: 0.53 + Math.min(0.08, Math.abs(p - b) * 0.012), detail: `10 tay gần nhất: P=${p}, B=${b}.` };
  }

  return { type: "Cầu hỗn hợp", next: null, strength: 0, detail: "Chưa có mẫu đủ rõ; hệ thống chọn một cửa tham khảo." };
}

// Score is a heuristic signal score, NOT a calibrated probability of winning.
// Hard/unclear patterns use a random side, but this is not presented as a detected pattern.
function makePrediction(results) {
  const clean = cleanResults(results);
  const pattern = detectPattern(clean);
  const predicted = pattern.next || (Math.random() < 0.5 ? "P" : "B");
  const sample = clean.slice(-10);
  const pCount = [...sample].filter(x => x === "P").length;
  const bCount = sample.length - pCount;
  let score = pattern.next ? 53 + pattern.strength * 42 : 50 + Math.random() * 5;
  if (pattern.next) {
    const aligned = predicted === "P" ? pCount : bCount;
    score += (aligned / Math.max(1, sample.length) - 0.5) * 8;
  }
  score = Math.max(50, Math.min(90, score));
  return {
    predicted,
    side: predicted === "P" ? "Nhà Con" : "Nhà Cái",
    pattern: pattern.type,
    detail: pattern.detail,
    confidence: Number(score.toFixed(2)),
    generatedAt: new Date().toISOString(),
    resultLength: clean.length,
    resultKey: clean
  };
}

async function fetchAll(force = false) {
  if (!force && cache && Date.now() - lastFetch < CACHE_MS) return cache;
  try {
    const response = await axios.get(SOURCE_URL, { timeout: 12000 });
    if (!Array.isArray(response.data)) throw new Error("Nguồn dữ liệu không trả về danh sách bàn.");
    cache = response.data;
    lastFetch = Date.now();
    sourceError = null;
    return cache;
  } catch (error) {
    sourceError = error.message;
    if (cache) return cache;
    throw error;
  }
}
function findRaw(all, banId) {
  const target = normalizeBanId(banId);
  return all.find(item => normalizeBanId(item.ban) === target);
}
function getExistingPrediction(ban, resultKey) {
  return historyStore.predictions.find(p => p.banId === ban && p.resultKey === resultKey);
}
function evaluatePending(ban, newResults) {
  const clean = cleanResults(newResults);
  for (const item of historyStore.predictions) {
    if (item.banId !== ban || item.status !== "pending") continue;
    if (clean.length > item.resultLength) {
      const actual = clean[item.resultLength];
      if (!actual || actual === "T") continue;
      item.actual = actual;
      item.status = actual === item.predicted ? "win" : "loss";
      item.settledAt = new Date().toISOString();
      const stake = Number(historyStore.settings.stake) || 1;
      const commission = Number(historyStore.settings.bankerCommission);
      item.profit = item.status === "win"
        ? (item.predicted === "B" ? stake * (1 - commission) : stake)
        : -stake;
    }
  }
}
function buildBanData(raw, banId) {
  if (!raw) return { ban: banId, available: false, status: "Không có dữ liệu", ket_qua: "" };
  const results = cleanResults(raw.ket_qua || "");
  evaluatePending(banId, results);
  let prediction = null;
  if (results.length >= 4) {
    prediction = getExistingPrediction(banId, results);
    if (!prediction) {
      const p = makePrediction(results);
      prediction = {
        id: `${banId}-${results.length}-${Date.now()}`,
        banId,
        ...p,
        status: "pending",
        actual: null,
        profit: null
      };
      historyStore.predictions.unshift(prediction);
      historyStore.predictions = historyStore.predictions.slice(0, 5000);
      saveStore();
    }
  }
  const pattern = detectPattern(results);
  return {
    ban: String(raw.ban),
    banId,
    available: true,
    ket_qua: results,
    loai_cau: pattern.type,
    chi_tiet_cau: pattern.detail,
    du_doan: prediction ? prediction.side : null,
    du_doan_code: prediction ? prediction.predicted : null,
    do_tin_cay: prediction ? `${prediction.confidence.toFixed(2)}%` : null,
    diem_tin_hieu: prediction ? prediction.confidence : null,
    prediction_status: prediction ? prediction.status : "waiting",
    updatedAt: new Date().toISOString()
  };
}
function updateFreshness(all) {
  const now = Date.now();
  for (const ban of banList) {
    const raw = findRaw(all, ban);
    if (!raw) continue;
    const current = cleanResults(raw.ket_qua || "");
    const previous = lastKnownResult.get(ban);
    if (previous === undefined || current !== previous) {
      lastKnownResult.set(ban, current);
      lastChangedAt.set(ban, now);
    }
  }
}
function isFresh(ban, now = Date.now()) {
  const changedAt = lastChangedAt.get(ban);
  return changedAt !== undefined && now - changedAt <= STALE_MINUTES * 60 * 1000;
}
async function pollSource() {
  if (pollRunning) return;
  pollRunning = true;
  try {
    const all = await fetchAll(true);
    updateFreshness(all);
    // Cập nhật/đối chiếu dự đoán cho toàn bộ bàn, kể cả bàn đang bị ẩn vì đứng yên.
    for (const ban of banList) {
      const raw = findRaw(all, ban);
      if (raw) buildBanData(raw, ban);
    }
    saveStore();
  } catch (error) {
    sourceError = error.message;
    console.error("NOVA BCR polling:", error.message);
  } finally {
    pollRunning = false;
  }
}
async function getAllData(force = false) {
  const all = await fetchAll(force);
  updateFreshness(all);
  const data = {};
  const now = Date.now();
  for (const ban of banList) {
    // Chỉ trả về bàn có dữ liệu và có thay đổi trong ngưỡng thời gian cho phép.
    if (!isFresh(ban, now)) continue;
    data[ban] = buildBanData(findRaw(all, ban), ban);
  }
  saveStore();
  return data;
}


const APP_HTML = Buffer.from("PCFET0NUWVBFIGh0bWw+CjxodG1sIGxhbmc9InZpIj48aGVhZD4KPG1ldGEgY2hhcnNldD0iVVRGLTgiPjxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsaW5pdGlhbC1zY2FsZT0xIj4KPG1ldGEgbmFtZT0idGhlbWUtY29sb3IiIGNvbnRlbnQ9IiMwODBlMTkiPjx0aXRsZT5OT1ZBIEJDUjwvdGl0bGU+CjxzdHlsZT4KOnJvb3R7LS1iZzojMDgwZTE5Oy0tcGFuZWw6IzExMWMyYzstLXBhbmVsMjojMTUyNDNhOy0tbGluZTojMjYzYTU1Oy0tdHh0OiNlZGY0ZmY7LS1tdXRlZDojOTFhNWMwOy0tYmx1ZTojNjliMWZmOy0tZ29sZDojZThiYjY3Oy0tZ3JlZW46IzM2Yzk5NTstLXJlZDojZjA3ODgzfQoqe2JveC1zaXppbmc6Ym9yZGVyLWJveH1ib2R5e21hcmdpbjowO2JhY2tncm91bmQ6cmFkaWFsLWdyYWRpZW50KGVsbGlwc2UgYXQgMTUlIC0xNSUsIzFiMzY1OCAwLHRyYW5zcGFyZW50IDQyJSksdmFyKC0tYmcpO2NvbG9yOnZhcigtLXR4dCk7Zm9udDoxNHB4LzEuNDUgc3lzdGVtLXVpLC1hcHBsZS1zeXN0ZW0sU2Vnb2UgVUksc2Fucy1zZXJpZn0KaGVhZGVye2hlaWdodDo2NnB4O2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47cGFkZGluZzowIDIwcHg7Ym9yZGVyLWJvdHRvbToxcHggc29saWQgdmFyKC0tbGluZSk7YmFja2dyb3VuZDojMGIxNDIyZWQ7cG9zaXRpb246c3RpY2t5O3RvcDowO3otaW5kZXg6NDtiYWNrZHJvcC1maWx0ZXI6Ymx1cigxMnB4KX0KLmJyYW5ke2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjEwcHg7Zm9udC13ZWlnaHQ6OTAwO2xldHRlci1zcGFjaW5nOjEuM3B4fS5sb2dve3dpZHRoOjM0cHg7aGVpZ2h0OjM0cHg7Ym9yZGVyLXJhZGl1czoxMHB4O2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTQ1ZGVnLCM1Y2FhZmYsIzIxNGI4MCl9Lm11dGVke2NvbG9yOnZhcigtLW11dGVkKX0uc3RhdHVze2ZvbnQtc2l6ZToxMXB4O2NvbG9yOnZhcigtLWdyZWVuKX0KbWFpbnttYXgtd2lkdGg6MTI1MHB4O21hcmdpbjphdXRvO3BhZGRpbmc6MjJweH0ucGFnZXtkaXNwbGF5Om5vbmV9LnBhZ2UuYWN0aXZle2Rpc3BsYXk6YmxvY2t9Lmhlcm97ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmVuZDtqdXN0aWZ5LWNvbnRlbnQ6c3BhY2UtYmV0d2VlbjtnYXA6MTJweDttYXJnaW4tYm90dG9tOjE4cHh9Lmhlcm8gaDF7Zm9udC1zaXplOjIycHg7bWFyZ2luOjAgMCAzcHh9Lmhlcm8gcHttYXJnaW46MDtjb2xvcjp2YXIoLS1tdXRlZCk7Zm9udC1zaXplOjEycHh9Ci5zdW1tYXJ5e2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDMsMWZyKTtnYXA6MTJweDttYXJnaW4tYm90dG9tOjE4cHh9LnN0YXQsLnBhbmVse2JhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KDE0NWRlZywjMTQyMjM4LCMxMDFhMjkpO2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxNHB4fS5zdGF0e3BhZGRpbmc6MTRweH0uc3RhdCBzbWFsbHtjb2xvcjp2YXIoLS1tdXRlZCl9LnN0YXQgc3Ryb25ne2Rpc3BsYXk6YmxvY2s7Zm9udC1zaXplOjIycHg7bWFyZ2luLXRvcDo0cHh9Ci50YWJsZS1ncmlke2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDQsbWlubWF4KDAsMWZyKSk7Z2FwOjEycHh9LnRhYmxlLWNhcmR7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTQ1ZGVnLCMxNDIyMzgsIzBlMTgyNyk7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjEzcHg7cGFkZGluZzoxNHB4O2N1cnNvcjpwb2ludGVyO3RyYW5zaXRpb246LjE1czttaW4td2lkdGg6MH0udGFibGUtY2FyZDpob3Zlcntib3JkZXItY29sb3I6dmFyKC0tYmx1ZSk7dHJhbnNmb3JtOnRyYW5zbGF0ZVkoLTJweCl9LnRhYmxlLWhlYWR7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6NXB4fS50YWJsZS1uYW1le2ZvbnQtd2VpZ2h0OjgwMDtmb250LXNpemU6MTVweH0udGFne2ZvbnQtc2l6ZToxMHB4O2NvbG9yOiNiOGQ2ZmE7YmFja2dyb3VuZDojMWMzMDRhO3BhZGRpbmc6M3B4IDdweDtib3JkZXItcmFkaXVzOjIwcHh9LnRhYmxlLXBpY2t7Zm9udC1zaXplOjE2cHg7Zm9udC13ZWlnaHQ6OTAwO21hcmdpbjoxM3B4IDAgMnB4fS5jb257Y29sb3I6dmFyKC0tYmx1ZSl9LmNhaXtjb2xvcjp2YXIoLS1nb2xkKX0uY29uZmlkZW5jZXtmb250LXNpemU6MTFweDtjb2xvcjp2YXIoLS1tdXRlZCl9LmJlYWRze2Rpc3BsYXk6ZmxleDtnYXA6NHB4O2ZsZXgtd3JhcDp3cmFwO21hcmdpbi10b3A6MTFweH0uYmVhZHt3aWR0aDoxNXB4O2hlaWdodDoxNXB4O2JvcmRlcjoxcHggc29saWQgY3VycmVudENvbG9yO2JvcmRlci1yYWRpdXM6NTAlO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Zm9udC1zaXplOjhweDtmb250LXdlaWdodDo4MDB9LlB7Y29sb3I6dmFyKC0tYmx1ZSl9LkJ7Y29sb3I6dmFyKC0tZ29sZCl9LlR7Y29sb3I6dmFyKC0tZ3JlZW4pfQoucGFuZWx7cGFkZGluZzoxN3B4fS5iYWNre2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7YmFja2dyb3VuZDojMTAxYjJiO2JvcmRlci1yYWRpdXM6OXB4O3BhZGRpbmc6OXB4IDEycHg7Y3Vyc29yOnBvaW50ZXI7Y29sb3I6dmFyKC0tdHh0KX0uZGV0YWlsLXRvcHtkaXNwbGF5OmZsZXg7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoxMnB4O21hcmdpbi1ib3R0b206MTVweH0uZGV0YWlsLXRvcCBoMXttYXJnaW46MDtmb250LXNpemU6MjFweH0ucGljay1jYXJke3BhZGRpbmc6MjJweDtib3JkZXItcmFkaXVzOjE0cHg7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTMwZGVnLCMxNDJiNDcsIzEwMWIyYyk7Ym9yZGVyOjFweCBzb2xpZCAjMzE1Mjc2O21hcmdpbi1ib3R0b206MTRweH0ucGljay1sYWJlbHtmb250LXNpemU6MTFweDtjb2xvcjp2YXIoLS1tdXRlZCk7bGV0dGVyLXNwYWNpbmc6MXB4fS5waWNrLXZhbHVle2ZvbnQtc2l6ZTozMnB4O2ZvbnQtd2VpZ2h0Ojk1MDttYXJnaW46N3B4IDB9Lm1ldGVye2hlaWdodDo4cHg7YmFja2dyb3VuZDojMjkzYjUyO2JvcmRlci1yYWRpdXM6MjBweDtvdmVyZmxvdzpoaWRkZW47bWFyZ2luLXRvcDoxMXB4fS5tZXRlciBzcGFue2hlaWdodDoxMDAlO2Rpc3BsYXk6YmxvY2s7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoOTBkZWcsIzM2N2ZjNCwjNzliZGZmKTtib3JkZXItcmFkaXVzOjIwcHh9LmluZm8tZ3JpZHtkaXNwbGF5OmdyaWQ7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgzLDFmcik7Z2FwOjEwcHg7bWFyZ2luLWJvdHRvbToxNHB4fS5pbmZve3BhZGRpbmc6MTRweDtiYWNrZ3JvdW5kOiMwZDE3MjU7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjExcHh9LmluZm8gc21hbGx7Y29sb3I6dmFyKC0tbXV0ZWQpfS5pbmZvIHN0cm9uZ3tkaXNwbGF5OmJsb2NrO21hcmdpbi10b3A6NXB4O2ZvbnQtc2l6ZToxNnB4fS5zZWN0aW9uLXRpdGxle2ZvbnQtc2l6ZToxM3B4O2ZvbnQtd2VpZ2h0OjgwMDttYXJnaW46MThweCAwIDEwcHh9LnJvYWR7ZGlzcGxheTpncmlkO2dyaWQtdGVtcGxhdGUtY29sdW1uczpyZXBlYXQoMTIsMWZyKTtnYXA6NnB4O3BhZGRpbmc6MTRweDtiYWNrZ3JvdW5kOiMwZDE3MjU7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjEycHh9LnJvYWQgLmJlYWR7d2lkdGg6MjRweDtoZWlnaHQ6MjRweDtmb250LXNpemU6MTBweDtqdXN0aWZ5LXNlbGY6Y2VudGVyfS5oaXN0b3J5LXdyYXB7b3ZlcmZsb3c6YXV0bzttYXgtaGVpZ2h0OjM1MHB4O2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxMHB4fXRhYmxle3dpZHRoOjEwMCU7Ym9yZGVyLWNvbGxhcHNlOmNvbGxhcHNlO3doaXRlLXNwYWNlOm5vd3JhcDtmb250LXNpemU6MTJweH10ZCx0aHt0ZXh0LWFsaWduOmxlZnQ7cGFkZGluZzoxMHB4O2JvcmRlci1ib3R0b206MXB4IHNvbGlkICMyNjM3NGR9dGh7Y29sb3I6dmFyKC0tbXV0ZWQpO2JhY2tncm91bmQ6IzExMWMyYztwb3NpdGlvbjpzdGlja3k7dG9wOjB9Lndpbntjb2xvcjp2YXIoLS1ncmVlbil9Lmxvc3N7Y29sb3I6dmFyKC0tcmVkKX0ucGVuZGluZ3tjb2xvcjp2YXIoLS1nb2xkKX0udG9vbGJhcntkaXNwbGF5OmZsZXg7Z2FwOjhweDthbGlnbi1pdGVtczpjZW50ZXI7ZmxleC13cmFwOndyYXB9aW5wdXQsYnV0dG9ue2ZvbnQ6aW5oZXJpdDtjb2xvcjp2YXIoLS10eHQpO2JhY2tncm91bmQ6IzBkMTcyNTtib3JkZXI6MXB4IHNvbGlkIHZhcigtLWxpbmUpO2JvcmRlci1yYWRpdXM6OXB4O3BhZGRpbmc6OXB4IDExcHh9YnV0dG9ue2N1cnNvcjpwb2ludGVyfWJ1dHRvbjpob3Zlcntib3JkZXItY29sb3I6dmFyKC0tYmx1ZSl9LmVtcHR5e3BhZGRpbmc6MjVweDt0ZXh0LWFsaWduOmNlbnRlcjtjb2xvcjp2YXIoLS1tdXRlZCl9Zm9vdGVye3RleHQtYWxpZ246Y2VudGVyO3BhZGRpbmc6MjRweDtjb2xvcjojNmU4MjllO2ZvbnQtc2l6ZToxMXB4fQpAbWVkaWEobWF4LXdpZHRoOjkwMHB4KXsudGFibGUtZ3JpZHtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDMsMWZyKX19QG1lZGlhKG1heC13aWR0aDo2MjBweCl7bWFpbntwYWRkaW5nOjEzcHh9LnRhYmxlLWdyaWR7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgyLG1pbm1heCgwLDFmcikpO2dhcDo5cHh9LnRhYmxlLWNhcmR7cGFkZGluZzoxMXB4fS5zdW1tYXJ5e2dhcDo4cHh9LnN0YXR7cGFkZGluZzoxMHB4fS5zdGF0IHN0cm9uZ3tmb250LXNpemU6MThweH0uaW5mby1ncmlke2dyaWQtdGVtcGxhdGUtY29sdW1uczoxZnIgMWZyfS5pbmZvOmxhc3QtY2hpbGR7Z3JpZC1jb2x1bW46c3BhbiAyfS5yb2Fke2dyaWQtdGVtcGxhdGUtY29sdW1uczpyZXBlYXQoOCwxZnIpO2dhcDo1cHh9Lmhlcm8gaDF7Zm9udC1zaXplOjE5cHh9aGVhZGVye3BhZGRpbmc6MCAxM3B4fX0KPC9zdHlsZT48L2hlYWQ+PGJvZHk+CjxoZWFkZXI+PGRpdiBjbGFzcz0iYnJhbmQiPjxkaXYgY2xhc3M9ImxvZ28iPk48L2Rpdj48ZGl2Pk5PVkEgPHNwYW4gc3R5bGU9ImNvbG9yOiM3MGI3ZmYiPkJDUjwvc3Bhbj48ZGl2IGNsYXNzPSJtdXRlZCIgc3R5bGU9ImZvbnQtc2l6ZTo5cHg7bGV0dGVyLXNwYWNpbmc6MnB4O2ZvbnQtd2VpZ2h0OjUwMCI+QkFDQ0FSQVQgQU5BTFlUSUNTPC9kaXY+PC9kaXY+PC9kaXY+PGRpdiBjbGFzcz0ic3RhdHVzIj7il48gPHNwYW4gaWQ9ImNvbm5lY3Rpb24iPsSQQU5HIEvhur5UIE7hu5BJPC9zcGFuPjwvZGl2PjwvaGVhZGVyPgo8bWFpbj4KPHNlY3Rpb24gaWQ9ImxvYmJ5IiBjbGFzcz0icGFnZSBhY3RpdmUiPgogPGRpdiBjbGFzcz0iaGVybyI+PGRpdj48aDE+U+G6ok5IIELDgE4gQkFDQ0FSQVQ8L2gxPjxwPkNo4buNbiBt4buZdCBiw6BuIMSR4buDIG3hu58gbcOgbiBow6xuaCBk4buxIMSRb8OhbiByacOqbmcuPC9wPjwvZGl2PjxkaXYgY2xhc3M9InRvb2xiYXIiPjxpbnB1dCBpZD0ic2VhcmNoIiBwbGFjZWhvbGRlcj0iVMOsbSBtw6MgYsOgbi4uLiIgc3R5bGU9IndpZHRoOjEyNXB4Ij48YnV0dG9uIGlkPSJyZWZyZXNoIj5Mw6BtIG3hu5tpPC9idXR0b24+PC9kaXY+PC9kaXY+CiA8ZGl2IGNsYXNzPSJzdW1tYXJ5Ij48ZGl2IGNsYXNzPSJzdGF0Ij48c21hbGw+VOG7lE5HIFPhu5AgQsOATjwvc21hbGw+PHN0cm9uZyBpZD0idG90YWwiPjI2PC9zdHJvbmc+PC9kaXY+PGRpdiBjbGFzcz0ic3RhdCI+PHNtYWxsPsSQw4MgxJDDgU5IIEdJw4E8L3NtYWxsPjxzdHJvbmcgaWQ9ImV2YWx1YXRlZCI+MDwvc3Ryb25nPjwvZGl2PjxkaXYgY2xhc3M9InN0YXQiPjxzbWFsbD5U4bu2IEzhu4YgVEjhuq5ORzwvc21hbGw+PHN0cm9uZyBpZD0id2lucmF0ZSI+MC4wMCU8L3N0cm9uZz48L2Rpdj48L2Rpdj4KIDxkaXYgaWQ9InRhYmxlR3JpZCIgY2xhc3M9InRhYmxlLWdyaWQiPjxkaXYgY2xhc3M9ImVtcHR5Ij7EkGFuZyB04bqjaSBkYW5oIHPDoWNoIGLDoG4uLi48L2Rpdj48L2Rpdj4KPC9zZWN0aW9uPgo8c2VjdGlvbiBpZD0idGFibGVQYWdlIiBjbGFzcz0icGFnZSI+CiA8ZGl2IGNsYXNzPSJkZXRhaWwtdG9wIj48ZGl2PjxidXR0b24gY2xhc3M9ImJhY2siIGlkPSJiYWNrIj7ihpAgUXVheSBs4bqhaSBz4bqjbmg8L2J1dHRvbj48aDEgaWQ9InRhYmxlVGl0bGUiIHN0eWxlPSJtYXJnaW4tdG9wOjEycHgiPkLDgE4gQkFOMDE8L2gxPjxkaXYgY2xhc3M9Im11dGVkIiBzdHlsZT0iZm9udC1zaXplOjEycHgiPk3DoG4gaMOsbmggcGjDom4gdMOtY2ggdsOgIGThu7EgxJFvw6FuIHJpw6puZyBj4bunYSBiw6BuPC9kaXY+PC9kaXY+PGJ1dHRvbiBpZD0icmVmcmVzaERldGFpbCI+4oa7IEPhuq1wIG5o4bqtdDwvYnV0dG9uPjwvZGl2PgogPGRpdiBpZD0iZGV0YWlsQ29udGVudCI+PGRpdiBjbGFzcz0iZW1wdHkiPsSQYW5nIHThuqNpIGThu68gbGnhu4d1Li4uPC9kaXY+PC9kaXY+CiA8ZGl2IGNsYXNzPSJzZWN0aW9uLXRpdGxlIj5C4bqiTkcgQ+G6plUgLyBM4buKQ0ggU+G7rCBL4bq+VCBRVeG6ojwvZGl2PjxkaXYgaWQ9InJvYWQiIGNsYXNzPSJyb2FkIj48L2Rpdj4KIDxkaXYgY2xhc3M9InNlY3Rpb24tdGl0bGUiPkzhu4pDSCBT4busIEThu7AgxJBPw4FOIEPhu6ZBIELDgE48L2Rpdj48ZGl2IGNsYXNzPSJoaXN0b3J5LXdyYXAiPjx0YWJsZT48dGhlYWQ+PHRyPjx0aD5E4buwIMSQT8OBTjwvdGg+PHRoPsSQSeG7gk0gVMONTiBISeG7hlU8L3RoPjx0aD5L4bq+VCBRVeG6oiBUSOG7sEM8L3RoPjx0aD5UUuG6oE5HIFRIw4FJPC90aD48dGg+TOG7nEkvTOG7ljwvdGg+PC90cj48L3RoZWFkPjx0Ym9keSBpZD0idGFibGVIaXN0b3J5Ij48dHI+PHRkIGNvbHNwYW49IjUiIGNsYXNzPSJlbXB0eSI+xJBhbmcgdOG6o2kuLi48L3RkPjwvdHI+PC90Ym9keT48L3RhYmxlPjwvZGl2PgogPGRpdiBjbGFzcz0ic2VjdGlvbi10aXRsZSI+QuG6ok5HIFTDjU5IIFRI4bquTkcgLyBUSFVBPC9kaXY+PGRpdiBjbGFzcz0iaW5mby1ncmlkIj48ZGl2IGNsYXNzPSJpbmZvIj48c21hbGw+VEjhuq5ORzwvc21hbGw+PHN0cm9uZyBjbGFzcz0id2luIiBpZD0id2lucyI+MDwvc3Ryb25nPjwvZGl2PjxkaXYgY2xhc3M9ImluZm8iPjxzbWFsbD5USFVBPC9zbWFsbD48c3Ryb25nIGNsYXNzPSJsb3NzIiBpZD0ibG9zc2VzIj4wPC9zdHJvbmc+PC9kaXY+PGRpdiBjbGFzcz0iaW5mbyI+PHNtYWxsPlThu7YgTOG7hiBUSOG6rk5HPC9zbWFsbD48c3Ryb25nIGlkPSJyYXRlIj4wLjAwJTwvc3Ryb25nPjwvZGl2PjwvZGl2PgogPGRpdiBjbGFzcz0idG9vbGJhciIgc3R5bGU9Im1hcmdpbi10b3A6MTJweCI+PGxhYmVsIGNsYXNzPSJtdXRlZCIgZm9yPSJzdGFrZSIgc3R5bGU9ImZvbnQtc2l6ZToxMnB4Ij5N4bupYyBjxrDhu6NjIHRoZW8gZMO1aTwvbGFiZWw+PGlucHV0IGlkPSJzdGFrZSIgdHlwZT0ibnVtYmVyIiBtaW49Ii4wMSIgc3RlcD0iLjAxIiB2YWx1ZT0iMSIgc3R5bGU9IndpZHRoOjExMHB4Ij48YnV0dG9uIGlkPSJzYXZlU3Rha2UiPkzGsHUgbeG7qWMgY8aw4bujYzwvYnV0dG9uPjwvZGl2Pgo8L3NlY3Rpb24+CjwvbWFpbj48Zm9vdGVyPk5PVkEgQkNSIMK3IEPDoWMgbeG6q3UgY+G6p3UgY2jhu4kgbcO0IHThuqMgZOG7ryBsaeG7h3UgxJHDoyB4deG6pXQgaGnhu4duLCBraMO0bmcgYuG6o28gxJHhuqNtIGvhur90IHF14bqjIHRp4bq/cCB0aGVvLjwvZm9vdGVyPgo8c2NyaXB0Pgpjb25zdCAkPWlkPT5kb2N1bWVudC5nZXRFbGVtZW50QnlJZChpZCk7bGV0IHRhYmxlcz17fSxjdXJyZW50PSJCQU4wMSIscmVmcmVzaExvb3A7CmNvbnN0IGVzYz1zPT5TdHJpbmcocz8/IiIpLnJlcGxhY2UoL1smPD4iJ10vZyxjPT4oeyImIjoiJmFtcDsiLCI8IjoiJmx0OyIsIj4iOiImZ3Q7IiwnIic6IiZxdW90OyIsIiciOiImIzM5OyJ9W2NdKSk7CmNvbnN0IHNpZGU9cz0+cz09PSJQIj8iTkjDgCBDT04iOnM9PT0iQiI/Ik5Iw4AgQ8OBSSI6IuKAlCI7CmFzeW5jIGZ1bmN0aW9uIGFwaSh1cmwsb3B0KXtsZXQgcj1hd2FpdCBmZXRjaCh1cmwsb3B0KTtsZXQgZD1hd2FpdCByLmpzb24oKTtpZighci5vayl0aHJvdyBFcnJvcihkLmVycm9yfHwiTOG7l2kgQVBJIik7cmV0dXJuIGR9CmZ1bmN0aW9uIHNob3dQYWdlKG5hbWUpeyQoImxvYmJ5IikuY2xhc3NMaXN0LnRvZ2dsZSgiYWN0aXZlIixuYW1lPT09ImxvYmJ5Iik7JCgidGFibGVQYWdlIikuY2xhc3NMaXN0LnRvZ2dsZSgiYWN0aXZlIixuYW1lPT09InRhYmxlIik7d2luZG93LnNjcm9sbFRvKDAsMCl9CmZ1bmN0aW9uIG9wZW5UYWJsZShpZCl7Y3VycmVudD1pZDskKCJ0YWJsZVRpdGxlIikudGV4dENvbnRlbnQ9IkLDgE4gIitpZDtzaG93UGFnZSgidGFibGUiKTtyZW5kZXJEZXRhaWwoKTtsb2FkVGFibGVIaXN0b3J5KCk7cmVmcmVzaCgpfQpmdW5jdGlvbiByZW5kZXJMb2JieSgpe2xldCBxPSQoInNlYXJjaCIpLnZhbHVlLnRyaW0oKS50b1VwcGVyQ2FzZSgpO2xldCBsaXN0PU9iamVjdC5lbnRyaWVzKHRhYmxlcykuZmlsdGVyKChbaWRdKT0+aWQuaW5jbHVkZXMocSkpOyQoInRhYmxlR3JpZCIpLmlubmVySFRNTD1saXN0Lm1hcCgoW2lkLGRdKT0+YDxhcnRpY2xlIGNsYXNzPSJ0YWJsZS1jYXJkIiBkYXRhLWlkPSIke2lkfSI+PGRpdiBjbGFzcz0idGFibGUtaGVhZCI+PHNwYW4gY2xhc3M9InRhYmxlLW5hbWUiPiR7aWR9PC9zcGFuPjxzcGFuIGNsYXNzPSJ0YWciPiR7ZC5hdmFpbGFibGU/IkPDkyBE4buuIExJ4buGVSI6IkNIxq9BIEPDkyBEQVRBIn08L3NwYW4+PC9kaXY+PGRpdiBjbGFzcz0idGFibGUtcGljayAke2QuZHVfZG9hbl9jb2RlPT09IlAiPyJjb24iOiJjYWkifSI+JHtlc2MoZC5kdV9kb2FufHwiQ0jhu5wgROG7riBMSeG7hlUiKX08L2Rpdj48ZGl2IGNsYXNzPSJjb25maWRlbmNlIj7EkGnhu4NtIHTDrW4gaGnhu4d1OiAke2VzYyhkLmRvX3Rpbl9jYXl8fCLigJQiKX08L2Rpdj48ZGl2IGNsYXNzPSJiZWFkcyI+JHtbLi4uKGQua2V0X3F1YXx8IiIpLnNsaWNlKC04KV0ubWFwKHg9PmA8c3BhbiBjbGFzcz0iYmVhZCAke3h9Ij4ke3h9PC9zcGFuPmApLmpvaW4oIiIpfTwvZGl2PjwvYXJ0aWNsZT5gKS5qb2luKCIiKXx8JzxkaXYgY2xhc3M9ImVtcHR5Ij5LaMO0bmcgdMOsbSB0aOG6pXkgYsOgbi48L2Rpdj4nO2RvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGwoIi50YWJsZS1jYXJkIikuZm9yRWFjaChjPT5jLm9uY2xpY2s9KCk9Pm9wZW5UYWJsZShjLmRhdGFzZXQuaWQpKX0KZnVuY3Rpb24gcmVuZGVyRGV0YWlsKCl7bGV0IGQ9dGFibGVzW2N1cnJlbnRdO2lmKCFkKXskKCJkZXRhaWxDb250ZW50IikuaW5uZXJIVE1MPSc8ZGl2IGNsYXNzPSJlbXB0eSI+Q2jGsGEgY8OzIGThu68gbGnhu4d1IGLDoG4uPC9kaXY+JztyZXR1cm59bGV0IG49ZC5kaWVtX3Rpbl9oaWV1fHw1MDskKCJkZXRhaWxDb250ZW50IikuaW5uZXJIVE1MPWA8ZGl2IGNsYXNzPSJwaWNrLWNhcmQiPjxkaXYgY2xhc3M9InBpY2stbGFiZWwiPkThu7AgxJBPw4FOIEhJ4buGTiBU4bqgSTwvZGl2PjxkaXYgY2xhc3M9InBpY2stdmFsdWUgJHtkLmR1X2RvYW5fY29kZT09PSJQIj8iY29uIjoiY2FpIn0iPiR7ZXNjKGQuZHVfZG9hbnx8IkNI4bucIEThu64gTEnhu4ZVIil9PC9kaXY+PGRpdj7EkGnhu4NtIHTDrW4gaGnhu4d1IHRoYW0ga2jhuqNvOiA8Yj4ke24udG9GaXhlZCgyKX0lPC9iPjwvZGl2PjxkaXYgY2xhc3M9Im1ldGVyIj48c3BhbiBzdHlsZT0id2lkdGg6JHtufSUiPjwvc3Bhbj48L2Rpdj48L2Rpdj48ZGl2IGNsYXNzPSJpbmZvLWdyaWQiPjxkaXYgY2xhc3M9ImluZm8iPjxzbWFsbD5MT+G6oEkgQ+G6plU8L3NtYWxsPjxzdHJvbmc+JHtlc2MoZC5sb2FpX2NhdXx8IkNoxrBhIHLDtSIpfTwvc3Ryb25nPjwvZGl2PjxkaXYgY2xhc3M9ImluZm8iPjxzbWFsbD5UUuG6oE5HIFRIw4FJPC9zbWFsbD48c3Ryb25nPiR7ZC5wcmVkaWN0aW9uX3N0YXR1cz09PSJwZW5kaW5nIj8ixJBBTkcgQ0jhu5wgS+G6vlQgUVXhuqIiOiLEkMODIEPhuqxQIE5I4bqsVCJ9PC9zdHJvbmc+PC9kaXY+PGRpdiBjbGFzcz0iaW5mbyI+PHNtYWxsPlPhu5AgS+G6vlQgUVXhuqIgxJDDgyBHSEkgTkjhuqxOPC9zbWFsbD48c3Ryb25nPiR7KGQua2V0X3F1YXx8IiIpLmxlbmd0aH08L3N0cm9uZz48L2Rpdj48L2Rpdj48cCBjbGFzcz0ibXV0ZWQiIHN0eWxlPSJmb250LXNpemU6MTJweCI+JHtlc2MoZC5jaGlfdGlldF9jYXV8fCIiKX08L3A+YDskKCJyb2FkIikuaW5uZXJIVE1MPVsuLi4oZC5rZXRfcXVhfHwiIildLnNsaWNlKC02MCkubWFwKHg9PmA8c3BhbiBjbGFzcz0iYmVhZCAke3h9Ij4ke3h9PC9zcGFuPmApLmpvaW4oIiIpfQphc3luYyBmdW5jdGlvbiBsb2FkVGFibGVIaXN0b3J5KCl7dHJ5e2xldCBkPWF3YWl0IGFwaSgiL2FwaS9oaXN0b3J5P2xpbWl0PTI1MCZiYW49IitlbmNvZGVVUklDb21wb25lbnQoY3VycmVudCkpO2xldCBzZXR0bGVkPWQuaXRlbXMuZmlsdGVyKHg9Pnguc3RhdHVzIT09InBlbmRpbmciKSx3aW5zPXNldHRsZWQuZmlsdGVyKHg9Pnguc3RhdHVzPT09IndpbiIpLmxlbmd0aCxsb3NzPXNldHRsZWQubGVuZ3RoLXdpbnM7JCgid2lucyIpLnRleHRDb250ZW50PXdpbnM7JCgibG9zc2VzIikudGV4dENvbnRlbnQ9bG9zczskKCJyYXRlIikudGV4dENvbnRlbnQ9KHNldHRsZWQubGVuZ3RoPyh3aW5zL3NldHRsZWQubGVuZ3RoKjEwMCk6MCkudG9GaXhlZCgyKSsiJSI7JCgidGFibGVIaXN0b3J5IikuaW5uZXJIVE1MPWQuaXRlbXMubWFwKHg9PmA8dHI+PHRkIGNsYXNzPSIke3gucHJlZGljdGVkPT09IlAiPyJjb24iOiJjYWkifSI+JHtzaWRlKHgucHJlZGljdGVkKX08L3RkPjx0ZD4ke051bWJlcih4LmNvbmZpZGVuY2UpLnRvRml4ZWQoMil9JTwvdGQ+PHRkPiR7eC5hY3R1YWw/c2lkZSh4LmFjdHVhbCk6IuKAlCJ9PC90ZD48dGQgY2xhc3M9IiR7eC5zdGF0dXN9Ij4ke3guc3RhdHVzPT09IndpbiI/IlRI4bquTkciOnguc3RhdHVzPT09Imxvc3MiPyJUSFVBIjoixJBBTkcgQ0jhu5wifTwvdGQ+PHRkPiR7eC5wcm9maXQ9PW51bGw/IuKAlCI6TnVtYmVyKHgucHJvZml0KS50b0ZpeGVkKDIpfTwvdGQ+PC90cj5gKS5qb2luKCIiKXx8Jzx0cj48dGQgY29sc3Bhbj0iNSIgY2xhc3M9ImVtcHR5Ij5DaMawYSBjw7MgbOG7i2NoIHPhu60gZOG7sSDEkW/DoW4uPC90ZD48L3RyPid9Y2F0Y2goZSl7Y29uc29sZS5lcnJvcihlKX19CmFzeW5jIGZ1bmN0aW9uIHJlZnJlc2goKXt0cnl7JCgiY29ubmVjdGlvbiIpLnRleHRDb250ZW50PSLEkEFORyBL4bq+VCBO4buQSSI7dGFibGVzPWF3YWl0IGFwaSgiL2FwaS9iYW4iKTskKCJ0b3RhbCIpLnRleHRDb250ZW50PU9iamVjdC5rZXlzKHRhYmxlcykubGVuZ3RoO3JlbmRlckxvYmJ5KCk7aWYoJCgidGFibGVQYWdlIikuY2xhc3NMaXN0LmNvbnRhaW5zKCJhY3RpdmUiKSl7cmVuZGVyRGV0YWlsKCk7YXdhaXQgbG9hZFRhYmxlSGlzdG9yeSgpfWxldCBoPWF3YWl0IGFwaSgiL2FwaS9oaXN0b3J5P2xpbWl0PTUwMCIpOyQoImV2YWx1YXRlZCIpLnRleHRDb250ZW50PWguc3RhdHMudG90YWw7JCgid2lucmF0ZSIpLnRleHRDb250ZW50PWguc3RhdHMud2luUmF0ZS50b0ZpeGVkKDIpKyIlIjskKCJjb25uZWN0aW9uIikudGV4dENvbnRlbnQ9IlRS4buwQyBUVVnhur5OIn1jYXRjaChlKXskKCJjb25uZWN0aW9uIikudGV4dENvbnRlbnQ9Ik3huqRUIEvhur5UIE7hu5BJIjtjb25zb2xlLmVycm9yKGUpfX0KJCgiYmFjayIpLm9uY2xpY2s9KCk9PnNob3dQYWdlKCJsb2JieSIpOyQoInJlZnJlc2giKS5vbmNsaWNrPXJlZnJlc2g7JCgicmVmcmVzaERldGFpbCIpLm9uY2xpY2s9cmVmcmVzaDskKCJzZWFyY2giKS5vbmlucHV0PXJlbmRlckxvYmJ5OwokKCJzYXZlU3Rha2UiKS5vbmNsaWNrPWFzeW5jKCk9Pnt0cnl7YXdhaXQgYXBpKCIvYXBpL3NldHRpbmdzIix7bWV0aG9kOiJQT1NUIixoZWFkZXJzOnsiQ29udGVudC1UeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LGJvZHk6SlNPTi5zdHJpbmdpZnkoe3N0YWtlOk51bWJlcigkKCJzdGFrZSIpLnZhbHVlKSxiYW5rZXJDb21taXNzaW9uOi4wNX0pfSk7YWxlcnQoIsSQw6MgbMawdSBt4bupYyBjxrDhu6NjIHRoZW8gZMO1aS4iKX1jYXRjaChlKXthbGVydChlLm1lc3NhZ2UpfX07CmFwaSgiL2FwaS9zZXR0aW5ncyIpLnRoZW4ocz0+JCgic3Rha2UiKS52YWx1ZT1zLnN0YWtlKS5jYXRjaCgoKT0+e30pO3JlZnJlc2goKTtyZWZyZXNoTG9vcD1zZXRJbnRlcnZhbChyZWZyZXNoLDEwMDAwKTsKPC9zY3JpcHQ+PC9ib2R5PjwvaHRtbD4=", "base64").toString("utf8");
app.get("/", (req, res) => res.type("html").send(APP_HTML));

app.get("/api/health", (req, res) => res.json({
  ok: true,
  service: "NOVA BCR",
  sourceError,
  polling: { intervalMs: POLL_INTERVAL_MS, staleMinutes: STALE_MINUTES, activeTables: banList.filter(isFresh).length }
}));
app.get("/api/ban", async (req, res) => {
  try { res.json(await getAllData()); }
  catch (e) { res.status(502).json({ error: "Không lấy được dữ liệu nguồn", detail: e.message }); }
});
app.get("/api/fullban", async (req, res) => {
  try {
    const danh_sach = await getAllData();
    res.json({ tong_ban: banList.length, danh_sach, sourceError });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/:ban", async (req, res) => {
  const id = normalizeBanId(req.params.ban);
  if (!banList.includes(id)) return res.status(404).json({ error: "Mã bàn không hợp lệ" });
  try {
    const all = await fetchAll();
    updateFreshness(all);
    if (!isFresh(id)) return res.status(404).json({ error: "Bàn không có cập nhật mới trong thời gian cho phép." });
    res.json(buildBanData(findRaw(all, id), id));
    saveStore();
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/history", (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const ban = req.query.ban ? normalizeBanId(req.query.ban) : null;
  const items = historyStore.predictions.filter(p => !ban || p.banId === ban).slice(0, limit);
  const settled = items.filter(p => p.status !== "pending");
  const wins = settled.filter(p => p.status === "win").length;
  const losses = settled.filter(p => p.status === "loss").length;
  const profit = settled.reduce((sum, p) => sum + (Number(p.profit) || 0), 0);
  res.json({ items, stats: { total: settled.length, wins, losses, pending: items.length - settled.length, winRate: settled.length ? Number((wins / settled.length * 100).toFixed(2)) : 0, profit: Number(profit.toFixed(2)) } });
});
app.get("/api/settings", (req, res) => res.json(historyStore.settings));
app.post("/api/settings", (req, res) => {
  const stake = Number(req.body.stake);
  const commission = Number(req.body.bankerCommission);
  if (!Number.isFinite(stake) || stake <= 0 || !Number.isFinite(commission) || commission < 0 || commission > 1) {
    return res.status(400).json({ error: "Mức cược phải > 0 và hoa hồng từ 0 đến 1." });
  }
  historyStore.settings = { stake, bankerCommission: commission };
  saveStore();
  res.json({ ok: true, settings: historyStore.settings });
});
app.post("/api/history/reset", (req, res) => {
  historyStore.predictions = [];
  saveStore();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`NOVA BCR chạy tại http://localhost:${PORT}`);
  console.log(`Tự kiểm tra API mỗi ${POLL_INTERVAL_MS / 1000}s; ẩn bàn đứng yên quá ${STALE_MINUTES} phút.`);
  pollSource();
  setInterval(pollSource, POLL_INTERVAL_MS);
});
