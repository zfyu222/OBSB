# 写入页签和结构引用

- 多页文件每页开头写独立一行的 `mm:page`，`id` 在文件内唯一，`name` 是页签名。每页依次保存根树、关系线和概括子树区。给原有单页新增第二页时，给原页也加页面标记并保留原页内容。
- `mm:node` 放在被引用的主树节点结构行末尾，`mm:summary` 和 `mm:item` 用于概括根与后代。节点 ID 在整份文件内唯一，已有引用继续使用原 ID。关系线两端和概括成员都在本页。跨页嫁接使用文档最后唯一一行 `mm:grafts`，目标位置通过引用显示来源正文。
- 概括可选一个节点，或一组同父、同侧、连续的兄弟节点。`members` 列出这些主树节点的 ID。修改或删除节点前，查出用到该 ID 的概括、关系线及嫁接，只更新受影响的项。移动后若某个引用跨越其允许的页作用域，或概括不再满足成员条件，按用户意图处理这条关联；意图不明确时先说明冲突并保留原结构。
- 保存后逐页核对 ID、页边界和引用方向。检查 `from`、`to`、`members`、`source`、`target` 均指向存在的节点，且嫁接无循环。重开导图时核对概括括号、关系线方向及目标页的虚拟分支。

## 双页示例

第一页的概括覆盖相邻的两个测试节点，关系线从「输入采样」指向「命中反馈」。第二页在「回归用例」下显示「输入采样」。

```md
---
mindmap-plugin: basic
---

<!-- mm:page {"id":"pg-combat","name":"战斗原型"} -->
# 战斗原型

## 手感测试
- 输入采样 <!-- mm:node {"id":"n-input"} -->
- 命中反馈 <!-- mm:node {"id":"n-feedback"} -->

<!-- mm:relations {"version":1,"links":[{"id":"r-input-feedback","from":"n-input","to":"n-feedback"}]} -->

<!-- mm:summaries:start {"version":1} -->
## 概括子树区

### 端到端延迟 <!-- mm:summary {"id":"s-latency","members":["n-input","n-feedback"]} -->
- 记录从输入到反馈的帧数 <!-- mm:item {"id":"s-measure"} -->

<!-- mm:summaries:end -->

<!-- mm:page {"id":"pg-regression","name":"验证计划"} -->
# 验证计划

## 回归用例 <!-- mm:node {"id":"n-regression"} -->

<!-- mm:grafts {"version":1,"links":[{"id":"g-input-regression","source":"n-input","target":"n-regression"}]} -->
```
