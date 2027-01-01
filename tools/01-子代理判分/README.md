# 模块1：子代理判分——只读指令 + 输出结果（真站验证通过 2026-12-10）

从 AI阅卷工作台 抽取。子代理**只做两件事**：读本路任务清单（含评分标准）、看图判分后写结果。不碰网站、不登录、不提交分数。

## A. read-batch.mjs —— 读指令

```
node read-batch.mjs <batch.json路径> [--pending] [--json]
```
- 一评清单：`offline/pK/batch.json`（channel=grade-static，items含 no/image/points/maxScore）
- 二评清单：`wbproxy-recheck/lane-K/batch.json`（second=true）
- `--pending` 跳过已判卷（读同目录 result.jsonl 有分数的行）
- 输出：本路卷清单 + rubric 评分标准全文 + rules 口径卡（老师确认过的判例），图片路径自动补全为绝对路径

**真站验证**：p1 batch 129份、已判108、待判17、rubric/rules正确读出 ✓

## B. append-result.mjs —— 写结果

```
node append-result.mjs <result.jsonl> score  '{"no":"卷号","score":3,"why":"...","points":[...]}'
node append-result.mjs <result.jsonl> reason '{"no":"卷号","why":"...","points":[...]}'
node append-result.mjs <result.jsonl> batch   # 从stdin逐行读JSON批量写
```

**关键口径（老师定，别改）**：
1. 判完一份**立刻 append 分数行**，别攒、别整体重写（软件看到分数就马上回评）
2. 理由整理好后**后补一行 `kind:'reason'`**（不带score），不覆盖分数行
3. 同一卷改口才写第二条分数行（最后一条为准）
4. 判不了：`decidable:false, score:null, doubt:"原因"`

**真站验证**：分数行+理由行格式正确、reason行不覆盖分数 ✓

## 子代理完整流程
1. `node read-batch.mjs .../p1/batch.json --pending` 读本路待判卷+评分标准
2. 逐份打开 image 看图，按 rubric + rules 判分
3. `node append-result.mjs .../p1/result.jsonl score '{...}'` 立刻写分
4. 理由整理好后 `... reason '{...}'` 补理由
5. 写完本路全部，结束（无需派活核/wake/relay/换班）

## 子代理真卷验证（2026-12-10 19:45）

派真子代理用这两个脚本跑了3份真卷（禁止看答案文件），结果：
- **分数 3/3/4，与软件现有结果完全一致** ✓
- 输出格式与软件现有 result.jsonl 一模一样：分数行 `{at,no,decidable,score,judgeMs}` + 理由行 `{at,no,kind:reason,why,points}` ✓
- 验证中发现并修复：脚本 score 模式原先把 why/points 合并进分数行，已改成严格分两行（老师定的"分数先行、理由后补"口径）

子代理完整流程按上面"子代理完整流程"5步走即可，无需任何额外机制。
