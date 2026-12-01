/**
 * server.js - Máy chủ cục bộ cho giao diện trình chiếu.
 *   npm run dashboard        (mặc định cổng 8080, chỉ lắng nghe 127.0.0.1)
 * - GET  /                : giao diện
 * - GET  /api/presets     : danh sách kết quả đã lưu trong results/scenario_hardhat_*.json và results/testnet_<mạng>.json
 * - POST /api/run         : chạy MỚI scripts/scenario.js trên mạng Hardhat cục bộ với (κ, s, N, seed) rồi trả kết quả
 * Chỉ dùng cho trình chiếu cục bộ; không mở ra Internet.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const RES = path.join(ROOT, "results");
let running = false;

function loadPreset(file) {
  const isTest = file.startsWith("testnet_");
  const id = isTest ? file.replace(/\.json$/, "") : file.replace(/^scenario_hardhat_?/, "").replace(/\.json$/, "") || "default";
  const data = JSON.parse(fs.readFileSync(path.join(RES, file), "utf8"));
  const p = data.amm.summary.params;
  const where = isTest ? `[testnet ${data.amm.summary.network}] ` : "";
  return { id, label: `${where}κ = ${p.KAPPA}, s = ${p.S} · ${data.amm.summary.nBorrowers} người vay · seed ${p.SEED}`, data };
}
function listFiles() {
  if (!fs.existsSync(RES)) return [];
  return fs.readdirSync(RES).filter((f) => /^(scenario_hardhat.*|testnet_(?!state).*)\.json$/.test(f)).filter((f) => {
    try { const d = JSON.parse(fs.readFileSync(path.join(RES, f), "utf8")); return d.amm && d.external; } catch { return false; }
  });
}
const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(fs.readFileSync(path.join(ROOT, "frontend", "index.html")));
  }
  if (url.pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, running });
  if (url.pathname === "/api/presets") return send(res, 200, listFiles().map((f) => { const p = loadPreset(f); return { id: p.id, label: p.label }; }));
  if (url.pathname === "/api/result") {
    const id = url.searchParams.get("id") || "";
    const f = listFiles().find((x) => loadPreset(x).id === id);
    return f ? send(res, 200, loadPreset(f)) : send(res, 404, { error: "không có kết quả" });
  }
  if (req.method === "POST" && url.pathname === "/api/run") {
    if (running) return send(res, 409, { error: "đang có một lần chạy khác" });
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => {
      let q; try { q = JSON.parse(body); } catch { return send(res, 400, { error: "JSON không hợp lệ" }); }
      const kappa = Number(q.kappa), s = Number(q.s), n = Math.round(Number(q.n)), seed = Math.round(Number(q.seed));
      if (!(kappa > 0 && kappa <= 1 && s > 0 && s <= 4 && n >= 10 && n <= 60 && seed >= 1 && seed <= 1e6))
        return send(res, 400, { error: "tham số ngoài phạm vi (κ∈(0,1], s∈(0,4], 10≤N≤60, seed≥1)" });
      const tag = `run_k${kappa}_s${s}_n${n}_seed${seed}`.replace(/\./g, "p");
      running = true;
      const env = { ...process.env, KAPPA: String(kappa), S: String(s), N: String(n), SEED: String(seed), TAG: tag };
      const child = spawn("npx", ["hardhat", "run", "scripts/scenario.js"], { cwd: ROOT, env, shell: true });
      let err = ""; child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => {
        running = false;
        const f = `scenario_hardhat_${tag}.json`;
        if (code === 0 && fs.existsSync(path.join(RES, f))) send(res, 200, loadPreset(f));
        else send(res, 500, { error: "chạy thất bại: " + err.slice(-300) });
      });
    });
    return;
  }
  send(res, 404, { error: "not found" });
}).listen(PORT, "127.0.0.1", () => console.log(`Giao diện: http://localhost:${PORT}  (Ctrl+C để dừng)`));
