const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const SOURCE_URL = process.env.SOURCE_URL || "https://bcf-ayt4.onrender.com/sexy/all";
const CACHE_MS = Number(process.env.CACHE_MS || 3000);
const HISTORY_FILE = path.join(__dirname, "data", "history.json");
const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || "";
const KEEP_ALIVE_MS = Math.max(60000, Number(process.env.KEEP_ALIVE_MS || 10 * 60 * 1000));
let lastKeepAlive = null;
let keepAliveError = null;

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
let historyStore = { predictions: [] };

function ensureStore() {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  if (fs.existsSync(HISTORY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
      historyStore = { predictions: Array.isArray(parsed.predictions) ? parsed.predictions : [] };
      for (const item of historyStore.predictions) {
        delete item.profit; delete item.stake; delete item.bet; delete item.amount; delete item.payout;
        delete item.generatedAt; delete item.settledAt; delete item.createdAt; delete item.updatedAt;
        delete item.timestamp; delete item.time; delete item.date;
      }
    } catch (e) {
      console.error("Không đọc được history.json:", e.message);
    }
  } else {
    saveStore();
  }
}
function saveStore() {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  for (const item of historyStore.predictions) {
    delete item.generatedAt; delete item.settledAt; delete item.createdAt; delete item.updatedAt;
    delete item.timestamp; delete item.time; delete item.date;
    delete item.profit; delete item.stake; delete item.bet; delete item.amount; delete item.payout;
  }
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

  return { type: "Cầu hỗn hợp", next: null, strength: 0, detail: "" };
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
        id: `${banId}-${results.length}-${results}`,
        banId,
        ...p,
        status: "pending",
        actual: null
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


const APP_HTML = Buffer.from("PCFET0NUWVBFIGh0bWw+CjxodG1sIGxhbmc9InZpIj48aGVhZD4KPG1ldGEgY2hhcnNldD0iVVRGLTgiPjxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsaW5pdGlhbC1zY2FsZT0xIj4KPG1ldGEgbmFtZT0idGhlbWUtY29sb3IiIGNvbnRlbnQ9IiMwODBlMTkiPjx0aXRsZT5OT1ZBIEJDUjwvdGl0bGU+CjxzdHlsZT4KOnJvb3R7LS1iZzojMDgwZTE5Oy0tcGFuZWw6IzExMWMyYzstLXBhbmVsMjojMTUyNDNhOy0tbGluZTojMjYzYTU1Oy0tdHh0OiNlZGY0ZmY7LS1tdXRlZDojOTFhNWMwOy0tYmx1ZTojNjliMWZmOy0tZ29sZDojZThiYjY3Oy0tZ3JlZW46IzM2Yzk5NTstLXJlZDojZjA3ODgzfQoqe2JveC1zaXppbmc6Ym9yZGVyLWJveH1ib2R5e21hcmdpbjowO2JhY2tncm91bmQ6cmFkaWFsLWdyYWRpZW50KGVsbGlwc2UgYXQgMTUlIC0xNSUsIzFiMzY1OCAwLHRyYW5zcGFyZW50IDQyJSksdmFyKC0tYmcpO2NvbG9yOnZhcigtLXR4dCk7Zm9udDoxNHB4LzEuNDUgc3lzdGVtLXVpLC1hcHBsZS1zeXN0ZW0sU2Vnb2UgVUksc2Fucy1zZXJpZn0KaGVhZGVye2hlaWdodDo2NnB4O2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47cGFkZGluZzowIDIwcHg7Ym9yZGVyLWJvdHRvbToxcHggc29saWQgdmFyKC0tbGluZSk7YmFja2dyb3VuZDojMGIxNDIyZWQ7cG9zaXRpb246c3RpY2t5O3RvcDowO3otaW5kZXg6NDtiYWNrZHJvcC1maWx0ZXI6Ymx1cigxMnB4KX0KLmJyYW5ke2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjEwcHg7Zm9udC13ZWlnaHQ6OTAwO2xldHRlci1zcGFjaW5nOjEuM3B4fS5sb2dve3dpZHRoOjM0cHg7aGVpZ2h0OjM0cHg7Ym9yZGVyLXJhZGl1czoxMHB4O2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTQ1ZGVnLCM1Y2FhZmYsIzIxNGI4MCl9Lm11dGVke2NvbG9yOnZhcigtLW11dGVkKX0uc3RhdHVze2ZvbnQtc2l6ZToxMXB4O2NvbG9yOnZhcigtLWdyZWVuKX0KbWFpbnttYXgtd2lkdGg6MTI1MHB4O21hcmdpbjphdXRvO3BhZGRpbmc6MjJweH0ucGFnZXtkaXNwbGF5Om5vbmV9LnBhZ2UuYWN0aXZle2Rpc3BsYXk6YmxvY2t9Lmhlcm97ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmVuZDtqdXN0aWZ5LWNvbnRlbnQ6c3BhY2UtYmV0d2VlbjtnYXA6MTJweDttYXJnaW4tYm90dG9tOjE4cHh9Lmhlcm8gaDF7Zm9udC1zaXplOjIycHg7bWFyZ2luOjAgMCAzcHh9Lmhlcm8gcHttYXJnaW46MDtjb2xvcjp2YXIoLS1tdXRlZCk7Zm9udC1zaXplOjEycHh9Ci5zdW1tYXJ5e2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDMsMWZyKTtnYXA6MTJweDttYXJnaW4tYm90dG9tOjE4cHh9LnN0YXQsLnBhbmVse2JhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KDE0NWRlZywjMTQyMjM4LCMxMDFhMjkpO2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxNHB4fS5zdGF0e3BhZGRpbmc6MTRweH0uc3RhdCBzbWFsbHtjb2xvcjp2YXIoLS1tdXRlZCl9LnN0YXQgc3Ryb25ne2Rpc3BsYXk6YmxvY2s7Zm9udC1zaXplOjIycHg7bWFyZ2luLXRvcDo0cHh9Ci50YWJsZS1ncmlke2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDQsbWlubWF4KDAsMWZyKSk7Z2FwOjEycHh9LnRhYmxlLWNhcmR7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTQ1ZGVnLCMxNDIyMzgsIzBlMTgyNyk7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjEzcHg7cGFkZGluZzoxNHB4O2N1cnNvcjpwb2ludGVyO3RyYW5zaXRpb246LjE1czttaW4td2lkdGg6MH0udGFibGUtY2FyZDpob3Zlcntib3JkZXItY29sb3I6dmFyKC0tYmx1ZSk7dHJhbnNmb3JtOnRyYW5zbGF0ZVkoLTJweCl9LnRhYmxlLWhlYWR7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6NXB4fS50YWJsZS1uYW1le2ZvbnQtd2VpZ2h0OjgwMDtmb250LXNpemU6MTVweH0udGFne2ZvbnQtc2l6ZToxMHB4O2NvbG9yOiNiOGQ2ZmE7YmFja2dyb3VuZDojMWMzMDRhO3BhZGRpbmc6M3B4IDdweDtib3JkZXItcmFkaXVzOjIwcHh9LnRhYmxlLXBpY2t7Zm9udC1zaXplOjE2cHg7Zm9udC13ZWlnaHQ6OTAwO21hcmdpbjoxM3B4IDAgMnB4fS5jb257Y29sb3I6dmFyKC0tYmx1ZSl9LmNhaXtjb2xvcjp2YXIoLS1nb2xkKX0uY29uZmlkZW5jZXtmb250LXNpemU6MTFweDtjb2xvcjp2YXIoLS1tdXRlZCl9LmJlYWRze2Rpc3BsYXk6ZmxleDtnYXA6NHB4O2ZsZXgtd3JhcDp3cmFwO21hcmdpbi10b3A6MTFweH0uYmVhZHt3aWR0aDoxNXB4O2hlaWdodDoxNXB4O2JvcmRlcjoxcHggc29saWQgY3VycmVudENvbG9yO2JvcmRlci1yYWRpdXM6NTAlO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Zm9udC1zaXplOjhweDtmb250LXdlaWdodDo4MDB9LlB7Y29sb3I6dmFyKC0tYmx1ZSl9LkJ7Y29sb3I6dmFyKC0tZ29sZCl9LlR7Y29sb3I6dmFyKC0tZ3JlZW4pfQoucGFuZWx7cGFkZGluZzoxN3B4fS5iYWNre2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7YmFja2dyb3VuZDojMTAxYjJiO2JvcmRlci1yYWRpdXM6OXB4O3BhZGRpbmc6OXB4IDEycHg7Y3Vyc29yOnBvaW50ZXI7Y29sb3I6dmFyKC0tdHh0KX0uZGV0YWlsLXRvcHtkaXNwbGF5OmZsZXg7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoxMnB4O21hcmdpbi1ib3R0b206MTVweH0uZGV0YWlsLXRvcCBoMXttYXJnaW46MDtmb250LXNpemU6MjFweH0ucGljay1jYXJke3BhZGRpbmc6MjJweDtib3JkZXItcmFkaXVzOjE0cHg7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTMwZGVnLCMxNDJiNDcsIzEwMWIyYyk7Ym9yZGVyOjFweCBzb2xpZCAjMzE1Mjc2O21hcmdpbi1ib3R0b206MTRweH0ucGljay1sYWJlbHtmb250LXNpemU6MTFweDtjb2xvcjp2YXIoLS1tdXRlZCk7bGV0dGVyLXNwYWNpbmc6MXB4fS5waWNrLXZhbHVle2ZvbnQtc2l6ZTozMnB4O2ZvbnQtd2VpZ2h0Ojk1MDttYXJnaW46N3B4IDB9Lm1ldGVye2hlaWdodDo4cHg7YmFja2dyb3VuZDojMjkzYjUyO2JvcmRlci1yYWRpdXM6MjBweDtvdmVyZmxvdzpoaWRkZW47bWFyZ2luLXRvcDoxMXB4fS5tZXRlciBzcGFue2hlaWdodDoxMDAlO2Rpc3BsYXk6YmxvY2s7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoOTBkZWcsIzM2N2ZjNCwjNzliZGZmKTtib3JkZXItcmFkaXVzOjIwcHh9LmluZm8tZ3JpZHtkaXNwbGF5OmdyaWQ7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgzLDFmcik7Z2FwOjEwcHg7bWFyZ2luLWJvdHRvbToxNHB4fS5pbmZve3BhZGRpbmc6MTRweDtiYWNrZ3JvdW5kOiMwZDE3MjU7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjExcHh9LmluZm8gc21hbGx7Y29sb3I6dmFyKC0tbXV0ZWQpfS5pbmZvIHN0cm9uZ3tkaXNwbGF5OmJsb2NrO21hcmdpbi10b3A6NXB4O2ZvbnQtc2l6ZToxNnB4fS5zZWN0aW9uLXRpdGxle2ZvbnQtc2l6ZToxM3B4O2ZvbnQtd2VpZ2h0OjgwMDttYXJnaW46MThweCAwIDEwcHh9LnJvYWR7ZGlzcGxheTpncmlkO2dyaWQtdGVtcGxhdGUtY29sdW1uczpyZXBlYXQoMTIsMWZyKTtnYXA6NnB4O3BhZGRpbmc6MTRweDtiYWNrZ3JvdW5kOiMwZDE3MjU7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjEycHh9LnJvYWQgLmJlYWR7d2lkdGg6MjRweDtoZWlnaHQ6MjRweDtmb250LXNpemU6MTBweDtqdXN0aWZ5LXNlbGY6Y2VudGVyfS5oaXN0b3J5LXdyYXB7b3ZlcmZsb3c6YXV0bzttYXgtaGVpZ2h0OjM1MHB4O2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxMHB4fXRhYmxle3dpZHRoOjEwMCU7Ym9yZGVyLWNvbGxhcHNlOmNvbGxhcHNlO3doaXRlLXNwYWNlOm5vd3JhcDtmb250LXNpemU6MTJweH10ZCx0aHt0ZXh0LWFsaWduOmxlZnQ7cGFkZGluZzoxMHB4O2JvcmRlci1ib3R0b206MXB4IHNvbGlkICMyNjM3NGR9dGh7Y29sb3I6dmFyKC0tbXV0ZWQpO2JhY2tncm91bmQ6IzExMWMyYztwb3NpdGlvbjpzdGlja3k7dG9wOjB9Lndpbntjb2xvcjp2YXIoLS1ncmVlbil9Lmxvc3N7Y29sb3I6dmFyKC0tcmVkKX0ucGVuZGluZ3tjb2xvcjp2YXIoLS1nb2xkKX0udG9vbGJhcntkaXNwbGF5OmZsZXg7Z2FwOjhweDthbGlnbi1pdGVtczpjZW50ZXI7ZmxleC13cmFwOndyYXB9aW5wdXQsYnV0dG9ue2ZvbnQ6aW5oZXJpdDtjb2xvcjp2YXIoLS10eHQpO2JhY2tncm91bmQ6IzBkMTcyNTtib3JkZXI6MXB4IHNvbGlkIHZhcigtLWxpbmUpO2JvcmRlci1yYWRpdXM6OXB4O3BhZGRpbmc6OXB4IDExcHh9YnV0dG9ue2N1cnNvcjpwb2ludGVyfWJ1dHRvbjpob3Zlcntib3JkZXItY29sb3I6dmFyKC0tYmx1ZSl9LmVtcHR5e3BhZGRpbmc6MjVweDt0ZXh0LWFsaWduOmNlbnRlcjtjb2xvcjp2YXIoLS1tdXRlZCl9Zm9vdGVye3RleHQtYWxpZ246Y2VudGVyO3BhZGRpbmc6MjRweDtjb2xvcjojNmU4MjllO2ZvbnQtc2l6ZToxMXB4fQpAbWVkaWEobWF4LXdpZHRoOjkwMHB4KXsudGFibGUtZ3JpZHtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDMsMWZyKX19QG1lZGlhKG1heC13aWR0aDo2MjBweCl7bWFpbntwYWRkaW5nOjEzcHh9LnRhYmxlLWdyaWR7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgyLG1pbm1heCgwLDFmcikpO2dhcDo5cHh9LnRhYmxlLWNhcmR7cGFkZGluZzoxMXB4fS5zdW1tYXJ5e2dhcDo4cHh9LnN0YXR7cGFkZGluZzoxMHB4fS5zdGF0IHN0cm9uZ3tmb250LXNpemU6MThweH0uaW5mby1ncmlke2dyaWQtdGVtcGxhdGUtY29sdW1uczoxZnIgMWZyfS5pbmZvOmxhc3QtY2hpbGR7Z3JpZC1jb2x1bW46c3BhbiAyfS5yb2Fke2dyaWQtdGVtcGxhdGUtY29sdW1uczpyZXBlYXQoOCwxZnIpO2dhcDo1cHh9Lmhlcm8gaDF7Zm9udC1zaXplOjE5cHh9aGVhZGVye3BhZGRpbmc6MCAxM3B4fX0KPC9zdHlsZT48L2hlYWQ+PGJvZHk+CjxoZWFkZXI+PGRpdiBjbGFzcz0iYnJhbmQiPjxkaXYgY2xhc3M9ImxvZ28iPk48L2Rpdj48ZGl2Pk5PVkEgPHNwYW4gc3R5bGU9ImNvbG9yOiM3MGI3ZmYiPkJDUjwvc3Bhbj48ZGl2IGNsYXNzPSJtdXRlZCIgc3R5bGU9ImZvbnQtc2l6ZTo5cHg7bGV0dGVyLXNwYWNpbmc6MnB4O2ZvbnQtd2VpZ2h0OjUwMCI+QkFDQ0FSQVQgQU5BTFlUSUNTPC9kaXY+PC9kaXY+PC9kaXY+PGRpdiBjbGFzcz0ic3RhdHVzIj7il48gPHNwYW4gaWQ9ImNvbm5lY3Rpb24iPsSQQU5HIEvhur5UIE7hu5BJPC9zcGFuPjwvZGl2PjwvaGVhZGVyPgo8bWFpbj4KPHNlY3Rpb24gaWQ9ImxvYmJ5IiBjbGFzcz0icGFnZSBhY3RpdmUiPgogPGRpdiBjbGFzcz0iaGVybyI+PGRpdj48aDE+U+G6ok5IIELDgE4gQkFDQ0FSQVQ8L2gxPjwvZGl2PjxkaXYgY2xhc3M9InRvb2xiYXIiPjxidXR0b24gaWQ9InJlZnJlc2giPkzDoG0gbeG7m2k8L2J1dHRvbj48L2Rpdj48L2Rpdj4KIDxkaXYgY2xhc3M9InN1bW1hcnkiPjxkaXYgY2xhc3M9InN0YXQiPjxzbWFsbD5U4buUTkcgU+G7kCBCw4BOPC9zbWFsbD48c3Ryb25nIGlkPSJ0b3RhbCI+MjY8L3N0cm9uZz48L2Rpdj48ZGl2IGNsYXNzPSJzdGF0Ij48c21hbGw+xJDDgyDEkMOBTkggR0nDgTwvc21hbGw+PHN0cm9uZyBpZD0iZXZhbHVhdGVkIj4wPC9zdHJvbmc+PC9kaXY+PC9kaXY+CiA8ZGl2IGlkPSJ0YWJsZUdyaWQiIGNsYXNzPSJ0YWJsZS1ncmlkIj48ZGl2IGNsYXNzPSJlbXB0eSI+xJBhbmcgdOG6o2kgZGFuaCBzw6FjaCBiw6BuLi4uPC9kaXY+PC9kaXY+Cjwvc2VjdGlvbj4KPHNlY3Rpb24gaWQ9InRhYmxlUGFnZSIgY2xhc3M9InBhZ2UiPgogPGRpdiBjbGFzcz0iZGV0YWlsLXRvcCI+PGRpdj48YnV0dG9uIGNsYXNzPSJiYWNrIiBpZD0iYmFjayI+4oaQIFF1YXkgbOG6oWkgc+G6o25oPC9idXR0b24+PGgxIGlkPSJ0YWJsZVRpdGxlIiBzdHlsZT0ibWFyZ2luLXRvcDoxMnB4Ij5Cw4BOIEJBTjAxPC9oMT48ZGl2IGNsYXNzPSJtdXRlZCIgc3R5bGU9ImZvbnQtc2l6ZToxMnB4Ij5Nw6BuIGjDrG5oIHBow6JuIHTDrWNoIHbDoCBk4buxIMSRb8OhbiByacOqbmcgY+G7p2EgYsOgbjwvZGl2PjwvZGl2PjxidXR0b24gaWQ9InJlZnJlc2hEZXRhaWwiPuKGuyBD4bqtcCBuaOG6rXQ8L2J1dHRvbj48L2Rpdj4KIDxkaXYgaWQ9ImRldGFpbENvbnRlbnQiPjxkaXYgY2xhc3M9ImVtcHR5Ij7EkGFuZyB04bqjaSBk4buvIGxp4buHdS4uLjwvZGl2PjwvZGl2PgogPGRpdiBjbGFzcz0ic2VjdGlvbi10aXRsZSI+QuG6ok5HIEPhuqZVIC8gTOG7ikNIIFPhu6wgS+G6vlQgUVXhuqI8L2Rpdj48ZGl2IGlkPSJyb2FkIiBjbGFzcz0icm9hZCI+PC9kaXY+CiA8ZGl2IGNsYXNzPSJzZWN0aW9uLXRpdGxlIj5M4buKQ0ggU+G7rCBE4buwIMSQT8OBTiBD4bumQSBCw4BOPC9kaXY+PGRpdiBjbGFzcz0iaGlzdG9yeS13cmFwIj48dGFibGU+PHRoZWFkPjx0cj48dGg+ROG7sCDEkE/DgU48L3RoPjx0aD7EkEnhu4JNIFTDjU4gSEnhu4ZVPC90aD48dGg+S+G6vlQgUVXhuqIgVEjhu7BDPC90aD48dGg+VFLhuqBORyBUSMOBSTwvdGg+PC90cj48L3RoZWFkPjx0Ym9keSBpZD0idGFibGVIaXN0b3J5Ij48dHI+PHRkIGNvbHNwYW49IjQiIGNsYXNzPSJlbXB0eSI+xJBhbmcgdOG6o2kuLi48L3RkPjwvdHI+PC90Ym9keT48L3RhYmxlPjwvZGl2PgogPGRpdiBjbGFzcz0ic2VjdGlvbi10aXRsZSI+QuG6ok5HIFTDjU5IIFRI4bquTkcgLyBUSFVBPC9kaXY+PGRpdiBjbGFzcz0iaW5mby1ncmlkIj48ZGl2IGNsYXNzPSJpbmZvIj48c21hbGw+VEjhuq5ORzwvc21hbGw+PHN0cm9uZyBjbGFzcz0id2luIiBpZD0id2lucyI+MDwvc3Ryb25nPjwvZGl2PjxkaXYgY2xhc3M9ImluZm8iPjxzbWFsbD5USFVBPC9zbWFsbD48c3Ryb25nIGNsYXNzPSJsb3NzIiBpZD0ibG9zc2VzIj4wPC9zdHJvbmc+PC9kaXY+PGRpdiBjbGFzcz0iaW5mbyI+PHNtYWxsPlThu7YgTOG7hiBUSOG6rk5HPC9zbWFsbD48c3Ryb25nIGlkPSJyYXRlIj4wLjAwJTwvc3Ryb25nPjwvZGl2PjwvZGl2PgogPC9zZWN0aW9uPgo8L21haW4+CjxzY3JpcHQ+CmNvbnN0ICQ9aWQ9PmRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGlkKTtsZXQgdGFibGVzPXt9LGN1cnJlbnQ9IkJBTjAxIixyZWZyZXNoTG9vcDsKY29uc3QgZXNjPXM9PlN0cmluZyhzPz8iIikucmVwbGFjZSgvWyY8PiInXS9nLGM9Pih7IiYiOiImYW1wOyIsIjwiOiImbHQ7IiwiPiI6IiZndDsiLCciJzoiJnF1b3Q7IiwiJyI6IiYjMzk7In1bY10pKTsKY29uc3Qgc2lkZT1zPT5zPT09IlAiPyJOSMOAIENPTiI6cz09PSJCIj8iTkjDgCBDw4FJIjoi4oCUIjsKYXN5bmMgZnVuY3Rpb24gYXBpKHVybCxvcHQ9e30pe2NvbnN0IGNvbnRyb2xsZXI9bmV3IEFib3J0Q29udHJvbGxlcigpO2NvbnN0IHRpbWVyPXNldFRpbWVvdXQoKCk9PmNvbnRyb2xsZXIuYWJvcnQoKSwxNTAwMCk7dHJ5e2xldCByPWF3YWl0IGZldGNoKHVybCx7Li4ub3B0LHNpZ25hbDpjb250cm9sbGVyLnNpZ25hbH0pO2xldCBkPWF3YWl0IHIuanNvbigpLmNhdGNoKCgpPT4oe2Vycm9yOiJNw6F5IGNo4bunIHRy4bqjIGThu68gbGnhu4d1IGtow7RuZyBo4bujcCBs4buHIn0pKTtpZighci5vayl0aHJvdyBFcnJvcihkLmVycm9yfHxkLmRldGFpbHx8KCJM4buXaSBIVFRQICIrci5zdGF0dXMpKTtyZXR1cm4gZH1jYXRjaChlKXtpZihlLm5hbWU9PT0iQWJvcnRFcnJvciIpdGhyb3cgRXJyb3IoIlF1w6EgdGjhu51pIGdpYW4gY2jhu50gbcOheSBjaOG7pyAoMTUgZ2nDonkpIik7dGhyb3cgZX1maW5hbGx5e2NsZWFyVGltZW91dCh0aW1lcil9fQpmdW5jdGlvbiBzaG93UGFnZShuYW1lKXskKCJsb2JieSIpLmNsYXNzTGlzdC50b2dnbGUoImFjdGl2ZSIsbmFtZT09PSJsb2JieSIpOyQoInRhYmxlUGFnZSIpLmNsYXNzTGlzdC50b2dnbGUoImFjdGl2ZSIsbmFtZT09PSJ0YWJsZSIpO3dpbmRvdy5zY3JvbGxUbygwLDApfQpmdW5jdGlvbiBvcGVuVGFibGUoaWQpe2N1cnJlbnQ9aWQ7JCgidGFibGVUaXRsZSIpLnRleHRDb250ZW50PSJCw4BOICIraWQ7c2hvd1BhZ2UoInRhYmxlIik7cmVuZGVyRGV0YWlsKCk7bG9hZFRhYmxlSGlzdG9yeSgpO3JlZnJlc2goKX0KZnVuY3Rpb24gcmVuZGVyTG9iYnkoKXtsZXQgbGlzdD1PYmplY3QuZW50cmllcyh0YWJsZXMpOyQoInRhYmxlR3JpZCIpLmlubmVySFRNTD1saXN0Lm1hcCgoW2lkLGRdKT0+YDxhcnRpY2xlIGNsYXNzPSJ0YWJsZS1jYXJkIiBkYXRhLWlkPSIke2lkfSI+PGRpdiBjbGFzcz0idGFibGUtaGVhZCI+PHNwYW4gY2xhc3M9InRhYmxlLW5hbWUiPiR7aWR9PC9zcGFuPjxzcGFuIGNsYXNzPSJ0YWciPiR7ZC5hdmFpbGFibGU/IkPDkyBE4buuIExJ4buGVSI6IkNIxq9BIEPDkyBEQVRBIn08L3NwYW4+PC9kaXY+PGRpdiBjbGFzcz0idGFibGUtcGljayAke2QuZHVfZG9hbl9jb2RlPT09IlAiPyJjb24iOiJjYWkifSI+JHtlc2MoZC5kdV9kb2FufHwiQ0jhu5wgROG7riBMSeG7hlUiKX08L2Rpdj48ZGl2IGNsYXNzPSJjb25maWRlbmNlIj5U4buJIGzhu4c6ICR7ZXNjKGQuZG9fdGluX2NheXx8IuKAlCIpfTwvZGl2PjxkaXYgY2xhc3M9ImJlYWRzIj4ke1suLi4oZC5rZXRfcXVhfHwiIikuc2xpY2UoLTgpXS5tYXAoeD0+YDxzcGFuIGNsYXNzPSJiZWFkICR7eH0iPiR7eH08L3NwYW4+YCkuam9pbigiIil9PC9kaXY+PC9hcnRpY2xlPmApLmpvaW4oIiIpfHwnPGRpdiBjbGFzcz0iZW1wdHkiPktow7RuZyB0w6xtIHRo4bqleSBiw6BuLjwvZGl2Pic7ZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbCgiLnRhYmxlLWNhcmQiKS5mb3JFYWNoKGM9PmMub25jbGljaz0oKT0+b3BlblRhYmxlKGMuZGF0YXNldC5pZCkpfQpmdW5jdGlvbiByZW5kZXJEZXRhaWwoKXtsZXQgZD10YWJsZXNbY3VycmVudF07aWYoIWQpeyQoImRldGFpbENvbnRlbnQiKS5pbm5lckhUTUw9JzxkaXYgY2xhc3M9ImVtcHR5Ij5DaMawYSBjw7MgZOG7ryBsaeG7h3UgYsOgbi48L2Rpdj4nO3JldHVybn1sZXQgbj1kLmRpZW1fdGluX2hpZXV8fDUwOyQoImRldGFpbENvbnRlbnQiKS5pbm5lckhUTUw9YDxkaXYgY2xhc3M9InBpY2stY2FyZCI+PGRpdiBjbGFzcz0icGljay1sYWJlbCI+ROG7sCDEkE/DgU4gSEnhu4ZOIFThuqBJPC9kaXY+PGRpdiBjbGFzcz0icGljay12YWx1ZSAke2QuZHVfZG9hbl9jb2RlPT09IlAiPyJjb24iOiJjYWkifSI+JHtlc2MoZC5kdV9kb2FufHwiQ0jhu5wgROG7riBMSeG7hlUiKX08L2Rpdj48ZGl2PlThu4kgbOG7hzogPGI+JHtuLnRvRml4ZWQoMil9JTwvYj48L2Rpdj48ZGl2IGNsYXNzPSJtZXRlciI+PHNwYW4gc3R5bGU9IndpZHRoOiR7bn0lIj48L3NwYW4+PC9kaXY+PC9kaXY+PGRpdiBjbGFzcz0iaW5mby1ncmlkIj48ZGl2IGNsYXNzPSJpbmZvIj48c21hbGw+TE/huqBJIEPhuqZVPC9zbWFsbD48c3Ryb25nPiR7ZXNjKGQubG9haV9jYXV8fCJDaMawYSByw7UiKX08L3N0cm9uZz48L2Rpdj48ZGl2IGNsYXNzPSJpbmZvIj48c21hbGw+VFLhuqBORyBUSMOBSTwvc21hbGw+PHN0cm9uZz4ke2QucHJlZGljdGlvbl9zdGF0dXM9PT0icGVuZGluZyI/IsSQQU5HIENI4bucIEvhur5UIFFV4bqiIjoixJDDgyBD4bqsUCBOSOG6rFQifTwvc3Ryb25nPjwvZGl2PjxkaXYgY2xhc3M9ImluZm8iPjxzbWFsbD5T4buQIEvhur5UIFFV4bqiIMSQw4MgR0hJIE5I4bqsTjwvc21hbGw+PHN0cm9uZz4keyhkLmtldF9xdWF8fCIiKS5sZW5ndGh9PC9zdHJvbmc+PC9kaXY+PC9kaXY+PHAgY2xhc3M9Im11dGVkIiBzdHlsZT0iZm9udC1zaXplOjEycHgiPiR7ZXNjKGQuY2hpX3RpZXRfY2F1fHwiIil9PC9wPmA7JCgicm9hZCIpLmlubmVySFRNTD1bLi4uKGQua2V0X3F1YXx8IiIpXS5zbGljZSgtNjApLm1hcCh4PT5gPHNwYW4gY2xhc3M9ImJlYWQgJHt4fSI+JHt4fTwvc3Bhbj5gKS5qb2luKCIiKX0KYXN5bmMgZnVuY3Rpb24gbG9hZFRhYmxlSGlzdG9yeSgpe3RyeXtsZXQgZD1hd2FpdCBhcGkoIi9hcGkvaGlzdG9yeT9saW1pdD0yNTAmYmFuPSIrZW5jb2RlVVJJQ29tcG9uZW50KGN1cnJlbnQpKTtsZXQgc2V0dGxlZD1kLml0ZW1zLmZpbHRlcih4PT54LnN0YXR1cyE9PSJwZW5kaW5nIiksd2lucz1zZXR0bGVkLmZpbHRlcih4PT54LnN0YXR1cz09PSJ3aW4iKS5sZW5ndGgsbG9zcz1zZXR0bGVkLmxlbmd0aC13aW5zOyQoIndpbnMiKS50ZXh0Q29udGVudD13aW5zOyQoImxvc3NlcyIpLnRleHRDb250ZW50PWxvc3M7JCgicmF0ZSIpLnRleHRDb250ZW50PShzZXR0bGVkLmxlbmd0aD8od2lucy9zZXR0bGVkLmxlbmd0aCoxMDApOjApLnRvRml4ZWQoMikrIiUiOyQoInRhYmxlSGlzdG9yeSIpLmlubmVySFRNTD1kLml0ZW1zLm1hcCh4PT5gPHRyPjx0ZCBjbGFzcz0iJHt4LnByZWRpY3RlZD09PSJQIj8iY29uIjoiY2FpIn0iPiR7c2lkZSh4LnByZWRpY3RlZCl9PC90ZD48dGQ+JHtOdW1iZXIoeC5jb25maWRlbmNlKS50b0ZpeGVkKDIpfSU8L3RkPjx0ZD4ke3guYWN0dWFsP3NpZGUoeC5hY3R1YWwpOiLigJQifTwvdGQ+PHRkIGNsYXNzPSIke3guc3RhdHVzfSI+JHt4LnN0YXR1cz09PSJ3aW4iPyJUSOG6rk5HIjp4LnN0YXR1cz09PSJsb3NzIj8iVEhVQSI6IsSQQU5HIENI4bucIn08L3RkPjwvdHI+YCkuam9pbigiIil8fCc8dHI+PHRkIGNvbHNwYW49IjQiIGNsYXNzPSJlbXB0eSI+Q2jGsGEgY8OzIGzhu4tjaCBz4butIGThu7EgxJFvw6FuLjwvdGQ+PC90cj4nfWNhdGNoKGUpe2NvbnNvbGUuZXJyb3IoIlThuqNpIGzhu4tjaCBz4butOiIsZSk7JCgidGFibGVIaXN0b3J5IikuaW5uZXJIVE1MPWA8dHI+PHRkIGNvbHNwYW49IjQiIGNsYXNzPSJlbXB0eSI+S2jDtG5nIHThuqNpIMSRxrDhu6NjIGzhu4tjaCBz4butOiAke2VzYyhlLm1lc3NhZ2UpfS4gSOG7hyB0aOG7kW5nIHPhur0gdOG7sSB0aOG7rSBs4bqhaS48L3RkPjwvdHI+YH19CmFzeW5jIGZ1bmN0aW9uIHJlZnJlc2goKXtsZXQgc291cmNlT2s9ZmFsc2U7JCgiY29ubmVjdGlvbiIpLnRleHRDb250ZW50PSLEkEFORyBL4bq+VCBO4buQSSI7dHJ5e3RhYmxlcz1hd2FpdCBhcGkoIi9hcGkvYmFuIik7JCgidG90YWwiKS50ZXh0Q29udGVudD1PYmplY3Qua2V5cyh0YWJsZXMpLmxlbmd0aDtyZW5kZXJMb2JieSgpO3NvdXJjZU9rPXRydWU7aWYoJCgidGFibGVQYWdlIikuY2xhc3NMaXN0LmNvbnRhaW5zKCJhY3RpdmUiKSlyZW5kZXJEZXRhaWwoKX1jYXRjaChlKXskKCJjb25uZWN0aW9uIikudGV4dENvbnRlbnQ9Ik3huqRUIEvhur5UIE7hu5BJIjtjb25zb2xlLmVycm9yKCJOZ3Xhu5NuIGThu68gbGnhu4d1OiIsZSl9aWYoJCgidGFibGVQYWdlIikuY2xhc3NMaXN0LmNvbnRhaW5zKCJhY3RpdmUiKSlhd2FpdCBsb2FkVGFibGVIaXN0b3J5KCk7dHJ5e2xldCBoPWF3YWl0IGFwaSgiL2FwaS9oaXN0b3J5P2xpbWl0PTUwMCIpOyQoImV2YWx1YXRlZCIpLnRleHRDb250ZW50PWguc3RhdHMudG90YWx9Y2F0Y2goZSl7Y29uc29sZS5lcnJvcigiVOG6o2kgdGjhu5FuZyBrw6ogbOG7i2NoIHPhu606IixlKX1pZihzb3VyY2VPaykkKCJjb25uZWN0aW9uIikudGV4dENvbnRlbnQ9IlRS4buwQyBUVVnhur5OIn0KJCgiYmFjayIpLm9uY2xpY2s9KCk9PnNob3dQYWdlKCJsb2JieSIpOyQoInJlZnJlc2giKS5vbmNsaWNrPXJlZnJlc2g7JCgicmVmcmVzaERldGFpbCIpLm9uY2xpY2s9cmVmcmVzaDsKCnJlZnJlc2goKTtyZWZyZXNoTG9vcD1zZXRJbnRlcnZhbChyZWZyZXNoLDEwMDAwKTsKPC9zY3JpcHQ+PC9ib2R5PjwvaHRtbD4=", "base64").toString("utf8");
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
  res.json({ items, stats: { total: settled.length, wins, losses, pending: items.length - settled.length, winRate: settled.length ? Number((wins / settled.length * 100).toFixed(2)) : 0 } });
});
app.post("/api/history/reset", (req, res) => {
  historyStore.predictions = [];
  saveStore();
  res.json({ ok: true });
});

async function keepAlivePing() {
  if (!KEEP_ALIVE_URL) return;
  try {
    const url = `${KEEP_ALIVE_URL.replace(/\/$/, "")}/ping`;
    const response = await axios.get(url, { timeout: 10000 });
    lastKeepAlive = new Date().toISOString();
    keepAliveError = null;
    console.log(`[KEEP-ALIVE] ${response.status} ${url}`);
  } catch (error) {
    keepAliveError = error.message;
    console.error(`[KEEP-ALIVE] ${error.message}`);
  }
}
app.get("/ping", (_req, res) => res.json({ ok: true, status: "alive", uptime_seconds: Math.floor(process.uptime()), last_keep_alive: lastKeepAlive, keep_alive_error: keepAliveError, last_fetch: lastFetch, source_error: sourceError }));

app.listen(PORT, () => {
  console.log(`NOVA BCR chạy tại http://localhost:${PORT}`);
  console.log(`Tự kiểm tra API mỗi ${POLL_INTERVAL_MS / 1000}s; ẩn bàn đứng yên quá ${STALE_MINUTES} phút.`);
  pollSource();
  setInterval(pollSource, POLL_INTERVAL_MS);
  keepAlivePing();
  setInterval(keepAlivePing, KEEP_ALIVE_MS);
});
