/** Thu hồi ETH còn lại trong các ví con (đọc results/testnet_state_<mạng>.json) về ví chính. Dùng khi chạy dở bị bỏ.
 *  npm run testnet:sweep   (Windows PowerShell cũng chạy được, không cần đặt biến môi trường) */
process.env.SWEEP_ONLY = "1";
require("./testnet-demo.js");
