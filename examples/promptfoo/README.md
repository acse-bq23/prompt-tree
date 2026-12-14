# 用已有 Promptfoo 配置检查订单通知

这个示例用 Promptfoo 自带的 `echo` 返回渲染后的通知。安装依赖后可以离线运行，无需模型密钥。6 条合成订单在 [promptfooconfig.yaml](promptfooconfig.yaml) 中交错排列，按 `metadata.split` 分为探索集和验证集，每组各 3 条。

## 运行两层实验

在仓库根目录执行。已在示例目录或上级项目安装兼容版本的 Promptfoo 时可跳过安装。这里使用 Promptfoo 0.128.0，支持 Node.js 22.22.2 起的 22.x、24.15.0 起的 24.x 或 26 及以上。

```sh
npm install --prefix examples/promptfoo --no-save --ignore-scripts --no-audit --no-fund promptfoo@0.128.0
PROMPTTREE_KEEP_REPORT=1 node --test examples/promptfoo/integration.test.cjs
```

[集成测试](integration.test.cjs) 在临时目录复制 Skill 和示例配置，依次导入、跑基线、提交候选、锁版并导出。打开终端打印的 `report.html` 查看两版差异，同目录下的 `optimized-prompt/prompt.json` 是入选模板。去掉 `PROMPTTREE_KEEP_REPORT=1` 只执行检查。另一项测试在准备完成后修改配置副本，确认实验会在评测前停止。

## 预期结果

基线通知为 `订单 {{order}}：{{status}}`。探索样例 `S-format` 要求在订单号前加 `#`。测试按这条错例生成第二层候选 `订单 #{{order}}：{{status}}`，所有变量保持不变。

| 样例 | 原版 | 候选版 | 判分依据 |
|---|---|---|---|
| S-format、V-format | 失败 | 通过 | 通知全文与预期一致，包括订单号前的 `#` |
| S-control、V-control | 通过 | 通过 | 保留订单号、冒号和状态 |
| S-status、V-status | 失败 | 失败 | 各自的状态检查通过，但缺少 `defaultTest` 要求的“已”字 |

每题按 Promptfoo 最终通过与否计分。两组的 `pass_rate` 都从 **1/3 提高到 2/3**，合计 12 次模拟调用、0 次真实模型调用。这组结果用于核对模板与断言的接入。
