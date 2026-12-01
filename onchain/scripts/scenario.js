/**
 * scenario.js - Chạy kịch bản "sốc WETH" (Tab 1) trên chuỗi, so sánh kênh oracle BẬT (AMM) và TẮT (EXTERNAL).
 * Thứ tự mỗi tick đúng model.step(): sốc (tick 1) -> người vay -> thanh lý viên -> arbitrageur -> thu thập.
 *
 * Chạy cục bộ : npx hardhat run scripts/scenario.js
 * Tham số     : biến môi trường N, SEED, KAPPA, S, TICKS, SHOCK_PCT, GAS_USD, MODES (vd MODES=amm)
 * Testnet     : npx hardhat run scripts/scenario.js --network sepolia   (cần PRIVATE_KEY trong .env, ví testnet riêng)
 *
 * Đây là minh họa cơ chế với vài vị thế. KHÔNG tái lập số liệu 60 người vay / 30 seed của mô phỏng Python.
 */
const fs = require("fs");
const { ethers, network } = require("hardhat");
const { E, MARKET, deployStack } = require("../lib/stack");

const env = (k, d) => (process.env[k] !== undefined ? Number(process.env[k]) : d);
const CFG = {
  N: env("N", 60), DEPTH: env("DEPTH", 1), SEED: env("SEED", 42), TICKS: env("TICKS", 15),
  SHOCK_PCT: env("SHOCK_PCT", 0.35), GAS_USD: env("GAS_USD", 20),
  KAPPA: env("KAPPA", 0.5), S: env("S", 1.0), RECOVERY: 0.08, ACTIVE_RATIO: 0.3,
  MODES: (process.env.MODES || "amm,external").split(","),
};
const GROUP_ASSETS = { 0: ["WETH", "WBTC"], 1: ["WBTC", "LINK"], 2: ["LINK"] };
const SHOCK_ASSET = "WETH";
const num = (x) => Number(ethers.formatUnits(x, 18));
const bn = (x) => E(x.toFixed(9));

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function fundEth(owner, wallet) {
  if (network.name === "hardhat" || network.name === "localhost") {
    await network.provider.send("hardhat_setBalance", [wallet.address, "0x56BC75E2D63100000"]);
  } else {
    await (await owner.sendTransaction({ to: wallet.address, value: ethers.parseEther("0.01") })).wait();
  }
}

async function runMode(modeName) {
  const rand = rng(CFG.SEED);
  const mode = modeName === "amm" ? 0 : 1;
  const ctx = await deployStack({ depthScale: CFG.DEPTH, mode }); // DEPTH=1: độ sâu bể như mô hình (500 WETH / 1,5 triệu USDC ...)
  const { owner, usdc, tokens, oracle, pools, lending } = ctx;
  const addr = {}; for (const s of Object.keys(MARKET)) addr[s] = await tokens[s].getAddress();
  const lendingAddr = await lending.getAddress();
  let gasUsed = 0n, txCount = 0;
  const track = async (tx) => { const r = await (await tx).wait(); gasUsed += r.gasUsed; txCount++; return r; };
  // Leader đặt (κ, s) trước khi thị trường chạy
  await track(lending.setParams(Math.round(CFG.KAPPA * 1e4), Math.round(CFG.S * 1e4)));

  // --- dựng quần thể người vay (nhóm 40/40/20, HF ban đầu 1,18-1,35, 30% active)
  const n0 = Math.round(0.4 * CFG.N), n2 = Math.round(0.2 * CFG.N), n1 = Math.max(0, CFG.N - n0 - n2);
  const borrowers = [];
  for (const [g, count] of [[0, n0], [1, n1], [2, n2]]) {
    for (let i = 0; i < count; i++) {
      const w = ethers.Wallet.createRandom().connect(ethers.provider);
      await fundEth(owner, w);
      const assets = GROUP_ASSETS[g];
      const total = 25_000 + rand() * 50_000;
      const wgt = assets.length === 1 ? [1] : (() => { const x = 0.35 + rand() * 0.3; return [x, 1 - x]; })();
      let weighted = 0; const coll = {};
      assets.forEach((a, j) => { coll[a] = (total * wgt[j]) / MARKET[a].price; weighted += total * wgt[j] * MARKET[a].lt / 1e4; });
      const hf0 = 1.18 + rand() * (1.35 - 1.18);
      const debt = weighted / hf0;
      const active = rand() < CFG.ACTIVE_RATIO;
      for (const a of assets) {
        await track(tokens[a].mint(w.address, bn(coll[a])));
        await track(tokens[a].connect(w).approve(lendingAddr, bn(coll[a])));
        await track(lending.connect(w).deposit(addr[a], bn(coll[a])));
      }
      await track(lending.connect(w).borrow(bn(debt)));
      const cash = debt * 0.3;
      await track(usdc.mint(w.address, bn(cash)));
      await track(usdc.connect(w).approve(lendingAddr, ethers.MaxUint256));
      borrowers.push({ w, g, active, cash, hfStart: num(await lending.healthFactor(w.address)) });
    }
  }
  // --- thanh lý viên và arbitrageur (vốn lớn, như mô hình không giới hạn vốn)
  const liq = ethers.Wallet.createRandom().connect(ethers.provider);
  const arb = ethers.Wallet.createRandom().connect(ethers.provider);
  for (const x of [liq, arb]) {
    await fundEth(owner, x);
    await track(usdc.mint(x.address, E(1_000_000_000)));
    await track(usdc.connect(x).approve(lendingAddr, ethers.MaxUint256));
    for (const s of Object.keys(MARKET)) {
      await track(tokens[s].mint(x.address, E(1_000_000)));
      await track(tokens[s].connect(x).approve(await pools[s].getAddress(), ethers.MaxUint256));
    }
    for (const s of Object.keys(MARKET)) await track(usdc.connect(x).approve(await pools[s].getAddress(), ethers.MaxUint256));
  }

  const events = []; const rows = []; let stalled = 0;

  // kéo giá bể về `target` một tỷ lệ `rate` (giữ k): dùng chung cho cú sốc (rate=1) và arbitrageur (rate=0,08)
  async function pullPool(actor, s, target, rate) {
    const pool = pools[s].connect(actor);
    const x = num(await pools[s].reserveAsset()), y = num(await pools[s].reserveUsdc());
    const price = y / x, newp = price + rate * (target - price), k = x * y;
    const xt = Math.sqrt(k / newp);
    if (Math.abs(xt - x) < 1e-9) return;
    if (xt > x) await track(pool.swap(true, bn(xt - x), 0));                     // bán asset -> giá giảm
    else { const out = bn(x - xt); await track(pool.swap(false, await pools[s].getAmountIn(out, true), 0)); } // mua asset -> giá tăng
  }

  for (let tick = 1; tick <= CFG.TICKS; tick++) {
    if (tick === 1) { // cú sốc: giá ngoại sinh và bể của tài sản bị sốc về giá mới
      const np = MARKET[SHOCK_ASSET].price * (1 - CFG.SHOCK_PCT);
      await track(oracle.setExternalPrice(addr[SHOCK_ASSET], bn(np)));
      await pullPool(arb, SHOCK_ASSET, np, 1.0);
    }
    // người vay active tự trả nợ khi 1 < HF < 1,15
    for (const b of borrowers) {
      const hf = num(await lending.healthFactor(b.w.address));
      if (b.active && hf > 1 && hf < 1.15 && b.cash > 0) {
        const d = num(await lending.debt(b.w.address));
        const rep = Math.min(0.2 * d, b.cash);
        await track(lending.connect(b.w).repay(bn(rep)));
        b.cash -= rep;
      }
    }
    // thanh lý viên: quy tắc tham lam, nợ lớn trước, mỗi người tối đa một lần/tick
    const info = [];
    for (const b of borrowers) info.push({ b, d: await lending.debt(b.w.address), hf: await lending.healthFactor(b.w.address) });
    const targets = info.filter((t) => t.d > 0n && t.hf < E(1)).sort((p, q) => (q.d > p.d ? 1 : q.d < p.d ? -1 : 0));
    const kappaBps = Number(await lending.closeFactorBps());
    for (const t of targets) {
      const b = t.b;
      if ((await lending.healthFactor(b.w.address)) >= E(1)) continue;
      const d = await lending.debt(b.w.address);
      if (d === 0n) continue;
      const desired = (d * BigInt(kappaBps)) / 10000n;
      let best = null;
      for (const s of Object.keys(MARKET)) {
        if ((await lending.collateral(b.w.address, addr[s])) === 0n) continue;
        const [seize, cov] = await lending.previewLiquidation(b.w.address, addr[s], desired);
        if (seize === 0n) continue;
        const out = await pools[s].getAmountOut(seize, true);
        const pi = num(out) - num(cov) - CFG.GAS_USD; // Π = USDC nhận - nợ trả hộ - gas (gas cố định như mô hình)
        if (best === null || pi > best.pi) best = { s, seize, cov, pi };
      }
      if (best && best.pi > 0) {
        const px = num(await oracle.price(addr[best.s]));
        await track(lending.connect(liq).liquidate(b.w.address, addr[best.s], desired));
        await track(pools[best.s].connect(liq).swap(true, best.seize, 0));
        // thưởng đã trả = giá trị thế chấp tịch thu (theo giá oracle) - nợ được trả hộ
        events.push({ tick, group: b.g, asset: best.s, debtCovered: num(best.cov), bonus: num(best.seize) * px - num(best.cov), profit: best.pi });
      } else {
        stalled++;
        await track(lending.connect(liq).recordBadDebt(b.w.address));
      }
    }
    // arbitrageur kéo giá bể về giá ngoại sinh
    for (const s of Object.keys(MARKET)) await pullPool(arb, s, num(await oracle.externalPrice(addr[s])), CFG.RECOVERY);

    let below = 0; for (const b of borrowers) if ((await lending.healthFactor(b.w.address)) < E(1)) below++;
    rows.push({
      tick, WETH: num(await pools.WETH.spotPrice()), WBTC: num(await pools.WBTC.spotPrice()), LINK: num(await pools.LINK.spotPrice()),
      hfBelow1: below, liqCum: events.length, badDebt: num(await lending.totalBadDebt()),
    });
  }

  const direct = new Set(Object.entries(GROUP_ASSETS).filter(([, a]) => a.includes(SHOCK_ASSET)).map(([g]) => Number(g)));
  const totalCov = events.reduce((a, e) => a + e.debtCovered, 0);
  const indirect = events.filter((e) => !direct.has(e.group)).reduce((a, e) => a + e.debtCovered, 0);
  const liqBorrowers = new Set(events.map((e) => e.group + ":" + e.tick)).size; // chỉ dùng để tham khảo, không in
  const summary = {
    mode: modeName, network: network.name, params: CFG,
    nBorrowers: borrowers.length, liquidationEvents: events.length, stalled,
    debtLiquidated: totalCov, indirectShare: totalCov > 0 ? indirect / totalCov : 0,
    badDebt: rows[rows.length - 1].badDebt,
    bonusPaid: events.reduce((a, e) => a + e.bonus, 0),
    minWBTC: Math.min(...rows.map((r) => r.WBTC)), minLINK: Math.min(...rows.map((r) => r.LINK)),
    totalGasUsed: gasUsed.toString(), txCount,
    contracts: { lending: lendingAddr, oracle: await oracle.getAddress(), usdc: await usdc.getAddress(),
      pools: { WETH: await pools.WETH.getAddress(), WBTC: await pools.WBTC.getAddress(), LINK: await pools.LINK.getAddress() } },
  };
  return { summary, rows, events };
}

async function main() {
  fs.mkdirSync("results", { recursive: true });
  const out = {};
  for (const m of CFG.MODES) {
    console.log(`\n===== Kênh oracle ${m === "amm" ? "BẬT (bám giá AMM)" : "TẮT (giá ngoại sinh)"} · N=${CFG.N} · seed=${CFG.SEED} · sốc ${SHOCK_ASSET} -${CFG.SHOCK_PCT * 100}% · κ=${CFG.KAPPA} s=${CFG.S} =====`);
    const r = await runMode(m);
    out[m] = r;
    console.log("tick   WETH      WBTC       LINK    HF<1  thanhlý  nợxấu(USDC)");
    for (const x of r.rows) console.log(
      `${String(x.tick).padStart(3)} ${x.WETH.toFixed(0).padStart(7)} ${x.WBTC.toFixed(0).padStart(9)} ${x.LINK.toFixed(2).padStart(9)} ${String(x.hfBelow1).padStart(6)} ${String(x.liqCum).padStart(8)} ${x.badDebt.toFixed(0).padStart(12)}`);
    const s = r.summary;
    s.L = s.badDebt + s.bonusPaid; // mục tiêu Leader với w = 1 (chỉ minh họa, chưa có ràng buộc tồn đọng/tham gia)
    console.log(`→ số vụ thanh lý ${s.liquidationEvents}, nợ đã thanh lý ${s.debtLiquidated.toFixed(0)} USDC, tỷ trọng gián tiếp ${(100 * s.indirectShare).toFixed(1)}%, nợ xấu ${s.badDebt.toFixed(0)} USDC, thưởng đã trả ${s.bonusPaid.toFixed(0)}, L=${s.L.toFixed(0)}, WBTC thấp nhất ${s.minWBTC.toFixed(0)}, LINK thấp nhất ${s.minLINK.toFixed(2)}, gas dùng ${s.totalGasUsed}`);
  }
  const outFile = `results/scenario_${network.name}${process.env.TAG ? "_" + process.env.TAG : ""}.json`;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(`\nĐã ghi ${outFile}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
