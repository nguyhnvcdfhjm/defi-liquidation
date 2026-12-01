/**
 * deploy.js - Triển khai toàn bộ hệ thống (token thử, 3 bể AMM, oracle, giao thức cho vay).
 *   Cục bộ : npx hardhat run scripts/deploy.js
 *   Sepolia: npx hardhat run scripts/deploy.js --network sepolia   (cần PRIVATE_KEY trong .env, ví testnet riêng có ETH Sepolia)
 * Địa chỉ được ghi vào results/deployment_<mạng>.json. Chưa kiểm thử trên Sepolia thật (môi trường tạo mã không có mạng ra ngoài).
 */
const fs = require("fs");
const { ethers, network } = require("hardhat");
const { deployStack } = require("../lib/stack");

async function main() {
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Chưa có tài khoản: đặt PRIVATE_KEY trong .env khi chạy trên Sepolia");
  console.log("Mạng:", network.name, "| ví triển khai:", deployer.address);
  const ctx = await deployStack({ depthScale: Number(process.env.DEPTH || 1), mode: process.env.ORACLE_MODE === "external" ? 1 : 0 });
  const out = {
    network: network.name,
    deployer: deployer.address,
    usdc: await ctx.usdc.getAddress(),
    oracle: await ctx.oracle.getAddress(),
    lending: await ctx.lending.getAddress(),
    tokens: {}, pools: {},
  };
  for (const s of Object.keys(ctx.tokens)) { out.tokens[s] = await ctx.tokens[s].getAddress(); out.pools[s] = await ctx.pools[s].getAddress(); }
  fs.mkdirSync("results", { recursive: true });
  fs.writeFileSync(`results/deployment_${network.name}.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
