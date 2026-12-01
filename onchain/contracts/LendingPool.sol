// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";

interface IOracle {
    function price(address asset) external view returns (uint256);
}

/// @notice Giao thức cho vay thế chấp gộp đa tài sản, vay USDC (rút gọn từ mô hình Python).
/// Leader (chủ giao thức) đặt (κ, s) bằng setParams:
///   κ = close factor (tối đa phần dư nợ được trả hộ mỗi lần thanh lý)
///   s = hệ số nhân thưởng; thưởng thực = s × thưởng cơ sở của từng tài sản.
/// Đơn giản hóa so với giao thức thật: không lãi suất, không rút thế chấp, không cờ pause, oracle thử nghiệm.
contract LendingPool is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 private constant BPS = 10_000;
    uint256 private constant WAD = 1e18;

    struct AssetConfig {
        bool listed;
        uint16 ltBps;        // ngưỡng thanh lý LT (vd 8200 = 0,82)
        uint16 baseBonusBps; // thưởng cơ sở (vd 500 = 5%)
    }

    IERC20 public immutable usdc;
    IOracle public immutable oracle;

    address[] public assets;
    mapping(address => AssetConfig) public config;

    mapping(address => mapping(address => uint256)) public collateral; // user => asset => amount
    mapping(address => uint256) public debt;                          // user => USDC
    address[] private borrowerList;
    mapping(address => bool) private isBorrower;

    uint256 public closeFactorBps = 5_000; // κ = 0,50
    uint256 public bonusScaleBps = 10_000; // s = 1,00
    uint256 public constant MAX_BONUS_SCALE_BPS = 40_000;

    uint256 public totalBadDebt;                       // tổng nợ xấu đã ghi nhận (USDC)
    mapping(address => uint256) public badDebtRecorded; // nợ xấu đã ghi cho từng người (không đếm trùng)

    event Deposited(address indexed user, address indexed asset, uint256 amount);
    event Borrowed(address indexed user, uint256 amount);
    event Repaid(address indexed user, uint256 amount);
    event Liquidated(
        address indexed user, address indexed liquidator, address indexed asset,
        uint256 debtCovered, uint256 collateralSeized, uint256 bonusBps
    );
    event BadDebtRecorded(address indexed user, uint256 increment, uint256 totalBadDebt);
    event ParamsSet(uint256 closeFactorBps, uint256 bonusScaleBps);

    constructor(address usdc_, address oracle_) {
        require(usdc_ != address(0) && oracle_ != address(0), "zero addr");
        usdc = IERC20(usdc_);
        oracle = IOracle(oracle_);
    }

    // ------------------------------------------------------------ cấu hình (chủ giao thức = Leader)
    function listAsset(address asset, uint16 ltBps, uint16 baseBonusBps) external onlyOwner {
        require(!config[asset].listed, "listed");
        require(ltBps > 0 && ltBps < BPS && baseBonusBps < BPS, "bad config");
        config[asset] = AssetConfig(true, ltBps, baseBonusBps);
        assets.push(asset);
    }

    function setParams(uint256 closeFactorBps_, uint256 bonusScaleBps_) external onlyOwner {
        require(closeFactorBps_ > 0 && closeFactorBps_ <= BPS, "bad kappa");
        require(bonusScaleBps_ > 0 && bonusScaleBps_ <= MAX_BONUS_SCALE_BPS, "bad s");
        closeFactorBps = closeFactorBps_;
        bonusScaleBps = bonusScaleBps_;
        emit ParamsSet(closeFactorBps_, bonusScaleBps_);
    }

    /// @notice Thưởng thực (bps) của một tài sản = thưởng cơ sở × s.
    function effectiveBonusBps(address asset) public view returns (uint256) {
        return (uint256(config[asset].baseBonusBps) * bonusScaleBps) / BPS;
    }

    // ------------------------------------------------------------ người vay
    function deposit(address asset, uint256 amount) external nonReentrant {
        require(config[asset].listed && amount > 0, "bad deposit");
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        collateral[msg.sender][asset] += amount;
        if (!isBorrower[msg.sender]) {
            isBorrower[msg.sender] = true;
            borrowerList.push(msg.sender);
        }
        emit Deposited(msg.sender, asset, amount);
    }

    function borrow(uint256 amount) external nonReentrant {
        require(amount > 0, "zero");
        debt[msg.sender] += amount;
        require(healthFactor(msg.sender) >= WAD, "HF < 1 after borrow");
        usdc.safeTransfer(msg.sender, amount);
        emit Borrowed(msg.sender, amount);
    }

    function repay(uint256 amount) external nonReentrant {
        uint256 d = debt[msg.sender];
        if (amount > d) amount = d;
        require(amount > 0, "nothing to repay");
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        debt[msg.sender] = d - amount;
        emit Repaid(msg.sender, amount);
    }

    // ------------------------------------------------------------ chỉ số
    /// @notice Giá trị thế chấp theo giá oracle, nhân LT (nếu applyLt) — thang USDC 1e18.
    function collateralValue(address user, bool applyLt) public view returns (uint256 v) {
        for (uint256 i = 0; i < assets.length; i++) {
            address a = assets[i];
            uint256 amt = collateral[user][a];
            if (amt == 0) continue;
            uint256 val = (amt * oracle.price(a)) / WAD;
            v += applyLt ? (val * config[a].ltBps) / BPS : val;
        }
    }

    /// @notice HF = Σ(số lượng × giá oracle × LT) / nợ, thang 1e18. Không nợ: trả về giá trị rất lớn.
    function healthFactor(address user) public view returns (uint256) {
        uint256 d = debt[user];
        if (d == 0) return type(uint256).max;
        return (collateralValue(user, true) * WAD) / d;
    }

    function borrowerCount() external view returns (uint256) { return borrowerList.length; }
    function borrowerAt(uint256 i) external view returns (address) { return borrowerList[i]; }
    function assetCount() external view returns (uint256) { return assets.length; }

    // ------------------------------------------------------------ thanh lý
    /// @notice Tính (lượng thế chấp tịch thu, nợ thực sự được trả) nếu thanh lý `desiredDebt` bằng tài sản `asset`.
    /// Giống _plan_gross trong agents.py: seize = nợ × (1 + thưởng) / giá; nếu thiếu thế chấp thì tịch thu hết.
    function previewLiquidation(address user, address asset, uint256 desiredDebt)
        public view returns (uint256 seize, uint256 debtCovered)
    {
        uint256 maxDebt = (debt[user] * closeFactorBps) / BPS;
        debtCovered = desiredDebt > maxDebt ? maxDebt : desiredDebt;
        uint256 p = oracle.price(asset);
        uint256 bonus = effectiveBonusBps(asset);
        seize = (debtCovered * (BPS + bonus) * WAD) / (BPS * p);
        uint256 available = collateral[user][asset];
        if (seize > available) {
            seize = available;
            debtCovered = (seize * p * BPS) / (WAD * (BPS + bonus));
        }
    }

    /// @notice Thanh lý: người gọi trả USDC thay người vay, nhận thế chấp kèm thưởng.
    function liquidate(address user, address asset, uint256 desiredDebt)
        external nonReentrant returns (uint256 seize, uint256 debtCovered)
    {
        require(config[asset].listed, "asset not listed");
        require(debt[user] > 0, "no debt");
        require(healthFactor(user) < WAD, "HF >= 1");
        (seize, debtCovered) = previewLiquidation(user, asset, desiredDebt);
        require(seize > 0 && debtCovered > 0, "nothing to liquidate");

        debt[user] -= debtCovered;
        collateral[user][asset] -= seize;
        usdc.safeTransferFrom(msg.sender, address(this), debtCovered);
        IERC20(asset).safeTransfer(msg.sender, seize);
        emit Liquidated(user, msg.sender, asset, debtCovered, seize, effectiveBonusBps(asset));
    }

    /// @notice Ghi nợ xấu tăng thêm khi V_mkt < nợ (không đếm trùng), như nhánh đình trệ trong LiquidatorAgent.step.
    /// Ai cũng gọi được; chỉ ghi sổ, không chuyển tiền và không xóa nợ.
    function recordBadDebt(address user) external returns (uint256 increment) {
        uint256 d = debt[user];
        uint256 v = collateralValue(user, false);
        if (d > v) {
            uint256 shortfall = d - v;
            if (shortfall > badDebtRecorded[user]) {
                increment = shortfall - badDebtRecorded[user];
                badDebtRecorded[user] = shortfall;
                totalBadDebt += increment;
                emit BadDebtRecorded(user, increment, totalBadDebt);
            }
        }
    }
}
