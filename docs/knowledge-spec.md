# 双列知识与检索增强

使用 Python 3.10+。原件留在现场。输入为 UTF-8 CSV、JSONL 或标准 XLSX 的 xl/worksheets/sheet1.xml，首行表头，公式先转值，复杂工作簿建议先导出 CSV。缺现象、缺原因、重复 ID、忽略空白与大小写后的重复组合会跳过。一个现象可保留多种原因。生成的 id、symptom、conclusion 可带 category。输出路径必须未占用。

~~~powershell
$ws=(Invoke-RestMethod http://127.0.0.1:8021/api/config).workspace
python scripts/prepare_site.py convert "$ws/知识.xlsx" "$ws/cases-v1.jsonl" --symptom 现象描述 --cause 原因
python scripts/prepare_site.py install "$ws" knowledge "$ws/cases-v1.jsonl"
python scripts/prepare_site.py install "$ws" knowledge "$ws/cases-v1.jsonl" --apply
~~~

核对 accepted、skipped、skippedRecords。序号从第一条数据起算。默认文件为工作区 history.jsonl。使用自定义路径时安装工具会拒绝覆盖。选「仅观察」并重建索引，核对已加载数量，再搜索熟悉的现象。审核通过的增量案例也会计入。关闭模式卸载索引，观察模式记录召回 ID，参与诊断模式才向诊断提供历史候选。

索引使用词项倒排、IDF 余弦和实体信号，可配 synonyms。可选 vectors.json 格式如 {"断开":[1,0],"通信":[1,0],"磁盘":[0,1]}，同维有限数字，2 到 2048 维。用 install 的 vectors 类别导入。引擎对命中词向量取均值并归一化。示例只用于测试接口，未随包提供业务语义模型。分数不代表概率，短现象之间可能无法区分。先用检索查看前十候选，再以现场证据证实或排除。

人工在详情填写真实原因，提交后在知识库审核。待审核不会进入检索，通过后加入本地索引，撤下后移除。复核记录在当前工作区 SQLite 中，替换基础文件不会自动删除。这里的持续优化来自经过审核的新样本、同义词和规则对照实验，未自动训练或替换模型。
