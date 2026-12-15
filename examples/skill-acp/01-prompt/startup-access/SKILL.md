---
name: 启动配置读取检查
description: 诊断启动阶段的文件访问异常
matches: 启动停滞, EACCES, open failed
---

## steps

- permission | 配置访问被拒 | high | 文件系统记录访问被拒 | EACCES
- open-error | 打开失败 | medium | DEBUG 记录打开失败 | open failed rc=13

## prompt

核对同一设备的 DEBUG 和文件系统记录。先查打开失败与 EACCES 是否指向同一路径，再列出反证。不要仅凭错误码认定升级导致权限变化。
