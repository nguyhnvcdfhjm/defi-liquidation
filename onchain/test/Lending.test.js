const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { E, deployStack, openPosition } = require("../lib/stack");

const WAD = 10n ** 18n;

describe("PriceOracle + SimpleAMM", () => {
  it("chế độ AMM bám giá bể, chế độ EXTERNAL giữ giá ngoại sinh", async () => {
    const ctx = await loadFixture(deployStack);
    const weth = await ctx.tokens.WETH.getAddress();
    expect(await ctx.oracle.price(weth)).to.equal(E(3000));
    // bán 50 WETH vào bể làm giá bể giảm
    await ctx.tokens.WETH.mint(ctx.owner.address, E(50));
    await ctx.tokens.WETH.approve(await ctx.pools.WETH.getAddress(), E(50));
    await ctx.pools.WETH.swap(true, E(50), 0);
    const spot = await ctx.pools.WETH.spotPrice();
    expect(spot).to.be.lt(E(3000));
    expect(await ctx.oracle.price(weth)).to.equal(spot); // AMM
    await ctx.oracle.setMode(1);
    expect(await ctx.oracle.price(weth)).to.equal(E(3000)); // EXTERNAL
    await ctx.oracle.setExternalPrice(weth, E(2000));
    expect(await ctx.oracle.price(weth)).to.equal(E(2000));
  });

  it("công thức đầu ra khớp amm.py: out = Ry*in*γ/(Rx + in*γ)", async () => {
    const ctx = await loadFixture(deployStack);
    const out = await ctx.pools.WETH.getAmountOut(E(10), true);
    const eff = 10 * 0.997;
    const expected = (1_500_000 * eff) / (500 + eff);
    expect(Number(ethers.formatUnits(out, 18))).to.be.closeTo(expected, 1e-9);
  });

  it("chỉ owner nạp thanh khoản, và chỉ một lần", async () => {
    const ctx = await loadFixture(deployStack);
    await expect(ctx.pools.WETH.addInitialLiquidity(1, 1)).to.be.revertedWith("already initialized");
    await expect(ctx.pools.WETH.connect(ctx.rest[0]).addInitialLiquidity(1, 1)).to.be.reverted;
  });
});

describe("LendingPool", () => {
  it("HF = Σ(số lượng × giá × LT) / nợ", async () => {
    const ctx = await loadFixture(deployStack);
    const [a] = ctx.rest;
    await openPosition(ctx, a, { WETH: 10 }, 20_000); // 10×3000×0,82 = 24.600
    expect(await ctx.lending.healthFactor(a.address)).to.equal((E(24_600) * WAD) / E(20_000));
  });

  it("không cho vay vượt hạn mức (HF<1 sau khi vay)", async () => {
    const ctx = await loadFixture(deployStack);
    const [a] = ctx.rest;
    await expect(openPosition(ctx, a, { WETH: 10 }, 25_000)).to.be.revertedWith("HF < 1 after borrow");
  });

  it("thanh lý bị từ chối khi HF >= 1", async () => {
    const ctx = await loadFixture(deployStack);
    const [a, liq] = ctx.rest;
    await openPosition(ctx, a, { WETH: 10 }, 20_000);
    await expect(ctx.lending.connect(liq).liquidate(a.address, await ctx.tokens.WETH.getAddress(), E(1000)))
      .to.be.revertedWith("HF >= 1");
  });

  async function liquidatable(extra = {}) {
    const ctx = await deployStack({ mode: 1, ...extra }); // EXTERNAL để chủ động đặt giá
    const [a, liq] = ctx.rest;
    await openPosition(ctx, a, { WETH: 10 }, 20_000);
    const weth = await ctx.tokens.WETH.getAddress();
    await ctx.oracle.setExternalPrice(weth, E(2400)); // HF = 10×2400×0,82/20000 = 0,984
    await ctx.usdc.mint(liq.address, E(1_000_000));
    await ctx.usdc.connect(liq).approve(await ctx.lending.getAddress(), E(1_000_000));
    return { ctx, a, liq, weth };
  }

  it("thanh lý tôn trọng κ và thưởng cơ sở (s=1): seize = nợ×(1+5%)/giá", async () => {
    const { ctx, a, liq, weth } = await liquidatable();
    // κ=0,5 => tối đa 10.000; yêu cầu 15.000 bị cắt còn 10.000
    await ctx.lending.connect(liq).liquidate(a.address, weth, E(15_000));
    expect(await ctx.lending.debt(a.address)).to.equal(E(10_000));
    const seized = (E(10_000) * 10500n * WAD) / (10000n * E(2400));
    expect(await ctx.tokens.WETH.balanceOf(liq.address)).to.equal(seized);
    expect(await ctx.lending.collateral(a.address, weth)).to.equal(E(10) - seized);
  });

  it("đổi s đổi thưởng thực: s=2 -> thưởng 10% với WETH", async () => {
    const { ctx, a, liq, weth } = await liquidatable();
    await ctx.lending.setParams(5000, 20000);
    expect(await ctx.lending.effectiveBonusBps(weth)).to.equal(1000);
    await ctx.lending.connect(liq).liquidate(a.address, weth, E(10_000));
    const seized = (E(10_000) * 11000n * WAD) / (10000n * E(2400));
    expect(await ctx.tokens.WETH.balanceOf(liq.address)).to.equal(seized);
  });

  it("đổi κ đổi mức nợ trả hộ tối đa", async () => {
    const { ctx, a, liq, weth } = await liquidatable();
    await ctx.lending.setParams(2500, 10000); // κ = 0,25
    await ctx.lending.connect(liq).liquidate(a.address, weth, E(20_000));
    expect(await ctx.lending.debt(a.address)).to.equal(E(15_000));
  });

  it("thiếu thế chấp thì tịch thu hết và chỉ trả phần nợ tương ứng", async () => {
    const ctx = await deployStack({ mode: 1 });
    const [a, liq] = ctx.rest;
    await openPosition(ctx, a, { WETH: 1 }, 2_400); // 1×3000×0,82 = 2460
    const weth = await ctx.tokens.WETH.getAddress();
    await ctx.oracle.setExternalPrice(weth, E(2000)); // HF = 1640/2400 < 1
    await ctx.usdc.mint(liq.address, E(100_000));
    await ctx.usdc.connect(liq).approve(await ctx.lending.getAddress(), E(100_000));
    await ctx.lending.setParams(10000, 10000); // κ = 1
    await ctx.lending.connect(liq).liquidate(a.address, weth, E(2_400));
    expect(await ctx.lending.collateral(a.address, weth)).to.equal(0);
    const covered = (E(1) * E(2000) * 10000n) / (WAD * 10500n);
    expect(await ctx.lending.debt(a.address)).to.equal(E(2_400) - covered);
  });

  it("ghi nợ xấu không đếm trùng", async () => {
    const ctx = await deployStack({ mode: 1 });
    const [a] = ctx.rest;
    await openPosition(ctx, a, { WETH: 1 }, 2_400);
    const weth = await ctx.tokens.WETH.getAddress();
    await ctx.oracle.setExternalPrice(weth, E(2000)); // V_mkt = 2000 < nợ 2400 -> thiếu 400
    await ctx.lending.recordBadDebt(a.address);
    expect(await ctx.lending.totalBadDebt()).to.equal(E(400));
    await ctx.lending.recordBadDebt(a.address); // gọi lại: không tăng
    expect(await ctx.lending.totalBadDebt()).to.equal(E(400));
    await ctx.oracle.setExternalPrice(weth, E(1800)); // thiếu 600: chỉ ghi phần tăng thêm 200
    await ctx.lending.recordBadDebt(a.address);
    expect(await ctx.lending.totalBadDebt()).to.equal(E(600));
  });

  it("chỉ owner đặt tham số, có giới hạn", async () => {
    const ctx = await loadFixture(deployStack);
    await expect(ctx.lending.connect(ctx.rest[0]).setParams(5000, 10000)).to.be.reverted;
    await expect(ctx.lending.setParams(0, 10000)).to.be.revertedWith("bad kappa");
    await expect(ctx.lending.setParams(10001, 10000)).to.be.revertedWith("bad kappa");
    await expect(ctx.lending.setParams(5000, 40001)).to.be.revertedWith("bad s");
  });
});

describe("Lan truyền: kênh AMM-oracle (đối chứng BẬT / TẮT)", () => {
  // A và C chỉ giữ WBTC. Thanh lý A bán WBTC vào bể, làm giá WBTC giảm.
  // Kênh BẬT: giá bể vào HF nên C xuống dưới 1. Kênh TẮT: HF của C không đổi.
  async function run(mode) {
    const ctx = await deployStack({ mode });
    const [a, c, liq, trader] = ctx.rest;
    await openPosition(ctx, a, { WBTC: 1 }, 44_000);
    await openPosition(ctx, c, { WBTC: 1 }, 41_000);
    const wbtc = await ctx.tokens.WBTC.getAddress();
    const pool = await ctx.pools.WBTC.getAddress();
    // cú sốc: một giao dịch bán 0,4 WBTC làm giá bể giảm ~5%; kênh TẮT thì đặt giá ngoại sinh tương ứng
    await ctx.tokens.WBTC.mint(trader.address, E(0.4));
    await ctx.tokens.WBTC.connect(trader).approve(pool, E(0.4));
    await ctx.pools.WBTC.connect(trader).swap(true, E(0.4), 0);
    const shocked = await ctx.pools.WBTC.spotPrice();
    if (mode === 1) await ctx.oracle.setExternalPrice(wbtc, shocked);
    const hfC0 = await ctx.lending.healthFactor(c.address);
    expect(await ctx.lending.healthFactor(a.address)).to.be.lt(WAD);

    await ctx.usdc.mint(liq.address, E(1_000_000));
    await ctx.usdc.connect(liq).approve(await ctx.lending.getAddress(), E(1_000_000));
    await ctx.tokens.WBTC.connect(liq).approve(pool, E(10));
    const [seize] = await ctx.lending.connect(liq).liquidate.staticCall(a.address, wbtc, E(22_000));
    await ctx.lending.connect(liq).liquidate(a.address, wbtc, E(22_000));
    await ctx.pools.WBTC.connect(liq).swap(true, seize, 0); // bán thế chấp thu giữ lên AMM
    return { hfC0, hfC1: await ctx.lending.healthFactor(c.address) };
  }

  it("kênh BẬT: HF của người chỉ liên quan gián tiếp rơi xuống dưới 1", async () => {
    const { hfC0, hfC1 } = await run(0);
    expect(hfC0).to.be.gt(WAD);
    expect(hfC1).to.be.lt(WAD);
  });

  it("kênh TẮT: HF của người đó không đổi", async () => {
    const { hfC0, hfC1 } = await run(1);
    expect(hfC0).to.be.gt(WAD);
    expect(hfC1).to.equal(hfC0);
  });
});
