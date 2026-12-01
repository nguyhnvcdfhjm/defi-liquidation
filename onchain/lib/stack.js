const { ethers, network } = require("hardhat");
const E = (x) => ethers.parseUnits(String(x), 18);

// Trên mạng thật, mỗi giao dịch phải được xác nhận xong mới gửi giao dịch tiếp (tránh trùng nonce, và tài khoản
// smart-account EIP-7702 chỉ cho rất ít giao dịch chờ cùng lúc). Mạng cục bộ tự xác nhận nên gần như không tốn thêm.
const IS_LOCAL = ["hardhat", "localhost"].includes(network.name);
const SETTLE = process.env.SETTLE_MS !== undefined ? Number(process.env.SETTLE_MS) : IS_LOCAL ? 0 : 1500;
async function W(p) {
  const r = await p;
  if (typeof r.waitForDeployment === "function") await r.waitForDeployment();
  else if (typeof r.wait === "function") await r.wait();
  if (SETTLE) await new Promise((res) => setTimeout(res, SETTLE));
  return r;
}

// Tham số thị trường lấy từ config.py của mô hình Python.
const MARKET = {
  WETH: { price: 3000, lt: 8200, bonus: 500, reserves: [500, 1_500_000] },
  WBTC: { price: 60000, lt: 7500, bonus: 800, reserves: [15, 900_000] },
  LINK: { price: 15, lt: 6500, bonus: 1200, reserves: [50_000, 750_000] },
};

/** Triển khai toàn bộ hệ thống; depthScale nhân dự trữ bể (độ sâu thanh khoản). */
async function deployStack({ depthScale = 1, mode = 0 } = {}) {
  const [owner, ...rest] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("MockERC20");
  const usdc = await W(Token.deploy("Mock USDC", "USDC"));
  const tokens = {};
  for (const s of Object.keys(MARKET)) tokens[s] = await W(Token.deploy("Mock " + s, s));

  const Oracle = await ethers.getContractFactory("PriceOracle");
  const oracle = await W(Oracle.deploy());
  const AMM = await ethers.getContractFactory("SimpleAMM");
  const pools = {};
  for (const [s, m] of Object.entries(MARKET)) {
    const amm = await W(AMM.deploy(await tokens[s].getAddress(), await usdc.getAddress()));
    const [rx, ry] = m.reserves;
    await W(tokens[s].mint(owner.address, E(rx * depthScale)));
    await W(usdc.mint(owner.address, E(ry * depthScale)));
    await W(tokens[s].approve(await amm.getAddress(), E(rx * depthScale)));
    await W(usdc.approve(await amm.getAddress(), E(ry * depthScale)));
    await W(amm.addInitialLiquidity(E(rx * depthScale), E(ry * depthScale)));
    await W(oracle.registerAsset(await tokens[s].getAddress(), await amm.getAddress(), E(m.price)));
    pools[s] = amm;
  }
  await W(oracle.setMode(mode));

  const Pool = await ethers.getContractFactory("LendingPool");
  const lending = await W(Pool.deploy(await usdc.getAddress(), await oracle.getAddress()));
  for (const [s, m] of Object.entries(MARKET)) await W(lending.listAsset(await tokens[s].getAddress(), m.lt, m.bonus));
  await W(usdc.mint(await lending.getAddress(), E(50_000_000)));
  return { owner, rest, usdc, tokens, oracle, pools, lending };
}

/** Mở vị thế: gửi thế chấp {WBTC: 1} rồi vay `debt` USDC. */
async function openPosition(ctx, signer, collat, debt) {
  for (const [s, amt] of Object.entries(collat)) {
    await W(ctx.tokens[s].mint(signer.address, E(amt)));
    await W(ctx.tokens[s].connect(signer).approve(await ctx.lending.getAddress(), E(amt)));
    await W(ctx.lending.connect(signer).deposit(await ctx.tokens[s].getAddress(), E(amt)));
  }
  await W(ctx.lending.connect(signer).borrow(E(debt)));
}

module.exports = { E, MARKET, deployStack, openPosition };
