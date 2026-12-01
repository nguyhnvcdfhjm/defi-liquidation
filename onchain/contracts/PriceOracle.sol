// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";

interface IPriceSource {
    function spotPrice() external view returns (uint256);
}

/// @notice Oracle hai chế độ, tương ứng model.sync_oracle: đây là điểm DUY NHẤT nối giá AMM với giá dùng tính Health Factor.
///   AMM      : price = giá giao ngay của bể (kênh lan truyền BẬT)
///   EXTERNAL : price = giá ngoại sinh do owner đặt (kênh TẮT, đối chứng)
/// Giá thang 1e18 (USDC trên mỗi 1 asset). Đây là oracle thử nghiệm, KHÔNG dùng cho tiền thật.
contract PriceOracle is Ownable {
    enum Mode { AMM, EXTERNAL }

    Mode public mode;
    mapping(address => address) public pool;
    mapping(address => uint256) public externalPrice;

    event ModeChanged(Mode mode);
    event AssetRegistered(address indexed asset, address indexed pool, uint256 externalPrice);
    event ExternalPriceSet(address indexed asset, uint256 price);

    function setMode(Mode newMode) external onlyOwner {
        mode = newMode;
        emit ModeChanged(newMode);
    }

    function registerAsset(address asset, address pool_, uint256 externalPrice_) external onlyOwner {
        require(asset != address(0) && pool_ != address(0) && externalPrice_ > 0, "bad args");
        pool[asset] = pool_;
        externalPrice[asset] = externalPrice_;
        emit AssetRegistered(asset, pool_, externalPrice_);
    }

    function setExternalPrice(address asset, uint256 price_) external onlyOwner {
        require(pool[asset] != address(0) && price_ > 0, "bad args");
        externalPrice[asset] = price_;
        emit ExternalPriceSet(asset, price_);
    }

    function price(address asset) public view returns (uint256) {
        require(pool[asset] != address(0), "unknown asset");
        return mode == Mode.AMM ? IPriceSource(pool[asset]).spotPrice() : externalPrice[asset];
    }
}
