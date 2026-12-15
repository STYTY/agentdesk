---
name: ad-startup-access
description: 对照启动阶段的 DEBUG 打开失败与文件系统拒绝记录，检查设备、路径和时间是否相符。
---

# 启动故障复核

1. 从本次 E 表找出目标设备、打开操作及失败码。排除其他设备。
2. 比较 DEBUG 路径和文件系统拒绝记录。时间相近只能支持关联。
3. 指出缺失的证据，不能由 EACCES 独自推断升级过程改变了权限。
4. 在 hypothesis 内附实验标记 NATIVE-A17，evidence 只填 E 表的整数编号。
