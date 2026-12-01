/**
 * set-params.js - Leader (chủ giao thức) đặt (κ, s) trên hợp đồng đã triển khai.
 *   KAPPA=0.25 S=0.25 npx hardhat run scripts/set-params.js --network sepolia
 * Đọc địa chỉ giao thức từ results/deployment_<mạng>.json.
 */
const fs = require("fs");
const { ethers, network } = require("hardhat");
async function main() {
  const dep = JSON.parse(fs.readFileSync(`results/deployment_${network.name}.json`, "utf8"));
  const kappa = Number(process.env.KAPPA), s = Number(process.env.S);
  if (!(kappa > 0 && kappa <= 1 && s > 0 && s <= 4)) throw new Error("KAPPA trong (0,1], S trong (0,4]");
  if ((await ethers.provider.getCode(dep.lending)) === "0x") throw new Error("Không có hợp đồng tại " + dep.lending + " trên mạng " + network.name);
  const lending = await ethers.getContractAt("LendingPool", dep.lending);
  const tx = await lending.setParams(Math.round(kappa * 1e4), Math.round(s * 1e4));
  await tx.wait();
  console.log(`Đã đặt κ=${kappa}, s=${s}. tx: ${tx.hash}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
