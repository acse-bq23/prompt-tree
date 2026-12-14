# 将已有 Promptfoo 配置接入 Prompt Tree

在目标项目本地安装 Promptfoo 时，使用该项目的 Node SDK 和 YAML 解析器。已验证 Promptfoo 0.128.0，使用其支持的 Node.js 22.22.2+（22.x）、24.15.0+（24.x）或 26+。无需把依赖装进 Skill。未启用此评测器时原有流程不变。只在可信的项目、配置和依赖上运行。

## 先核对现有配置

- 在项目根目录运行 `node <cli> discover --workspace .`，其中 `<cli>` 是本 Skill 的 `scripts/prompttree.cjs`。发现 `promptfooconfig.yaml` 或 `.yml` 会标记 `promptfoo`。只读诊断止于检查文件、识别限制和估算调用量。
- 一次实验只选一个模板、一个 provider。列表有多项时用从零开始的 `--prompt-index`、`--provider-index` 显式选定。保留项目原有模型参数，执行前核对实际模型、端点、凭据来源和业务授权。不要把密钥放入 Prompt、样本、命令行或日志。
- 优先使用 `metadata.case_id` 唯一字符串，缺省由样本顺序生成。已分组的 `metadata.split` 必须精确为 `search`、`validation`、`test`、`confirmation`。仅前两组进入评测，均需非空。同源样本不能跨组。
- 若原项目没有 split，传 `--group ticket_id` 按 `metadata.ticket_id` 整组切分。只有样本相互独立时才传 `--group case_id`。有部分样本已分组时请先核对原始分组，不可覆盖或混用。

## 导入与执行

以下示例使用本地 echo 和已标注的 split。将 `cli` 换成已安装的脚本路径。每次使用新的导入、实验目录。

```sh
cli=".agents/skills/prompttree/scripts/prompttree.cjs"
intake=".prompttree/intake/orders"
run=".prompttree/runs/orders"
node "$cli" promptfoo-import --config promptfooconfig.yaml --out "$intake" --max-layers 2
```

导入不调用 provider，不修改 YAML。检查生成的 `prompt.json`、`project.json`、`task.json` 和返回的基线调用量。文本以单条 user 消息保存，评测时还原为文本；聊天模板保留各角色。按项目限制收窄 `policy.editable_paths`，如只允许 `/messages/0/content`。默认按每父版三个方向估算尝试与评测上限，即 `3^层数 − 1`，可用 `--max-evaluations` 指定。默认实验时限 3600 秒、每次评测 600 秒。按授权在 prepare 前调整预算、证据策略和保护文件，记录在 plan.md。

echo 记为模拟调用。只有经确认完全离线的本地 JS provider 可显式加 `--mock`。真实项目须在导入时提供总上限 `--max-target-calls N` 和 `--accept-declared-bound`，并在执行前取得相应的模型、数据和预算授权。该标志声明每题含重试最多一次目标请求。适配器按 case_id 限制每题一次 provider 调用，拒绝观察到的缓存命中、重复调用或报告多次请求的回执。provider 内部未报告的重试或扇出仍需服务端约束。无法核实时改用能计量的业务评测器。失败后有远程副作用的请求保留预算，先核对再恢复。

确认后再运行以下命令。

```sh
node "$cli" prepare --project "$intake/project.json" --task "$intake/task.json" --run "$run"
node "$cli" layer-submit --run "$run" --plan "$intake/level-1.json" --wait
```

接下来按[层计划](layers.md)用 Search 失败构造子版，`rule_refs` 取 task.json 的规则，Validation 只看汇总。主指标 `pass_rate` 以 Promptfoo 最终判定通过的用例数除以应评总数。断言失败算错，缺失、重复、服务错误或不完整判分不能进入排名。显式关闭 Promptfoo 结果分享、数据库写入和响应缓存，缓存复用由 Prompt Tree 管理。快照与评测回执会在本机保存样本和输出，按项目数据规则保管。锁版后按[评测合同](contracts.md)导出，原 YAML 保持不变。

## 支持范围

| 输入 | 支持的形式 |
|---|---|
| 模板 | 静态文本、JSON 聊天消息数组、单个 `.txt`、`.md`、`.j2` 模板或 JSON/YAML 消息数组文件。可使用 `file://` 相对路径 |
| 测试 | 内联 tests、JSON/YAML 测试文件，标量 vars、metadata、defaultTest、断言、threshold。以配置所在目录为路径基准 |
| provider | echo、本地 JS 文件、OpenAI、Anthropic、Ollama 或 HTTP 的单目标配置。使用 provider ID 或含 id、config 的对象 |
| 评分 | equals、contains、icontains、starts-with、contains-any/all 及忽略大小写版本、静态 regex、is-json、contains-json 和相应否定形式 |
| 执行 | 复用 maxConcurrency 与 delay。每个版本、每个切分由独立进程评测，原配置的 sharing、outputPath 与 cache 设置不会启用 |

模型裁判、动态数据生成、场景展开、跨题会话、脚本断言、扩展钩子和多模型联合评分超出此入口的范围。使用既有业务适配器或先生成经核实的静态测试快照。首次接入对照原批处理的请求内容与判分，尤其是模板渲染和全局断言。修改原配置、模板、样本、provider 源码或升级依赖后，重新导入并新建实验。导入使用绝对路径，在项目移动或 Skill 重新安装后也需重新导入。
