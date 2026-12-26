import { runtimeCopyCore } from "./runtime-copy-core";
import { runtimeCopyMedia } from "./runtime-copy-media";
import { runtimeCopyMemory } from "./runtime-copy-memory";
import { runtimeCopyServers } from "./runtime-copy-servers";
import { runtimeCopyAutomation } from "./runtime-copy-automation";
import { runtimeCopyTeam } from "./runtime-copy-team";
import { subagentCopy } from "./subagent-copy";
export const runtimeCopy = {
  ...runtimeCopyCore, ...runtimeCopyMedia, ...runtimeCopyMemory, ...runtimeCopyServers, ...runtimeCopyAutomation, ...runtimeCopyTeam, ...subagentCopy,
  "background-shell.title": { en: "Background command", "zh-CN": "后台命令" },
  "peer.stopped": { en: "The user stopped this work before it finished.", "zh-CN": "用户中途停止了这项任务，没有做完。" },
  "peer.failed": { en: "This work failed before it finished: {error}", "zh-CN": "这项任务执行失败，没有做完：{error}" },
  "peer.no_answer": { en: "The turn ended without a written answer.", "zh-CN": "这一轮已结束，但没有给出文字结论。" },
  "peer.unconfirmed": { en: "The discussion with {titles} is not confirmed by both sides yet; continuing it.", "zh-CN": "和「{titles}」的讨论还没有双方确认，继续讨论。" },
  "workspace.chats": { en: "Chats", "zh-CN": "会话" },
  "localLlm.space": { en: "Not enough disk space for this model.", "zh-CN": "磁盘空间不足，无法下载该模型。" },
  "localLlm.integrity": { en: "Model checksum failed. Please download it again.", "zh-CN": "模型文件校验失败，请重新下载。" },
  "localLlm.incomplete": { en: "Download interrupted. Retry to resume.", "zh-CN": "模型下载中断，重试可续传。" },
  "localLlm.busy": { en: "The local model is busy. Wait for it to finish or cancel the current task.", "zh-CN": "本地模型正在使用，请等待完成或取消当前任务。" },
  "localLlm.missing": { en: "Download this model in Local deployment first.", "zh-CN": "请先在「本地部署」中下载该模型。" },
  "localLlm.start": { en: "Could not start the local model: {detail}", "zh-CN": "本地模型启动失败：{detail}" },
  "background-shell.exited": { en: "Finished with exit code {code} after {seconds}s", "zh-CN": "已结束，退出码 {code}，用时 {seconds} 秒" },
  "background-shell.quiet": { en: "Still running with no new output for {seconds}s; checking it", "zh-CN": "仍在运行，已 {seconds} 秒没有新输出，正在检查" },
  "background-shell.ended": { en: "Ended without an exit code after {seconds}s", "zh-CN": "未正常结束，用时 {seconds} 秒" },
  "skills.builtin.reserved": { en: "{name} is a built-in skill. Use its switch and update button to manage it.", "zh-CN": "{name} 是内置技能，请通过开关和更新按钮管理，不能重复安装或覆盖。" },
  "skills.builtin.unknown": { en: "Unknown built-in skill", "zh-CN": "未知的内置技能" },
  "skills.builtin.unavailable": { en: "Built-in skill preferences are unavailable", "zh-CN": "内置技能配置不可用" },
  "skills.builtin.invalid": { en: "Invalid built-in skill installation", "zh-CN": "内置技能文件格式无效" },
  "skills.builtin.nameChanged": { en: "The upstream skill name changed; the current version was preserved.", "zh-CN": "上游技能名称已改变，已保留当前版本。" },
  "skills.builtin.missingLicense": { en: "The upstream skill is missing its license; the current version was preserved.", "zh-CN": "上游技能缺少许可证，已保留当前版本。" },
  "skills.dependencies.noInstaller": { en: "The skill does not declare how to install {bins}.", "zh-CN": "技能没有声明如何安装 {bins}。" },
  "skills.dependencies.noManager": { en: "Installing {bins} needs {manager}, which is not installed.", "zh-CN": "安装 {bins} 需要 {manager}，但本机没有安装。" },
  "skills.dependencies.stillMissing": { en: "`{command}` finished, but {bins} is still not found.", "zh-CN": "`{command}` 已执行完，但仍找不到 {bins}。" },
} as const;
