/** In gas từng loại giao dịch từ results/testnet_<mạng>.json (mặc định sepolia). Dùng để so với bản cục bộ.
 *  node scripts/gas-report.js            hoặc   node scripts/gas-report.js hardhat */
const net = process.argv[2] || "sepolia";
const o = require(`../results/testnet_${net}.json`);
const kind = (l) => l.startsWith("cấp ETH") ? "chuyển ETH" : l.startsWith("mint") ? "mint" : l.startsWith("approve") ? "approve" : l.startsWith("deposit") ? "deposit"
  : l.startsWith("vay") ? "borrow" : l.includes("setParams") ? "setParams" : l.includes("setExternalPrice") ? "setExternalPrice"
  : l.includes("Sốc: bán") ? "swap (sốc)" : l.includes("thanh lý") && !l.includes("viên") ? "liquidate" : l.includes("bán") ? "swap (bán thế chấp)"
  : l.includes("arbitrageur kéo") ? "swap (arbitrageur)" : l.includes("tự trả") ? "repay" : l.includes("nợ xấu") ? "recordBadDebt" : "khác";
for (const m of ["amm", "external"]) {
  const g = {};
  for (const t of o[m].txs.filter((x) => x.hash)) { const k = kind(t.label); (g[k] ||= []).push(Number(t.gas)); }
  console.log(`\n== kênh ${m}: ${Object.values(g).flat().length} giao dịch, ${(Object.values(g).flat().reduce((a, b) => a + b, 0) / 1e6).toFixed(2)} triệu gas`);
  console.log("loại".padEnd(22), "số".padStart(4), "nhỏ nhất".padStart(9), "lớn nhất".padStart(9), "trung bình".padStart(11));
  for (const [k, v] of Object.entries(g).sort()) console.log(k.padEnd(22), String(v.length).padStart(4), String(Math.min(...v)).padStart(9), String(Math.max(...v)).padStart(9), String(Math.round(v.reduce((a, b) => a + b, 0) / v.length)).padStart(11));
}
