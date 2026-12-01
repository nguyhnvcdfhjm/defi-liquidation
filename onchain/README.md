# Triển khai on-chain: lan truyền thanh lý chéo trong DeFi Lending

Hợp đồng và bot web3 minh họa **cơ chế** của mô hình Agent-Based (Python, Mesa) trên EVM/testnet.
Mô phỏng ABM (60 người vay, 30 seed, lưới Stackelberg) vẫn chạy ngoài chuỗi; phần này không thay thế kết quả của nó.

## Cấu trúc
| Thành phần | File | Tương ứng mô hình Python |
|---|---|---|
| Token thử (18 chữ số thập phân, cả USDC) | `contracts/MockERC20.sol` | – |
| Bể AMM x·y = k, phí 0,3% | `contracts/SimpleAMM.sol` | `amm.py` |
| Oracle hai chế độ AMM / EXTERNAL | `contracts/PriceOracle.sol` | `model.sync_oracle` |
| Giao thức cho vay, `liquidate`, `setParams(κ, s)`, `recordBadDebt` | `contracts/LendingPool.sol` | `BorrowerAgent`, `LiquidatorAgent`, close factor, thưởng, nợ xấu |
| Thanh lý viên tham lam, Arbitrageur, người vay active | `scripts/scenario.js` | `agents.py`, thứ tự tick của `model.step()` |
| Triển khai / đặt (κ, s) | `scripts/deploy.js`, `scripts/set-params.js` | Leader trong `run_stackelberg.py` |
| Kịch bản testnet chạy tiếp được | `scripts/testnet-demo.js`, `scripts/testnet-sweep.js` | như `scenario.js`, thu nhỏ |
| Test | `test/Lending.test.js` (14 test) | – |

Tham số lấy từ `config.py`: giá gốc 3000 / 60000 / 15; LT 0,82 / 0,75 / 0,65; thưởng cơ sở 5% / 8% / 12%; dự trữ bể 500 WETH / 1,5 triệu, 15 WBTC / 900 nghìn, 50.000 LINK / 750 nghìn USDC; Arbitrageur kéo 8% mỗi tick; gas 20 USD; κ mặc định 0,5, s mặc định 1.

## Chạy cục bộ
```
npm install --legacy-peer-deps
npx hardhat test                        # 14 test
npx hardhat run scripts/scenario.js     # demo 60 người vay, kênh BẬT rồi TẮT (khoảng 35 giây)
KAPPA=0.25 S=0.25 MODES=amm npx hardhat run scripts/scenario.js   # đổi (κ, s) của Leader
N=12 npx hardhat run scripts/scenario.js                          # ít người vay hơn (nhanh hơn)
```
Tham số kịch bản (biến môi trường): `N`, `SEED`, `TICKS`, `SHOCK_PCT`, `KAPPA`, `S`, `GAS_USD`, `DEPTH`, `MODES`.
Kết quả ghi vào `results/scenario_<mạng>.json`.

## Giao diện trình chiếu
Hai cách, đều không cần ví hay mạng ngoài:
1. **Bản độc lập (an toàn nhất khi bảo vệ):** `npm run build:demo` rồi bấm đúp `frontend/demo.html`. Một file HTML, nhúng sẵn kết quả trong `results/` (cấu hình mặc định κ=0,5 s=1 và cấu hình Leader κ=0,25 s=0,25, seed 42, 60 người vay). Không cần server, mở được khi không có mạng.
2. **Có chạy mới trên chuỗi:** `npm run dashboard` rồi mở http://localhost:8080. Nhập (κ, s, số người vay, seed) và bấm "Chạy mới trên chuỗi": máy chủ chạy `scripts/scenario.js` trên mạng Hardhat cục bộ (60 người vay mất khoảng 1 phút, ít người vay hơn thì nhanh hơn; dưới 60 người, độ sâu bể giữ như mô hình nên lan truyền yếu hơn). Chỉ lắng nghe 127.0.0.1.

Giao diện có hai cột (kênh oracle BẬT / TẮT), thanh trượt tick, nút chạy tự động (phím cách), phím ← → để bước từng tick, R để về đầu. Biểu đồ dùng chung thang đo giữa hai cột để so sánh trực tiếp.

## Lên Sepolia
1. Tạo ví **testnet riêng** (không dùng ví có tiền thật), lấy ETH Sepolia từ faucet.
2. Sao chép `.env.example` thành `.env`, điền `PRIVATE_KEY` (và `SEPOLIA_RPC_URL` nếu muốn). **Không commit `.env`.**
3. `npm run deploy:sepolia` (triển khai khoảng 30 giao dịch; địa chỉ ghi vào `results/deployment_sepolia.json`).
4. `KAPPA=0.25 S=0.25 npm run set-params:sepolia` để Leader đổi tham số.
5. **Kịch bản testnet có chạy tiếp được:** `npm run testnet:demo` (xem mục dưới). Nên dùng thay cho `scenario.js` trên Sepolia.

**Chưa kiểm thử trên Sepolia thật**: toàn bộ đã chạy trên mạng Hardhat cục bộ và node cục bộ (`npx hardhat node`). Trên Sepolia, mỗi lần chạy mất nhiều thời gian và tốn ETH testnet, và thứ tự giao dịch phụ thuộc mempool.

## Kịch bản testnet (`scripts/testnet-demo.js`)
Thu nhỏ của `scenario.js` cho mạng công khai: mặc định N = 8 người vay, 6 tick, hai kênh BẬT và TẮT (mỗi kênh một bộ hợp đồng riêng, khoảng 100 giao dịch + 32 giao dịch triển khai). Với cấu hình mặc định trên Hardhat cục bộ: kênh BẬT 100 giao dịch, 2 vụ thanh lý; kênh TẮT 98 giao dịch, 1 vụ thanh lý.
```
npm run testnet:demo                # chạy; bị ngắt thì chạy LẠI đúng lệnh này để tiếp tục
npm run testnet:sweep               # thu hồi ETH còn trong ví con (khi bỏ dở)
```
PowerShell, đổi tham số: `$env:N="10"; $env:TICKS="8"; npm run testnet:demo`. Bash: `N=10 TICKS=8 npm run testnet:demo`.
- **ETH tối thiểu:** trước khi chạy, in giá gas hiện tại và ước tính ETH cần; ví con chỉ được cấp theo giá gas đó, cuối chương trình số dư còn lại được thu hồi về ví chính (`SWEEP=0` để tắt). Thiếu ETH thì dừng trước khi gửi giao dịch (`FORCE=1` để bỏ qua).
- **Liên kết Etherscan:** địa chỉ hợp đồng và các giao dịch quan trọng (đặt κ, s; cú sốc; mỗi `liquidate`; mỗi lần ghi nợ xấu) được in kèm liên kết; mọi giao dịch có trong `txs` của file kết quả.
- **Kết quả cho giao diện:** `results/testnet_sepolia.json` (cùng cấu trúc `scenario_*.json`, thêm `txs` và `url`). `npm run dashboard` hoặc `npm run build:demo` sẽ tự nạp, nhãn `[testnet sepolia]`, mỗi vụ thanh lý có liên kết "giao dịch ↗".
- **Chạy tiếp:** tiến độ ghi vào `results/testnet_state_sepolia.json` sau từng giao dịch (chứa **khóa riêng của các ví con**, đã nằm trong `.gitignore`, không chia sẻ). Đổi tham số giữa chừng bị từ chối; `RESET=1` bắt đầu lại và giữ bản cũ dạng `.bak.json`. Đã thử trên node cục bộ: ngắt hai lần ở giữa lúc chạy rồi chạy tiếp cho kết quả (hàng, sự kiện, số giao dịch) trùng với lần chạy liền mạch. **Chưa thử** trường hợp tiến trình chết ngay sau khi gửi giao dịch nhưng trước khi nhận biên lai trên mạng thật (mã có xử lý, chưa kiểm chứng).
- **Cách đọc kết quả:** ít người vay chỉ cho thấy cơ chế (giá bể giảm, oracle bám bể, HF đổi, `liquidate` chạy đúng); không cho thấy độ lớn lan truyền dây chuyền, vốn lấy từ ABM và lần chạy 60 người vay trên Hardhat. Kịch bản chưa áp ràng buộc tồn đọng ρ và tham gia của Leader nên không được gọi (0,25; 0,25) là khả thi trên chuỗi.
- Lỗi RPC công cộng có thể xảy ra (giới hạn tốc độ, trạng thái cũ ngay sau giao dịch): có nghỉ `SETTLE_MS` (1500 ms) sau mỗi giao dịch và gửi lại tối đa 2 lần khi lỗi trước lúc phát giao dịch. Có thể đặt `SEPOLIA_RPC_URL` sang nhà cung cấp riêng.

## Khác biệt so với mô hình Python (cần nói khi thuyết trình)
- Quần thể người vay dùng bộ sinh số ngẫu nhiên của JavaScript, **không trùng** với seed 42 của Python, nên số liệu không giống từng con số.
- Phí gas của thanh lý viên là hằng số 20 USD như mô hình (không phải gas thật nhân giá ETH); gas thật được ghi riêng ở `totalGasUsed`.
- Thanh lý viên và Arbitrageur có vốn rất lớn (như mô hình không giới hạn vốn); chỉ có **một** thanh lý viên, không có đấu giá phí ưu tiên.
- Bán thế chấp thu giữ lên AMM là giao dịch riêng sau `liquidate`, không nguyên tử.
- Arbitrageur giao dịch thật trên bể (phí 0,3% làm k tăng nhẹ); Python điều chỉnh dự trữ thẳng và giữ k. Cú sốc ban đầu cũng đưa giá bể về xấp xỉ giá mới bằng một giao dịch bán.
- Ngân sách tiền mặt 30% nợ của người vay active được theo dõi trong script, không nằm trong hợp đồng.
- `recordBadDebt` chỉ ghi sổ, không xóa nợ, và bot chỉ gọi khi không có lựa chọn thanh lý có lời (giống nhánh đình trệ trong `agents.py`).
- Hợp đồng không có lãi suất, không rút thế chấp, không phân quyền ngoài chủ giao thức, oracle chỉ để thử nghiệm. **Không dùng cho tiền thật**, chưa kiểm toán.
- Chưa cài lưới Stackelberg 25 ô trên chuỗi; script chỉ so từng cặp (κ, s) bạn chọn, và chưa tính ràng buộc tồn đọng/tham gia.
