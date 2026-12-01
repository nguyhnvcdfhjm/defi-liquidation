/**
 * build-demo.js - Tạo frontend/demo.html: một file HTML độc lập, nhúng sẵn mọi kết quả trong results/.
 * Mở bằng cách bấm đúp, không cần server, không cần mạng. Phù hợp để trình chiếu an toàn.
 *   npm run build:demo
 */
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const files = fs.readdirSync(path.join(root, "results")).filter((f) => /^(scenario_hardhat.*|testnet_(?!state).*)\.json$/.test(f)).sort();
const presets = files.map((f) => {
  const data = JSON.parse(fs.readFileSync(path.join(root, "results", f), "utf8"));
  if (!data.amm || !data.external) return null;
  const p = data.amm.summary.params;
  const where = f.startsWith("testnet_") ? `[testnet ${data.amm.summary.network}] ` : "";
  return { id: f, label: `${where}κ = ${p.KAPPA}, s = ${p.S} · ${data.amm.summary.nBorrowers} người vay · seed ${p.SEED}`, data };
}).filter(Boolean);
const html = fs.readFileSync(path.join(root, "frontend", "index.html"), "utf8")
  .replace("<!--PRESETS-->", `<script>window.__PRESETS__=${JSON.stringify(presets).replace(/</g, "\\u003c")};</script>`);
fs.writeFileSync(path.join(root, "frontend", "demo.html"), html);
console.log(`Đã tạo frontend/demo.html với ${presets.length} cấu hình.`);
