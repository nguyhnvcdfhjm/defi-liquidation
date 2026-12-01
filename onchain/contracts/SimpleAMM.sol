// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";

/// @notice Bể tích số không đổi x*y = k cho cặp Asset/USDC, phí 0,3% (giống AMMPool trong amm.py).
/// Giá giao ngay = reserveUsdc / reserveAsset, thang 1e18 (USDC trên mỗi 1 asset).
contract SimpleAMM is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable asset;
    IERC20 public immutable usdc;
    uint256 public reserveAsset;
    uint256 public reserveUsdc;

    uint256 public constant FEE_BPS = 30;
    uint256 private constant BPS = 10_000;

    event LiquidityInitialized(uint256 assetAmount, uint256 usdcAmount);
    event Swap(address indexed trader, bool assetIn, uint256 amountIn, uint256 amountOut, uint256 newSpotPrice);

    constructor(address asset_, address usdc_) {
        require(asset_ != address(0) && usdc_ != address(0), "zero addr");
        asset = IERC20(asset_);
        usdc = IERC20(usdc_);
    }

    /// @notice Nạp thanh khoản ban đầu, chỉ một lần (mô hình không có nhà cung cấp thanh khoản thêm/bớt).
    function addInitialLiquidity(uint256 assetAmount, uint256 usdcAmount) external onlyOwner {
        require(reserveAsset == 0 && reserveUsdc == 0, "already initialized");
        require(assetAmount > 0 && usdcAmount > 0, "zero amount");
        asset.safeTransferFrom(msg.sender, address(this), assetAmount);
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);
        reserveAsset = assetAmount;
        reserveUsdc = usdcAmount;
        emit LiquidityInitialized(assetAmount, usdcAmount);
    }

    function spotPrice() public view returns (uint256) {
        require(reserveAsset > 0, "empty pool");
        return (reserveUsdc * 1e18) / reserveAsset;
    }

    /// @notice Lượng đầu ra khi đổi amountIn (không đổi trạng thái). assetIn=true: bán asset lấy USDC.
    function getAmountOut(uint256 amountIn, bool assetIn) public view returns (uint256) {
        (uint256 rIn, uint256 rOut) = assetIn ? (reserveAsset, reserveUsdc) : (reserveUsdc, reserveAsset);
        uint256 inWithFee = amountIn * (BPS - FEE_BPS);
        return (inWithFee * rOut) / (rIn * BPS + inWithFee);
    }

    /// @notice Lượng đầu vào cần để nhận đúng amountOut. assetOut=true: nhận asset, trả USDC.
    function getAmountIn(uint256 amountOut, bool assetOut) public view returns (uint256) {
        (uint256 rIn, uint256 rOut) = assetOut ? (reserveUsdc, reserveAsset) : (reserveAsset, reserveUsdc);
        require(amountOut < rOut, "insufficient liquidity");
        return (rIn * amountOut * BPS) / ((rOut - amountOut) * (BPS - FEE_BPS)) + 1;
    }

    function swap(bool assetIn, uint256 amountIn, uint256 minOut) external nonReentrant returns (uint256 amountOut) {
        require(amountIn > 0, "zero in");
        amountOut = getAmountOut(amountIn, assetIn);
        require(amountOut >= minOut && amountOut > 0, "slippage");
        if (assetIn) {
            asset.safeTransferFrom(msg.sender, address(this), amountIn);
            usdc.safeTransfer(msg.sender, amountOut);
            reserveAsset += amountIn;
            reserveUsdc -= amountOut;
        } else {
            usdc.safeTransferFrom(msg.sender, address(this), amountIn);
            asset.safeTransfer(msg.sender, amountOut);
            reserveUsdc += amountIn;
            reserveAsset -= amountOut;
        }
        emit Swap(msg.sender, assetIn, amountIn, amountOut, spotPrice());
    }
}
