# 模块4：阅卷和二评结果读取（真站验证通过 2026-12-10）

从 AI阅卷工作台 抽取的独立结果读取脚本，不依赖软件、只读数据目录。

## 用法

```
# 一评结果（offline/pK/result.jsonl，追加式）
node read-results.mjs first <数据目录> [--lane K] [--since N] [--json]

# 二评结果（wbproxy-recheck/lane-K/result.json，整批）
node read-results.mjs second <数据目录> [--json]
```

数据目录例：`<DATA_DIR>/.data/.ai-grading-workbench`

## 关键口径（照搬软件，别改）

- **一评**：JSONL 追加式，`--since N` 只读游标N之后的新行（防重放）；同一卷多条以最后一条为准；`kind:'reason'` 是理由后补行（score=null），不覆盖分数行
- **二评**：result.json 的 `createdAt` 必须与 batch.json 完全一致，否则是上一批旧结果、**整路一条不读**（防旧批重放）
- 难卷：`score=null` 或 `decidable=false` 保留 null，不当0分

## 真站验证结果

- 一评 p1：606条（317有分/289难卷），有分均分1.67 ✓
- 二评 lane-3：222条（218有分/4难卷），second=true 正确识别、有分均分1.91 ✓
