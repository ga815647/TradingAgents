# TradingAgents v1.0.2：TWSE 行情分支

程式以官方 v1.0.2 為基底，沿用原本的委員會、模型及下游工具。新增的資料來源只處理證交所上市標的的 **最近已公布收盤** 和 **日 OHLCV**（不是即時報價）。

- 可輸入 `0050`、`0050.TW` 或 `XTAI:0050`。上櫃 `.TWO` 不走 TWSE，也不宣稱有 TPEx 支援。
- `quote` 和 `price_history` 自動查 TWSE **各日成交資訊**，回覆保留來源、台北交易日期與 TWD。遇到錯誤不把別的市場同代號報價當成台股。
- TWSE 歷史是未還原成交價，不應當總報酬；內建報酬、風險與 beta 不直接吃這批未還原資料。遇除權息、分割時須另作調整。最長每頁六個月，以工具回傳的 `earlier` 翻頁。不保證涵蓋停牌／無交易日或交易所後續修訂。沒有 TWSE 分時、財報、新聞或籌碼介接。
- 原本非台股行情和其他資料工具照上游流程。

在分支內執行（Node 22+）：

```text
npm ci --ignore-scripts
npm run build
node --test tests/twse-market-data.test.mjs
node dist/cli/main.js
```

在 CLI 問「用 quote 和 price_history 查 0050.TW，列資料來源與交易日期」。最後一步會照 CLI 設定呼叫模型；前面的測試不會。PowerShell 可用 `$env:TWSE_LIVE='1'` 再跑測試，加做一次真實 TWSE 查詢（固定核對 2026-12-04 與 12-07）。

## 選用原生量化與風險代理（限行情）

在沒有 Tauric 完整資料時，官方預設可能不會啟用任何專家。台股模式只開原有的 quant / risk 兩個角色，沿用官方 run_agent 與引用流程。僅能用已公布的 TWSE 收盤與日線；不宣稱有台股財報、新聞、還原報酬或完整委員會。在資料齊全時保留原角色配置，不改掉原本的研究工具。

PowerShell：

```powershell
$env:TRADINGAGENTS_TWSE_PRICE_SPECIALISTS='1'
node dist/cli/main.js
```

`node --test tests/twse-engine-wiring.test.mjs` 用固定本機回應驗證原生研究主代理 → TWSE 報價 → 兩位專家 → 主代理，**不**評估模型研判能力、不花 API 額度。若設 `$env:TWSE_LIVE='1'`，同一測試讀取證交所公開 0050 行情，模型回應仍在本機。
