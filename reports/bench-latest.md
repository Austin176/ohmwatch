# OhmWatch 多模型兼容性实测报告

- **作品版本**：`v0.5.0`
- **执行时间**：`2026-12-04T16:38:37.171Z`
- **执行模式**：`real`
- **测试案例数**：3
- **实测通过厂商数（去重）**：0 (暂无)

| 厂商 | 模型名称及版本 | 状态 | 平均语义召回率 | 总耗时 (ms) | 明细 / 错误 |
| --- | --- | --- | --- | --- | --- |
| Alibaba-Qwen | `qwen-plus` | FAIL | 0% | 0 | case1-555-charger: ERR(HTTP 401 from Alibaba-Qwen: {"error":{"message":"Incorrect A); case2-mcu-board: ERR(HTTP 401 from Alibaba-Qwen: {"error":{"message":"Incorrect A); case3-buck-power: ERR(HTTP 401 from Alibaba-Qwen: {"error":{"message":"Incorrect A) |
