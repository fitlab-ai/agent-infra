# 通用规则 - 测试编写纪律

> 本文件承载测试编写的正反例细节；AGENTS.md（及 CLAUDE.md）的「测试编写规约」只保留精简条目并指向此处，避免高频上下文膨胀。

普通测试临时目录使用 `tests/helpers.ts` 导出的 `createTempDir`。该 helper 返回真实路径，避免 Git 与文件系统比较路径时出现 `/var` 和 `/private/var` 别名不一致。专门验证路径别名的测试可以直接创建目录。

## 背景

曾有一批脆弱的关键词匹配断言需要整体替换为结构性检查（frontmatter 合法性、步骤编号、引用完整性、zh-CN 变体、体积阈值）。教训：绑定自然语言措辞、或用断言"记住一个已删除概念"，都会形成无止境的测试债务。

## 正反例：正向断言已覆盖时，不应再加反向断言

当正向断言已覆盖期望行为，就不要再为"反面不应出现"补一条反向断言。

❌ 反例：
```ts
assert.match(content, /^name: code-task$/m);         // 正向已覆盖期望值
assert.doesNotMatch(content, /^name: wrong-name$/m); // 多余：永久记住一个不该出现的值
```

✅ 正例：
```ts
assert.match(content, /^name: code-task$/m);         // 正向断言已足够
```

正向断言通过即证明值正确；额外的反向断言不增加保护，只增加维护成本，并会在功能删除后退化为"测试永久记住一个不再存在的概念"。

## RED-GREEN-REFACTOR 节奏

实现阶段先把需求转成可观察行为的测试，再写代码：

1. **RED**：先写一个能复现需求或缺陷的失败用例，并确认它确实失败。测试应覆盖业务行为、输入输出或用户可见结果，不绑定内部实现细节。
2. **GREEN**：写最少代码让失败用例通过。不要顺手扩展未被测试和未被需求覆盖的行为。
3. **REFACTOR**：测试通过后，沿实际改动追踪本次需求改变的业务决策。同一条规则若需要在多处同步维护，将判断集中到负责该规则的位置。因不同需求而独立变化的行为，即使代码相似，也应能分别修改。只调整本次改动涉及的结构。当决策归属清楚、影响范围与需求一致，且重构前后同一组行为测试均通过时，即可结束重构。

例如，若只有预览入口应把“资源不存在”显示为空结果，就在预览入口解释该结果。共用读取函数仍需让其他调用方区分“资源不存在”和“资源存在但内容为空”。

这与 AGENTS.md 的「目标驱动执行」一致：先定义可验证成功标准，再让实现满足它。

## 测试反模式

- **mock 过度**：只在网络、文件系统、时间、随机数等真实边界打桩；不要 mock 被测对象自身逻辑，否则测试只验证 mock 是否按预设运行。
- **测试实现细节**：优先断言公开接口、产物、状态变化或错误结果；避免断言私有函数、内部调用顺序、临时数据结构。
- **断言不充分**：断言必须锁定具体期望值；不要用"只要不抛异常""结果存在即可"替代对关键字段、数量和边界的验证。

## 项目级测试策略

仓库特定的命令、目录约定、覆盖率规则、CI 集成和报告服务应记录在本文档中。新增测试前先读取该策略，并按测试的可观察范围与运行成本选择层级。

如果项目没有分层测试套件，RED 与 GREEN 验证都使用完整测试命令。不要在无关改动中自行引入测试层级或覆盖率门禁。

本仓库按测试的可观察范围与运行成本选择测试层级。完整测试命令为 `npm test`；RED 与 GREEN 验证使用完整测试命令，快速内循环可使用对应 tier 命令。

如果使用跨平台 smoke 边界，真实 CLI、git、shell、环境透传和进程生命周期测试应放在 unit 层之外；测试层级结构检查与代码行覆盖率相互独立。

### 1. 测试命令

```bash
npm test
npm run test:smoke:fast
npm run test:smoke
npm run test:core
npm run test:integration
```

### 2. 测试目录或层级

测试文件放入哪一层决定它会被哪些 npm script 自动执行：

- `tests/unit/<module>/`：快速、结构性或纯函数类测试；不启动真实 CLI 子进程，不依赖外部工具，适合 `test:smoke`。仅导入并 stub 边界模块但不启动进程的测试可以留在 unit。
- `tests/integration/platform-smoke/<module>/`：从 unit 迁出的真实 CLI、git、shell、环境透传或进程生命周期测试；Windows/macOS 必须继续运行，以保持原平台边界。
- `tests/integration/<module>/`：会组合多个模块、运行 CLI 子进程、触达临时文件系统或验证模板同步流程，但仍应保持稳定和相对快速，适合 `test:core`。
- `tests/e2e/<module>/`：较慢的契约、平台同步、打包产物、跨进程或端到端流程测试，只在完整 `npm test` 中运行。

模块继续作为第二级目录（如 `cli`、`core`、`scripts`、`templates`）。共享 helper 和 fixtures 保持在 `tests/helpers/`、`tests/helpers.ts`、`tests/fixtures/`，不要放入任一 tier。

### 3. 覆盖率

CI 通过 `node --test --experimental-test-coverage` 输出覆盖率，仅用于识别测试薄弱文件，不设百分比阈值，也不作为 merge gate；Goodhart's law 提醒我们，覆盖率一旦成为指标，就可能诱使开发者编写只追求覆盖率、行为保护较弱的测试。本地可运行 `npm run test:coverage`，输出按文件统计的行、分支、函数覆盖率和未覆盖行号。

覆盖率只在 full `test` tier 采集；smoke / core tier 不单独采集覆盖率。

### 4. 持续集成

unit job 在 Ubuntu、Windows、macOS 矩阵运行；Windows/macOS 运行 unit 与 `platform-smoke`，integration/e2e 在 Ubuntu 独立运行。显式 build 后使用 build-free runner；baseline 与 main-only coverage 由默认 runner 各自只 build 一次。

fast smoke、smoke、core、full 的秒数只作为反馈预算，不是 merge gate。coverage 仅在 main push 的独立 job 采集、上传，且不阻塞合并。

### 5. 报告服务

README 顶部的 Codecov 徽章由 main-only coverage job 上传 `coverage.lcov` 后生成。Codecov 仅展示数字；project/patch status check 与 PR 评论已关闭，不参与 merge 决策，也不接入其他覆盖率服务。

测试层级结构检查（`tests/unit/core/test-tier-coverage.test.ts` 校验测试文件目录归属与 npm script tier 映射）与代码行覆盖率相互独立，不能相互替代。
