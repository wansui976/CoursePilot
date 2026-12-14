# course-ai-dark — Course AI 的外部暗色模式

一个**不改动 Course AI 本体**的暗色模式实现。它以 Windows 启动器 + CDP 注入器 + 用户脚本的形式工作：接管桌面快捷方式，先拉起应用，再向 WebView2 页面注入一段脚本完成暗色渲染与模式控制。Course AI 自身的代码、安装目录和配置文件都不需要修改，卸载后完全还原。

> 这是社区贡献的第三方工具，不是 Course AI 的内置功能。它面向 Windows 桌面端，且依赖本机安装路径，欢迎按自己的环境调整。

## 功能

- 三种画面模式：纸（paper）、反色（invert）、关（off），在「设置 → 外观 → 视频暗色」里切换，也可以在右侧托盘菜单里切。
- 白底视频/讲义用「保色度反相亮度」处理：paper 模式下视频优先走 WebGL 覆盖层（单个 fragment shader，GPU 占用接近关闭状态），WebGL 不可用或跨域受限时回退到同公式的 SVG 滤镜。解决应用暗色主题管不到播放器画面的问题。
- 三档画面模式统一在「设置 → 外观 → 视频暗色」，视频目标在 paper 模式下只保留一个 canvas 覆盖层，不把 SVG 滤镜挂在 `<video>` 上。
- 浅色/深色/跟随应用的小太阳开关，底色与主题同步；应用是权威主题来源，脚本不抢 `data-theme`。
- 语言跟随（中文/英文），锚点晚到时保留已挂载的分组，切换不闪断。
- 开机/重启保持，单实例保护，完整安装/卸载脚本与可回滚备份。

## 目录结构

```
tools/course-ai-dark/
  src/cai-dark.js          注入脚本（滤镜引擎 + 设置面板 + 托盘入口）
  src/injector/*.cs        CDP 注入器（连接 DevTools、注入脚本）
  src/launcher/*.cs        启动器（进程监督、系统托盘、--tray-probe）
  install-dark.ps1         安装器（改快捷方式指向启动器，写 manifest）
  uninstall-dark.ps1       卸载器（按 manifest 还原快捷方式并清理）
  docs/                    机制、注入器、启动器与验收报告
  tools/                   本地仿真与探针辅助脚本
  NOTES.md                 团队侦察笔记（含插件侧解析结论）
```

## 构建

只需要 Windows 自带的 .NET Framework 4.x 编译器，无 SDK / node / python 依赖。

```bat
cd src\injector && build.cmd      :: -> bin\cai-dark-inject.exe
cd src\launcher && build.cmd      :: -> bin\cai-dark-launch.exe
```

两个 `build.cmd` 刻意保持纯 ASCII（cmd.exe 按 OEM 936 读取 .cmd，UTF-8 中文注释会被打乱并可能切断 csc 参数行）。

## 安装

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install-dark.ps1 -Force -StopApp
```

安装器会备份原快捷方式及其完整元数据，把桌面和开始菜单的 `course-ai.lnk` 重指向启动器，部署文件到 `%LOCALAPPDATA%\cai-dark\`（自包含），并写好卸载用的 manifest。**它绝不修改 Course AI 安装目录下的任何文件，也不删原快捷方式、不改注册表。** `-WhatIfOnly` 可以只预览计划。

`install-dark.ps1` 顶部有几处本机路径常量（`AppExe`、`DesktopLnk`、`StartLnk` 等），首次使用请按自己的安装位置调整。

卸载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-dark.ps1
```

## 检查

仓库内提供了四个无需真实应用的仿真回归（`_probe/`，未随本 PR 提交，可按需索取）：外观面板仿真 55/55、DOM 仿真 52/52、重载仿真 23/23、偏好仿真通过。真机验收覆盖：安装器端到端、桌面/开始菜单快捷方式、FOUC 首帧底色、托盘 `--tray-probe`、三种模式切换、小太阳来回切、底色随主题、重启保持。

## 致谢

暗色滤镜的原理与参数来自 B 站 UP 主 **渚月_NagiLune** 做的 Edge 插件 BiliFocus。本项目是在解析其公开作品后，把「保色度反相亮度」的 SVG 滤镜思路移植到 Course AI 上的独立实现，特此感谢原作者。

原作品视频：https://www.bilibili.com/video/BV1SDCTzYEo8/

## 许可

随 Course AI 仓库以 MIT 提供。BiliFocus 原作品的权利归其作者所有；这里只借鉴了实现思路，未复制其源码、文案或素材。
