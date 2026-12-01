/**
 * testnet-demo.js - Kịch bản "sốc WETH" thu nhỏ để chạy trên testnet (Sepolia), có thể chạy tiếp khi bị ngắt.
 *
 * Khác scenario.js: ít người vay (mặc định N=8, 6 tick), ETH cấp cho mỗi ví tính theo giá gas hiện tại và
 * thu hồi về ví chính khi xong, in liên kết Etherscan cho giao dịch quan trọng, ghi tiến độ vào
 * results/testnet_state_<mạng>.json sau từng giao dịch, ghi kết quả vào results/testnet_<mạng>.json.
 *
 * Chạy thử cục bộ có nút ngắt/tiếp tục:
 *   terminal 1: npx hardhat node
 *   terminal 2: npx hardhat run scripts/testnet-demo.js --network localhost
 * Chạy Sepolia (cần PRIVATE_KEY trong .env, ví testnet riêng có ETH Sepolia):
 *   npx hardhat run scripts/testnet-demo.js --network sepolia
 * Bị ngắt (mất mạng, hết thời gian chờ, Ctrl+C): chạy lại ĐÚNG lệnh cũ để tiếp tục.
 *
 * Biến môi trường: N, TICKS, SEED, KAPPA, S, SHOCK_PCT, DEPTH, GAS_USD, MODES (amm,external),
 *   SETTLE_MS (nghỉ sau mỗi giao dịch, mặc định 1500 trên mạng thật), WAIT_MS (chờ tối đa mỗi giao dịch),
 *   SWEEP=0 (không thu hồi ETH), SWEEP_ONLY=1 (chỉ thu hồi ETH từ trạng thái đang có), RESET=1 (bắt đầu lại,
 *   trạng thái cũ được đổi tên .bak chứ không xóa), FORCE=1 (bỏ qua kiểm tra đủ ETH).
 *
 * Giới hạn đã biết: mạng thật chưa được kiểm thử từ môi trường tạo mã (không có mạng ra ngoài); ít người vay thì
 * chỉ thấy cơ chế, không thấy lan truyền dây chuyền; chưa áp ràng buộc tồn đọng/tham gia của Leader.
 */
const fs = require("fs");
const { ethers, network } = require("hardhat");
const { E, MARKET, deployStack } = require("../lib/stack");

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== "" ? Number(process.env[k]) : d);
const IS_LOCAL = ["hardhat", "localhost"].includes(network.name);
const PERSIST = network.name !== "hardhat"; // mạng hardhat trong tiến trình không giữ chuỗi giữa hai lần chạy
const CFG = {
  N: env("N", 8), TICKS: env("TICKS", 6), SEED: env("SEED", 42), DEPTH: env("DEPTH", 1),
  SHOCK_PCT: env("SHOCK_PCT", 0.35), GAS_USD: env("GAS_USD", 20), KAPPA: env("KAPPA", 0.5), S: env("S", 1.0),
  RECOVERY: 0.08, ACTIVE_RATIO: 0.3, MODES: (process.env.MODES || "amm,external").split(","),
};
const SETTLE = env("SETTLE_MS", IS_LOCAL ? 0 : 1500);
const WAIT_MS = env("WAIT_MS", 240000);
const EXPLORER = { sepolia: "https://sepolia.etherscan.io" }[network.name] || null;
const STATE_FILE = `results/testnet_state_${network.name}.json`;
const OUT_FILE = `results/testnet_${network.name}.json`;
const GROUP_ASSETS = { 0: ["WETH", "WBTC"], 1: ["WBTC", "LINK"], 2: ["LINK"] };
const SHOCK_ASSET = "WETH";
const CRASH_AFTER = env("CRASH_AFTER", 0); // chỉ để kiểm thử chạy-tiếp: ném lỗi sau n bước
let stepCount = 0;
const DEPLOY_GAS = 9_300_000; // đo trên Hardhat cục bộ: 32 giao dịch, 9,21 triệu gas

const provider = ethers.provider;
const num = (x) => Number(ethers.formatUnits(x, 18));
const bn = (x) => E(Number(x).toFixed(9));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
const txUrl = (h) => (EXPLORER && h ? `${EXPLORER}/tx/${h}` : null);
const addrUrl = (a) => (EXPLORER ? `${EXPLORER}/address/${a}` : null);
const fmt = (x, d = 0) => Number(x).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });

function rng(seed) { // mulberry32, giống scenario.js
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- trạng thái
let state = null;
function save() {
  if (!PERSIST) return;
  fs.mkdirSync("results", { recursive: true });
  const data = JSON.stringify(state, null, 2), tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, data);
  // Windows (antivirus, OneDrive, chỉ mục) đôi khi từ chối đổi tên đè file: thử lại, rồi ghi thẳng đè lên
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, STATE_FILE); return; }
    catch (e) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (i + 1));
    }
  }
  fs.writeFileSync(STATE_FILE, data);
  try { fs.unlinkSync(tmp); } catch {}
}
const SAME_KEYS = ["N", "TICKS", "SEED", "DEPTH", "SHOCK_PCT", "GAS_USD", "KAPPA", "S"];
function loadOrCreateState(chainId) {
  if (PERSIST && fs.existsSync(STATE_FILE)) {
    if (process.env.RESET === "1") {
      const bak = STATE_FILE.replace(/\.json$/, `.${Date.now()}.bak.json`);
      fs.renameSync(STATE_FILE, bak);
      console.log(`RESET=1: trạng thái cũ được giữ ở ${bak} (vẫn chứa khóa ví để thu hồi ETH bằng SWEEP_ONLY).`);
    } else {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      const diff = SAME_KEYS.filter((k) => s.cfg[k] !== CFG[k]);
      if (s.chainId !== chainId) throw new Error(`Trạng thái thuộc chuỗi ${s.chainId}, đang kết nối chuỗi ${chainId}.`);
      if (diff.length || s.cfg.MODES.join() !== CFG.MODES.join())
        throw new Error(`Tham số khác với lần chạy dở (${diff.join(", ") || "MODES"}). Chạy lại với tham số cũ để tiếp tục, hoặc RESET=1 để bắt đầu mới.`);
      console.log(`Tiếp tục từ ${STATE_FILE}`);
      return s;
    }
  }
  return { version: 1, network: network.name, chainId, cfg: CFG, plan: null, modes: {}, sweep: {} };
}
function newMode() { return { contracts: null, done: {}, pending: {}, order: [], tickPlan: {}, rows: [], tickDone: 0 }; }

// ---------------------------------------------------------------- gửi giao dịch có thể chạy tiếp
async function waitReceipt(hash) {
  const t0 = Date.now();
  for (;;) {
    const rc = await provider.getTransactionReceipt(hash);
    if (rc) return rc;
    if (Date.now() - t0 > WAIT_MS) throw new Error(`Hết thời gian chờ giao dịch ${hash}. Chạy lại cùng lệnh để tiếp tục.`);
    await sleep(IS_LOCAL ? 30 : 2500);
  }
}
async function broadcast(factory) {
  for (let a = 1; ; a++) {
    try { return await factory(); }
    catch (e) {
      if (IS_LOCAL || a >= 4) throw e;
      console.log(`\n  ! gửi lỗi (${String(e.shortMessage || e.message).slice(0, 90)}), thử lại ${a}/3 sau 10 giây`);
      await sleep(10000);
    }
  }
}
let dots = 0;
/** Chạy một bước đúng một lần. factory() trả TransactionResponse (hoặc null nếu không cần gửi). */
async function step(M, id, label, factory, { key = false, meta = {} } = {}) {
  if (M.done[id]) return M.done[id];
  let hash = M.pending[id];
  if (hash && !(await provider.getTransactionReceipt(hash)) && !(await provider.getTransaction(hash))) { delete M.pending[id]; hash = null; }
  if (!hash) {
    const tx = await broadcast(factory);
    if (tx) { hash = tx.hash; M.pending[id] = hash; save(); }
  }
  let gas = "0";
  if (hash) {
    const rc = await waitReceipt(hash);
    if (rc.status !== 1) throw new Error(`Giao dịch ${id} bị revert: ${hash}`);
    gas = rc.gasUsed.toString();
  }
  delete M.pending[id];
  M.done[id] = { label, hash: hash || null, gas, meta };
  M.order.push(id);
  save();
  if (key) { if (dots) { process.stdout.write("\n"); dots = 0; } console.log(`  ✔ ${label}${hash ? "\n    " + (txUrl(hash) || hash) : ""}`); }
  else { process.stdout.write("."); dots++; }
  if (SETTLE && hash) await sleep(SETTLE);
  if (CRASH_AFTER && ++stepCount === CRASH_AFTER) throw new Error(`CRASH_AFTER=${CRASH_AFTER} (giả lập ngắt để kiểm thử)`);
  return M.done[id];
}
const flush = () => { if (dots) { process.stdout.write("\n"); dots = 0; } };

// ---------------------------------------------------------------- dựng quần thể (một lần, dùng chung hai kênh)
function buildPlan() {
  const rand = rng(CFG.SEED);
  const n0 = Math.round(0.4 * CFG.N), n2 = Math.round(0.2 * CFG.N), n1 = Math.max(0, CFG.N - n0 - n2);
  const borrowers = [];
  for (const [g, count] of [[0, n0], [1, n1], [2, n2]]) {
    for (let i = 0; i < count; i++) {
      const w = ethers.Wallet.createRandom();
      const assets = GROUP_ASSETS[g];
      const total = 25_000 + rand() * 50_000;
      const wgt = assets.length === 1 ? [1] : (() => { const x = 0.35 + rand() * 0.3; return [x, 1 - x]; })();
      let weighted = 0; const coll = {};
      assets.forEach((a, j) => { coll[a] = (total * wgt[j]) / MARKET[a].price; weighted += total * wgt[j] * MARKET[a].lt / 1e4; });
      const hf0 = 1.18 + rand() * (1.35 - 1.18);
      const debt = weighted / hf0;
      const active = rand() < CFG.ACTIVE_RATIO;
      borrowers.push({ pk: w.privateKey, address: w.address, g, assets, coll, debt, active, cash: debt * 0.3 });
    }
  }
  const liq = ethers.Wallet.createRandom(), arb = ethers.Wallet.createRandom();
  return { borrowers, liq: { pk: liq.privateKey, address: liq.address }, arb: { pk: arb.privateKey, address: arb.address } };
}
const walletOf = (x) => new ethers.Wallet(x.pk, provider);

// ---------------------------------------------------------------- chi phí ETH
async function feeInfo() {
  const fd = await provider.getFeeData();
  const maxFee = fd.maxFeePerGas ?? fd.gasPrice;
  // Giá gas Sepolia có thể gần 0 (vài wei) rồi tăng vọt: tính tiền cấp cho ví con theo giá sàn, dư bao nhiêu thì thu hồi về.
  const floor = ethers.parseUnits(String(env("FEE_FLOOR_GWEI", 0.5)), "gwei");
  return { maxFee, budgetFee: maxFee > floor ? maxFee : floor, prio: fd.maxPriorityFeePerGas ?? 0n, legacy: fd.maxFeePerGas == null };
}
function budgets() {
  return {
    borrower: 1_300_000n,
    liq: 700_000n + BigInt(CFG.N) * 350_000n,
    arb: 300_000n + BigInt(CFG.TICKS) * 3n * 170_000n,
  };
}
async function checkFunds(owner, fee) {
  const b = budgets();
  const fundGas = BigInt(CFG.N) * b.borrower + b.liq + b.arb;
  const ownerOps = BigInt(CFG.MODES.length) * (BigInt(DEPLOY_GAS) + BigInt(CFG.N) * 3n * 60_000n + 400_000n) + BigInt(CFG.N + 2) * 21_000n;
  const need = fee.budgetFee * (fundGas + ownerOps);
  const bal = await provider.getBalance(owner.address);
  const txEst = CFG.MODES.length * (32 + CFG.N * 8 + 20 + CFG.TICKS * 14);
  console.log(`Ví chính ${owner.address}: ${ethers.formatEther(bal)} ETH`);
  console.log(`Giá gas hiện tại: ${ethers.formatUnits(fee.maxFee, "gwei")} gwei; tính tiền theo giá sàn ${ethers.formatUnits(fee.budgetFee, "gwei")} gwei. Ước tính cần tối đa khoảng ${ethers.formatEther(need)} ETH (chi phí thật thường thấp hơn nhiều; phần cấp cho ví con được thu hồi về cuối chương trình).`);
  console.log(`Ước tính ~${txEst} giao dịch cho ${CFG.MODES.length} kênh${IS_LOCAL ? "" : `, khoảng ${Math.ceil((txEst * 13) / 60)} phút nếu mỗi giao dịch chờ ~13 giây`}.`);
  if (bal < need && process.env.FORCE !== "1") throw new Error(`Ví chính chưa đủ ETH (thiếu khoảng ${ethers.formatEther(need - bal)}). Lấy thêm từ faucet Sepolia hoặc FORCE=1 để bỏ qua kiểm tra.`);
  return b;
}

// ---------------------------------------------------------------- chạy một kênh oracle
async function attach(addrs) {
  const get = (n, a) => ethers.getContractAt(n, a);
  const ctx = { usdc: await get("MockERC20", addrs.usdc), oracle: await get("PriceOracle", addrs.oracle), lending: await get("LendingPool", addrs.lending), tokens: {}, pools: {} };
  for (const s of Object.keys(MARKET)) { ctx.tokens[s] = await get("MockERC20", addrs.tokens[s]); ctx.pools[s] = await get("SimpleAMM", addrs.pools[s]); }
  return ctx;
}
async function addrsOf(ctx) {
  const out = { usdc: await ctx.usdc.getAddress(), oracle: await ctx.oracle.getAddress(), lending: await ctx.lending.getAddress(), tokens: {}, pools: {} };
  for (const s of Object.keys(MARKET)) { out.tokens[s] = await ctx.tokens[s].getAddress(); out.pools[s] = await ctx.pools[s].getAddress(); }
  return out;
}

async function runMode(modeName, owner, fee, bud) {
  const M = (state.modes[modeName] ||= newMode());
  const mode = modeName === "amm" ? 0 : 1;
  const title = modeName === "amm" ? "BẬT (oracle bám giá AMM)" : "TẮT (oracle giá ngoại sinh)";
  console.log(`\n===== Kênh oracle ${title} · N=${CFG.N} · seed=${CFG.SEED} · sốc ${SHOCK_ASSET} -${CFG.SHOCK_PCT * 100}% · κ=${CFG.KAPPA} s=${CFG.S} · ${network.name} =====`);

  // 1. triển khai (hoặc gắn lại hợp đồng đã triển khai)
  let ctx;
  if (!M.contracts) {
    console.log("Triển khai 3 bể AMM, oracle, giao thức cho vay (32 giao dịch)…");
    const c = await deployStack({ depthScale: CFG.DEPTH, mode });
    M.contracts = await addrsOf(c); save();
    ctx = c;
  } else {
    for (const a of [M.contracts.lending, M.contracts.oracle]) if ((await provider.getCode(a)) === "0x") throw new Error(`Không có mã tại ${a}: chuỗi đã bị đặt lại? Chạy RESET=1.`);
    ctx = await attach(M.contracts);
  }
  const { usdc, tokens, oracle, pools, lending } = ctx;
  console.log(`  giao thức cho vay : ${addrUrl(M.contracts.lending) || M.contracts.lending}`);
  console.log(`  oracle            : ${addrUrl(M.contracts.oracle) || M.contracts.oracle}`);
  for (const s of Object.keys(MARKET)) console.log(`  bể ${s.padEnd(4)}         : ${addrUrl(M.contracts.pools[s]) || M.contracts.pools[s]}`);
  const addr = M.contracts.tokens, lendingAddr = M.contracts.lending;
  const P = state.plan;
  const bw = P.borrowers.map((b) => ({ b, w: walletOf(b) }));
  const liq = walletOf(P.liq), arb = walletOf(P.arb);

  const S = (id, label, f, o) => step(M, id, label, f, o);

  // 2. Leader đặt (κ, s)
  await S("setparams", `Leader đặt κ=${CFG.KAPPA}, s=${CFG.S} (setParams)`, () => lending.setParams(Math.round(CFG.KAPPA * 1e4), Math.round(CFG.S * 1e4)), { key: true });

  // 3. cấp ETH cho ví con (bù phần thiếu, không cấp dư)
  const fundTo = async (x, budget) => {
    const want = fee.budgetFee * budget;
    await S(`fund:${x.address}`, `cấp ETH cho ${short(x.address)}`, async () => {
      const have = await provider.getBalance(x.address);
      return have >= want ? null : owner.sendTransaction({ to: x.address, value: want - have });
    });
  };
  for (const { b } of bw) await fundTo(b, bud.borrower);
  await fundTo(P.liq, bud.liq); await fundTo(P.arb, bud.arb);
  flush();

  // 4. dựng vị thế người vay
  for (const { b, w } of bw) {
    for (const a of b.assets) {
      await S(`mint:${b.address}:${a}`, `mint ${a} cho ${short(b.address)}`, () => tokens[a].mint(b.address, bn(b.coll[a])));
      await S(`appr:${b.address}:${a}`, `approve ${a}`, () => tokens[a].connect(w).approve(lendingAddr, bn(b.coll[a])));
      await S(`dep:${b.address}:${a}`, `deposit ${a}`, () => lending.connect(w).deposit(addr[a], bn(b.coll[a])));
    }
    await S(`borrow:${b.address}`, `vay ${fmt(b.debt)} USDC (${short(b.address)})`, () => lending.connect(w).borrow(bn(b.debt)));
    if (b.active) {
      await S(`umint:${b.address}`, `mint USDC trả nợ cho ${short(b.address)}`, () => usdc.mint(b.address, bn(b.cash)));
      await S(`uappr:${b.address}`, `approve USDC`, () => usdc.connect(w).approve(lendingAddr, ethers.MaxUint256));
    }
  }
  // thanh lý viên: cần USDC trả nợ hộ và quyền bán thế chấp nhận được vào từng bể; arbitrageur cần cả hai loại
  await S("liq:umint", "mint USDC cho thanh lý viên", () => usdc.mint(P.liq.address, E(10_000_000)));
  await S("liq:uappr", "approve USDC (thanh lý viên)", () => usdc.connect(liq).approve(lendingAddr, ethers.MaxUint256));
  await S("arb:umint", "mint USDC cho arbitrageur", () => usdc.mint(P.arb.address, E(50_000_000)));
  for (const s of Object.keys(MARKET)) {
    const pa = M.contracts.pools[s];
    await S(`liq:appr:${s}`, `approve ${s} → bể (thanh lý viên)`, () => tokens[s].connect(liq).approve(pa, ethers.MaxUint256));
    await S(`arb:tmint:${s}`, `mint ${s} cho arbitrageur`, () => tokens[s].mint(P.arb.address, E(s === "WETH" ? 20_000 : s === "WBTC" ? 500 : 2_000_000)));
    await S(`arb:tappr:${s}`, `approve ${s} → bể (arbitrageur)`, () => tokens[s].connect(arb).approve(pa, ethers.MaxUint256));
    await S(`arb:uappr:${s}`, `approve USDC → bể ${s} (arbitrageur)`, () => usdc.connect(arb).approve(pa, ethers.MaxUint256));
  }
  flush();

  // kéo giá bể về `target` một tỷ lệ `rate` (giữ k), như scenario.js
  const pull = (actor, s, target, rate) => async () => {
    const pool = pools[s].connect(actor);
    const x = num(await pools[s].reserveAsset()), y = num(await pools[s].reserveUsdc());
    const price = y / x, newp = price + rate * (target - price), k = x * y, xt = Math.sqrt(k / newp);
    if (Math.abs(xt - x) < 1e-9) return null;
    if (xt > x) return pool.swap(true, bn(xt - x), 0);
    const out = bn(x - xt);
    return pool.swap(false, await pools[s].getAmountIn(out, true), 0);
  };
  const repaidBy = (a) => M.order.filter((i) => M.done[i].meta.kind === "repay" && M.done[i].meta.who === a).reduce((t, i) => t + M.done[i].meta.rep, 0);

  // 5. các tick
  for (let tick = M.tickDone + 1; tick <= CFG.TICKS; tick++) {
    console.log(`-- tick ${tick}/${CFG.TICKS}`);
    if (tick === 1) {
      const np = MARKET[SHOCK_ASSET].price * (1 - CFG.SHOCK_PCT);
      await S("t1:ext", `Sốc: giá ngoại sinh ${SHOCK_ASSET} → ${fmt(np)} USD (setExternalPrice)`, () => oracle.setExternalPrice(addr[SHOCK_ASSET], bn(np)), { key: true });
      await S("t1:pull", `Sốc: bán ${SHOCK_ASSET} vào bể, giá bể → ${fmt(np)} USD`, pull(arb, SHOCK_ASSET, np, 1.0), { key: true });
    }
    // người vay active tự trả nợ khi 1 < HF < 1,15
    for (const { b, w } of bw) {
      if (!b.active) continue;
      const id = `t${tick}:repay:${b.address}`;
      if (M.done[id]) continue;
      const hf = num(await lending.healthFactor(b.address));
      const left = b.cash - repaidBy(b.address);
      if (hf > 1 && hf < 1.15 && left > 0) {
        const rep = Math.min(0.2 * num(await lending.debt(b.address)), left);
        await S(id, `Tick ${tick} · ${short(b.address)} tự trả ${fmt(rep)} USDC`, () => lending.connect(w).repay(bn(rep)), { meta: { kind: "repay", who: b.address, rep } });
      }
    }
    flush();
    // danh sách mục tiêu cố định cho tick (nợ lớn trước) để chạy tiếp được đúng thứ tự
    if (!M.tickPlan[tick]) {
      const info = [];
      for (const { b } of bw) info.push({ a: b.address, d: await lending.debt(b.address), hf: await lending.healthFactor(b.address) });
      M.tickPlan[tick] = info.filter((t) => t.d > 0n && t.hf < E(1)).sort((p, q) => (q.d > p.d ? 1 : q.d < p.d ? -1 : 0)).map((t) => t.a);
      save();
    }
    const kappaBps = Number(await lending.closeFactorBps());
    for (const a of M.tickPlan[tick]) {
      const b = bw.find((x) => x.b.address === a).b;
      const lid = `t${tick}:liq:${a}`, sid = `t${tick}:sell:${a}`, bid = `t${tick}:bad:${a}`;
      if (M.done[bid]) continue;
      if (M.done[lid]) { // đã thanh lý, chỉ còn đảm bảo bước bán thế chấp
        const m = M.done[lid].meta;
        await S(sid, `Tick ${tick} · bán ${m.asset} vào bể`, () => pools[m.asset].connect(liq).swap(true, BigInt(m.seize), 0));
        continue;
      }
      if ((await lending.healthFactor(a)) >= E(1)) continue;
      const d = await lending.debt(a);
      if (d === 0n) continue;
      const desired = (d * BigInt(kappaBps)) / 10000n;
      let best = null;
      for (const s of Object.keys(MARKET)) {
        if ((await lending.collateral(a, addr[s])) === 0n) continue;
        const [seize, cov] = await lending.previewLiquidation(a, addr[s], desired);
        if (seize === 0n) continue;
        const out = await pools[s].getAmountOut(seize, true);
        const pi = num(out) - num(cov) - CFG.GAS_USD; // Π = USDC nhận - nợ trả hộ - gas (hằng số như mô hình)
        if (best === null || pi > best.pi) best = { s, seize, cov, pi };
      }
      if (best && best.pi > 0) {
        const px = num(await oracle.price(addr[best.s]));
        const meta = { kind: "liq", tick, group: b.g, asset: best.s, seize: best.seize.toString(), debtCovered: num(best.cov), bonus: num(best.seize) * px - num(best.cov), profit: best.pi };
        await S(lid, `Tick ${tick} · thanh lý ${short(a)} · thu giữ ${best.s} · trả hộ ${fmt(num(best.cov))} USDC · Π=${fmt(best.pi)}`, () => lending.connect(liq).liquidate(a, addr[best.s], desired), { key: true, meta });
        await S(sid, `Tick ${tick} · bán ${best.s} vào bể`, () => pools[best.s].connect(liq).swap(true, best.seize, 0));
      } else {
        await S(bid, `Tick ${tick} · ghi nợ xấu ${short(a)} (không có kênh thanh lý có lãi)`, () => lending.connect(liq).recordBadDebt(a), { key: true, meta: { kind: "bad", tick } });
      }
    }
    flush();
    // arbitrageur kéo giá bể về giá ngoại sinh
    for (const s of Object.keys(MARKET)) {
      await S(`t${tick}:arb:${s}`, `Tick ${tick} · arbitrageur kéo bể ${s}`, pull(arb, s, num(await oracle.externalPrice(addr[s])), CFG.RECOVERY));
    }
    flush();
    let below = 0; for (const { b } of bw) if ((await lending.healthFactor(b.address)) < E(1)) below++;
    const events = M.order.filter((i) => M.done[i].meta.kind === "liq").map((i) => M.done[i].meta);
    const row = { tick, WETH: num(await pools.WETH.spotPrice()), WBTC: num(await pools.WBTC.spotPrice()), LINK: num(await pools.LINK.spotPrice()),
      hfBelow1: below, liqCum: events.filter((e) => e.tick <= tick).length, badDebt: num(await lending.totalBadDebt()) };
    M.rows.push(row); M.tickDone = tick; save();
    console.log(`   giá bể WETH ${fmt(row.WETH)} · WBTC ${fmt(row.WBTC)} · LINK ${fmt(row.LINK, 2)} · HF<1: ${row.hfBelow1} · thanh lý lũy kế: ${row.liqCum} · nợ xấu: ${fmt(row.badDebt)} USDC`);
  }

  // 6. tổng hợp
  const events = M.order.filter((i) => M.done[i].meta.kind === "liq").map((i) => ({ ...M.done[i].meta, hash: M.done[i].hash, url: txUrl(M.done[i].hash) }))
    .map(({ kind, seize, ...e }) => e);
  const stalled = M.order.filter((i) => M.done[i].meta.kind === "bad").length;
  const direct = new Set(Object.entries(GROUP_ASSETS).filter(([, a]) => a.includes(SHOCK_ASSET)).map(([g]) => Number(g)));
  const totalCov = events.reduce((a, e) => a + e.debtCovered, 0);
  const indirect = events.filter((e) => !direct.has(e.group)).reduce((a, e) => a + e.debtCovered, 0);
  const rows = M.rows;
  const hashes = M.order.filter((i) => M.done[i].hash);
  const summary = {
    mode: modeName, network: network.name, chainId: state.chainId, explorer: EXPLORER, params: CFG,
    nBorrowers: CFG.N, liquidationEvents: events.length, stalled, debtLiquidated: totalCov,
    indirectShare: totalCov > 0 ? indirect / totalCov : 0, badDebt: rows[rows.length - 1].badDebt,
    bonusPaid: events.reduce((a, e) => a + e.bonus, 0),
    minWBTC: Math.min(...rows.map((r) => r.WBTC)), minLINK: Math.min(...rows.map((r) => r.LINK)),
    totalGasUsed: hashes.reduce((a, i) => a + BigInt(M.done[i].gas), 0n).toString(), txCount: hashes.length,
    contracts: { lending: M.contracts.lending, oracle: M.contracts.oracle, usdc: M.contracts.usdc, pools: M.contracts.pools },
  };
  summary.L = summary.badDebt + summary.bonusPaid;
  const txs = M.order.map((i) => ({ id: i, label: M.done[i].label, hash: M.done[i].hash, url: txUrl(M.done[i].hash), gas: M.done[i].gas }));
  console.log(`→ ${summary.liquidationEvents} vụ thanh lý, nợ đã thanh lý ${fmt(summary.debtLiquidated)} USDC, tỷ trọng gián tiếp ${fmt(100 * summary.indirectShare, 1)}%, nợ xấu ${fmt(summary.badDebt)} USDC, thưởng ${fmt(summary.bonusPaid)}, L=${fmt(summary.L)}, ${summary.txCount} giao dịch, ${fmt(Number(summary.totalGasUsed) / 1e6, 2)} triệu gas`);
  return { summary, rows, events, txs };
}

// ---------------------------------------------------------------- thu hồi ETH còn lại
async function sweepAll(owner, fee) {
  const P = state.plan; if (!P) return;
  const all = [...P.borrowers, P.liq, P.arb];
  console.log("\nThu hồi ETH còn lại về ví chính…");
  let total = 0n, n = 0;
  for (const x of all) {
    if (state.sweep[x.address]) continue;
    const w = walletOf(x);
    const bal = await provider.getBalance(x.address);
    const reserve = fee.maxFee * 21_000n * 3n; // dư 3 lần để giá tăng giữa chừng không làm giao dịch thu hồi bị từ chối
    if (bal <= reserve) { state.sweep[x.address] = "skip"; save(); continue; }
    const value = bal - reserve;
    const tx = await broadcast(() => w.sendTransaction(fee.legacy
      ? { to: owner.address, value, gasLimit: 21_000, gasPrice: fee.maxFee }
      : { to: owner.address, value, gasLimit: 21_000, maxFeePerGas: fee.maxFee, maxPriorityFeePerGas: fee.prio < fee.maxFee ? fee.prio : fee.maxFee }));
    await waitReceipt(tx.hash);
    state.sweep[x.address] = tx.hash; save(); total += value; n++; process.stdout.write(".");
    if (SETTLE) await sleep(SETTLE);
  }
  console.log(`\nĐã thu hồi ${ethers.formatEther(total)} ETH từ ${n} ví.`);
}

// ---------------------------------------------------------------- chính
async function main() {
  const [owner] = await ethers.getSigners();
  if (!owner) throw new Error("Chưa có tài khoản: đặt PRIVATE_KEY trong .env khi chạy trên Sepolia.");
  const chainId = Number((await provider.getNetwork()).chainId);
  state = loadOrCreateState(chainId);
  const fee = await feeInfo();
  console.log(`Mạng ${network.name} (chainId ${chainId}) · ví chính ${owner.address}`);

  if (process.env.SWEEP_ONLY === "1") { await sweepAll(owner, fee); return; }
  if (CFG.N < 3 || CFG.N > 40) throw new Error("N phải trong [3, 40] cho testnet (N lớn tốn hàng trăm giao dịch).");
  if (!state.plan) { state.plan = buildPlan(); save(); }
  const bud = await checkFunds(owner, fee);

  const out = {};
  for (const m of CFG.MODES) out[m] = await runMode(m, owner, fee, bud);
  if (out.amm && out.external) {
    fs.mkdirSync("results", { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
    console.log(`\nĐã ghi ${OUT_FILE} (giao diện đọc được: npm run dashboard hoặc npm run build:demo)`);
  } else console.log("\nChỉ chạy một kênh nên không ghi file kết quả cho giao diện (cần cả amm và external).");
  if (process.env.SWEEP !== "0") await sweepAll(owner, fee);
  console.log("Xong.");
}

main().catch((e) => {
  flush();
  console.error("\nDừng giữa chừng:", e.shortMessage || e.message);
  if (PERSIST) console.error(`Tiến độ đã lưu ở ${STATE_FILE}. Chạy lại cùng lệnh để tiếp tục (RESET=1 để bắt đầu lại; SWEEP_ONLY=1 để thu hồi ETH).`);
  process.exit(1);
});
