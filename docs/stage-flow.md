# 管线阶段化：阶段契约与来源配置（stage-flow）

> 状态：阶段化管线已实现；五段流程与辅助验证材料已合入 `main`。
> core：`src/runtime/stage-flow.ts`（契约 + 组合器 + 默认实现）、`src/runtime/stage-presets.ts`（无 AI 的预置实现）。
> application：`src/config/pipeline.ts`（把配置翻译成阶段函数）、`src/config/layers.ts`（多源配置引擎）。
> 入口：`bun run scripts/cli.ts run <repo> --task <text> [--pipeline-file <path>] [--stage k=v]`。

## 0. 一句话

**阶段顺序和状态机是固定的；每个阶段的"输入从哪来"是可配的。**
默认由 AI 会话编写 workflow 和重构，Preflight 与验证由宿主执行；配置可改用文件（预置 workflow / 补丁 / 已有分支）。
于是可以用**真实管线**测某一段能力，而不是用单元测试复刻管线逻辑。

## 1. 阶段与契约

五个阶段按固定顺序执行，每个阶段是一个可替换的函数。Preflight 实测事实直接交给 writer，独立 Analyze 已删除：

| 阶段 | 输入 | 输出 | 默认实现（AI/宿主） | 可替换 |
|---|---|---|---|---|
| `preflight` | `ctx` | `{ host, project }` | `probeHost` + `detectCProject` | ✅ |
| `workflows` | `preflight` | `{ declared }`（构建声明、固定辅助材料、测试 workflow 解析） | test-writer 调查、提交计划并写测试，build-writer 编写构建和产物使用说明 | ✅ |
| `prepare` | `preflight`, `workflows` | `{ branch, baseSha, worktrees }` | 建候选分支 + baseline/candidate 双 worktree | ✅ |
| `refactor` | `…`, `candidate` | `{ summary }` | refactor 会话 | ✅ |
| `verify` | `…`, `patch` | `WorkflowVerificationOutcome` | `runWorkflowVerification`（差分构建 + 跑测试 + 判定） | ⚠️ 允许，但会被标记**非权威** |

workflows 之后还有一个可选的**考卷预检**（`--exam-precheck`，默认关闭；不是独立阶段，失败归
workflows 阶段）：在 HEAD 的 detached 临时 worktree 上注入辅助材料与 `--inject` 文件，执行全部声明的
构建和一次测试 workflow，并用 `baselineSelfMatch` 检查 `both-matches` 是否与原版事实自洽。它与真实
验证同级做完整性守卫，但不提交验证工件、不进状态机；失败以结构化归因抛出，由反馈路由交给构建修复
或测试编写会话。声明式考卷、配置的 base 与 HEAD 不一致、或 custom prepare 未声明 base 时跳过并记日志。

`ctx`（`StageContext`）是只读运行配置：仓库、任务、会话目录、`SessionStore`、logger、limits、已知环境差异模式。

默认 Preflight 发现工具路径、识别源码和构建标记，并查询 CMake 版本与生成器元数据；不创建临时工程或编译。
项目状态 `detected` 仅表示发现 C 源码，实际构建可行性由 build-writer 和所选 workflow 确认。

源码调查已合入 test-writer 的同一会话，不再创建 `verification-scout` 子角色。自动编写会话必须提交
本次结构化验证计划，再编写具体用例。build-writer 仍是子角色；两个编写角色暂时无 Bash，
实际编译和运行由 verify 阶段的宿主执行。
refactor 的默认会话还会加载宿主提供的 `c-refactor-techniques` 技能：提示词要求改 C 代码前读取
`.claude/plugins/c-refactor/skills/c-refactor-techniques/SKILL.md`，`Skill` 工具由宿主补进 SDK 的
严格工具列表；技能只提供行为保持技巧知识，不增加文件或进程权限。
`presetWorkflowsStage` 不经过 AI 会话，也不要求这份计划。职责与报告路径见 [验证方式与辅助材料](verification-strategies.md)。

`runStageFlowResume` 复用仍有效的检查点时，同样转发 `onProgress` 和 `configuration`，
发出带来源会话及复用阶段的 `resume` 事件。统一 `report` 保存结构化 `failure` 与 `resume`；
阶段耗时中的 `reused` 只计本次加载、校验和测量，验证总耗时始终来自本次运行。
复用决策、检查点校验与失败分类沿用阶段恢复实现，显示层不参与重试或判定。

## 2. core 用法（程序化）

```ts
import { runStageFlow } from "./src/runtime/stage-flow.js";
import { patchRefactorStage, presetWorkflowsStage } from "./src/runtime/stage-presets.js";

const result = await runStageFlow({
  repoPath: "/path/to/repo",
  task: "行为保持型重构",
  sessionRoot: "/path/to/repo",
  sessionId: "run-1",
  flow: {
    // 谁声明构建/测试 workflow：不跑会话，用仓库里的现成 workflow
    workflows: presetWorkflowsStage({
      builds: [{ id: "cmake-debug", entry: "tools/build-workflow.ts" }],
      testEntry: "tools/test-workflow.ts",
    }),
    // 谁改代码：不跑会话，打一个补丁
    refactor: patchRefactorStage("tools/fix.patch"),
  },
});
result.state;       // ACCEPTED / REJECTED / ABORTED
result.provenance;  // { injected: ["workflows","refactor"], verification_authoritative: true }
result.report;      // 清理后定稿的耗时、两侧结果、比较、候选提交与 SDK 统计
```

省略的槽位使用默认实现。可用的无 AI 预置实现：

| 构造器 | 作用 |
|---|---|
| `presetWorkflowsStage(spec)` | 用给定的 build/test workflow 源代替 test-writer 会话（走同一套宿主解析与产物形状） |
| `patchRefactorStage(file)` | 用补丁代替 refactor 会话（宿主仍自己提交并测量改动集） |
| `fixedRefactorStage(summary)` | 不改代码（配合 `prepare` 复用已有候选分支） |
| `existingBranchPrepareStage({ branch, baseSha })` | 复用已有候选分支，不新建 |

调用方可以通过 `StageFlowRequest.onProgress(event)` 订阅带类型的运行事件。
事件包括阶段开始/结束、环境事实、验证方案、AI 正常文字与工具元数据、工作目录、
构建/测试结果和实际进程的开始、输出、结束。`elapsed_ms` 使用单调时钟，`time` 为展示用时间戳；
`context` 标明原版/候选版、构建编号和完整日志路径。心跳单独标记，不代表实际活动。
观察者抛异常会被禁用并记录诊断，不改变验证判据。

`result.report` 同时保存到 `<runDir>/artifacts/run-summary.json`，构建结果包含全部声明，
提前中止后尚未执行的部分标为 `not-run`。验证阶段总耗时包含内部构建、测试与比较，不能再次相加。
CLI 的展示参数与报告位置见 [README](../README.md#在具体项目中运行与查看进度)。
正常清理失败时仍尽力保存报告，并抛出带 `result` 的 `StageFlowFinalizationError`；
`report.finalization_error` 保留收尾原因，`state` 保留实际门禁结论，CLI 仍以失败退出。

## 3. application 用法（配置）

配置项只在**应用层**：core 不认识配置文件，它只接受函数。
`<repo>/.refactor/pipeline.json`（或 `~/.refactor/pipeline.json`）：

```json
{
  "stages": {
    "workflows": {
      "mode": "preset",
      "builds": [{ "id": "cmake-debug", "entry": "tools/build-workflow.ts" }],
      "testEntry": "tools/test-workflow.ts"
    },
    "refactor": { "mode": "patch", "patchFile": "tools/fix.patch" }
  }
}
```

没写的阶段使用默认实现。合并顺序（`layers.ts`，与 limits 同一套引擎）：

```text
内置默认 < ~/.refactor/pipeline.json < <repo>/.refactor/pipeline.json
        < --pipeline-file <path> ... < --stage <key.path>=<value> ...
```

```bash
# 全 AI（无配置文件时）
bun run scripts/cli.ts run ./repo --task "保守重构 src/strtok.c"

# 只把 refactor 换成补丁，其余仍全 AI
bun run scripts/cli.ts run ./repo --task "..." --stage stages.refactor.mode=patch \
  --stage stages.refactor.patchFile=tools/fix.patch

# 复盘：复用已有候选分支 + 不改代码
bun run scripts/cli.ts run ./repo --task "..." \
  --stage stages.prepare.mode=reuse --stage stages.prepare.branch=refactor/task-1 \
  --stage stages.prepare.baseSha=<sha> --stage stages.refactor.mode=none
```

文件里的键写错会被**点名拒绝**（`invalid pipeline file <path>: stages.refactor: ...`）；只写一半的 `mode`（例如 `patch` 却没有 `patchFile`）同样拒绝。
`refactor.mode=none` 配 `prepare.mode=create` 会在组装阶段就报错（新建候选区保证"没有改动"⇒ 必然 abort）。

## 4. 宿主不变量（不可替换）

阶段只能产出"流程的下一个输入"，以下事情永远由宿主做：

1. **状态转移**：所有 artifact 都经 `Orchestrator` 提交，fail-closed 判定归它；
2. **候选改动测量**：阶段只返回 `summary`，改动集由宿主 `git add/commit/diff` 量出来，阶段无法伪造；
3. **门禁顺序**：项目有 C 源码、改动集非空、构建声明集非空；所选方案需要的工具与构建条件由真实执行检查；
4. **worktree 清理**与 run-local build 提升；
5. **判定出处可追溯**：见下。

默认验证在两侧分别执行声明的构建和同一测试源码。辅助材料通过构建声明登记，固定内容与哈希后在候选提交之后分发。
构建/测试前后检查原仓库与两侧受控源码、提交、workflow 源码和材料；变更即中止，空观测也不能通过。
可信宿主盲测注入仍可覆盖候选伪造的判据，覆盖后按注入哈希检查；模型辅助材料不能覆盖受控文件。
流程与覆盖边界见 [验证方式与辅助材料](verification-strategies.md)。这些检查检测执行完整性，不能替代 OS 沙箱。

### 判定被替换 ⇒ 标记非权威

`verify` 槽允许替换（用于测判定器本身、或构造对照），但一次运行**哪些阶段是注入的**会被记录：

- artifact：`<runDir>/artifacts/stage-provenance.json`
- 返回值：`result.provenance = { injected: [...], verification_authoritative: boolean }`
- 日志：`stage flow overrides active`

这样一次 ACCEPT 的记录永远能回答"这是真判的还是演的"。注入不是安全边界（调用方本来就能直接操作状态机），它是**可读性边界**。

## 5. 阶段可以叫停，但不能自己 abort

槽位返回 `halt(reason)`（`{ halt: true, reason }`），由组合器统一调用 `Orchestrator.abort(reason)`。
阶段拿不到 `Orchestrator`，无法自行推进或篡改状态。

**abort 的原因一定会落盘。** 原因写在会话历史的 `ABORTED` 迁移上（`Orchestrator.abort` 的唯一写入点），
组合器在 `finally` 里把它读回来写进 `run.jsonl`（`event: "abort"`）与运行快照 `state.json.abort_reason`。
这样连不经日志的 `Orchestrator.abort` 直调路径也有原因可查——以前只留一句"workflow verification aborted"，
排查得靠复现。

**源码违反策略 ⇒ 打回重写，而不是直接 abort。** 模型产出的 workflow 源码在会话结束后才被宿主校验，
一旦违反源策略（宿主 import、宿主全局），宿主会带着违规位置（文件、行、列、片段）开一个**修复会话**让写作方改，
改完重新校验；次数由 `stages.policyRepairs` 限制（默认 1，0 = 不重写）。
只有"重写能解决"的失败才走这条路（哈希不匹配、文件缺失、构建 id 解析不到仍然直接失败），
每次尝试都写日志并落 `workflow-source-repairs.json`。

**源策略只看代码。** 校验前会先把注释、字符串/模板正文、正则字面量遮成空白（长度与行号不变），
因此注释里写 `... per process.` 不再被误判；而模板插值 `${...}` 仍按代码检查。
两条判定规则（宿主 import、宿主全局）与旧版一致，但位置准确、且两条路径（`checkWorkflowSource` 与
dep-registry 的源码字符串校验）现在共用同一份实现。

## 5.1 worktree 的生命周期（`--worktree-root`）

默认：baseline/candidate 两棵 worktree 建在会话目录下，运行结束由 `finally` 删除——**每跑一次都是全新树**。

给 `run` 传 `--worktree-root <dir>`（`StageFlowRequest.worktreeRoot`）时改成**调用方拥有**：
同一对目录被复用（`git reset --hard` + `git clean -fd -e build` 就地重置，被跟踪的改动丢弃、`build/` 这类忽略产物保留），
运行结束不删除。构建树里钉的是绝对路径（`CMakeCache.txt`/`build.ninja`），所以只能原地复用——
这正是"同一用例第二轮从 2m38s 降到 33s"的来源（冷构建 31.9s → 热构建 182ms，产物逐字节一致）。
重置语义由 `tests/worktree-reuse.test.ts` 钉住：跟踪改动与游离文件必须消失，`build/` 必须还在，候选树必须仍在自己的分支上。

## 6. 测试模式 → 配置映射

| 想测什么 | `workflows` | `prepare` | `refactor` | `verify` |
|---|---|---|---|---|
| 判据自测（完全离线，验证测试集会不会判卷） | preset | 默认 | patch | 默认（真门禁） |
| 只测重构能力 | preset | 默认 | **AI** | 默认 |
| 只测 workflow 编写 | **AI** | 默认 | patch（固定补丁） | 默认 |
| 复盘某次候选 | preset | reuse | none | 默认 |
| 端到端 | AI | 默认 | AI | 默认 |

## 7. 验证

- `tests/stage-flow.test.ts`：离线跑完整管线（真 gcc、真 git、无模型调用）
  - 行为保持补丁 → `ACCEPTED`，`comparison.overall === "consistent"`
  - 改变行为补丁 → `REJECTED`
  - 预置源缺失 → 阶段 `halt` → `ABORTED`（日志含原因，且 `state.json.abort_reason` 含同一原因）
  - 注入 `verify` → `provenance.injected` 含 `verify`、`verification_authoritative === false`，artifact 落盘
- `tests/source-policy.test.ts`：策略的边界——代码里的宿主访问被拒（含 `node:` import、裸模块、`fs/promises`、
  `require`、模板插值、`globalThis["process"]`），注释/字符串/正则里的同样文字被接受
- `tests/resolve-with-repairs.test.ts`：报出违规 → 写作方修好 → 解析通过；改不好则在预算用尽后抛错；
  预算为 0 不重写；重写解决不了的失败（文件缺失）不重写
- `tests/pipeline-config.test.ts`：默认全 AI / 单阶段替换 / 键写错被点名 / 覆盖优先级 / `none` 与 `create` 冲突 / 空 `builds` 被拒
- `tests/exam-precheck.test.ts`：原版代码上彩排——自违的 `both-matches` 在重构前中止并带归因；
  考卷通过则继续；辅助材料与 `--inject` 如同真实验证；原版构建失败归为 baseline build；base 与
  HEAD 不一致或 custom prepare 未声明 base 时跳过
- `tests/expectation-compare.test.ts`：`baselineMatched` 的单侧语义——only-baseline、双侧、
  跨侧 `equal`、缺模式各情形
- `tests/feedback-router.test.ts`：六条路由规则；全部失配为考卷自违时停止，混合真实漂移时仍重修；
  预检自违交给出题对话
- `tests/verification-strategies.test.ts`：真编译局部 harness 与共享库消费者，两侧真实运行；
  保持行为可接受、改变实现可拒绝、执行期源码/材料变更和源码漂移可中止，盲测覆盖语义保留

## 8. 设计边界（刻意不做）

- **不做通用阶段注册表**：阶段集合固定（五段），只有"输入从哪来"可换。加一段流程 = 改 core，不靠配置扩展。
- **配置文件不定义函数**：配置文件只描述来源（路径、补丁、分支），函数留在 core 的 `stage-presets.ts`；想自由组合就写 TS 调 `runStageFlow`。
- **`verify` 不禁止替换**：禁不掉（调用方本就能直接操作状态机），所以改为如实记录。
- **不做阶段并行/重排**：顺序即依赖，`buildStageFlow` 只做槽位装配。
