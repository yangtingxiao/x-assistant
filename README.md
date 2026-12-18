# X 助手

在 X 页面上管理关注、查看互动记录和筛选时间线的 Tampermonkey 用户脚本。

**[安装 X 助手](https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/x-assistant.user.js)** · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/yangtingxiao/x-assistant/issues) · [作者 Shawn Young](https://x.com/yangtingxiao)

## 界面预览

以下截图使用模拟账号和互动数据。点击图片可查看大图。

| 关注管理 | 回复统计 |
| :---: | :---: |
| ![关注管理浅色界面，展示回关状态、认证标记、粉丝数和账号操作](docs/images/following.png) | ![回复统计深色界面，展示近 24 小时内双方的回复次数和最近活跃日期](docs/images/replies.png) |
| **白名单** | **时间线筛选** |
| ![白名单按粉丝数降序排列，每行可选择移出或取关](docs/images/whitelist.png) | ![时间线设置示例，按回复额度筛选，查看最近 6 小时的帖子并按最新优先排列](docs/images/timeline.png) |

### 怎么看帖子旁的回复次数

账号旁的两个数字依次表示「对方回复我」和「我回复对方」的次数。图中的 `8-3 条` 表示石榴与海回复了我 8 次，我回复了对方 3 次。

![两条模拟帖子，账号旁分别显示蓝色的 8-3 条和红色的 2-3 条](docs/images/reply-counts.png)

## 安装和更新

1. 在浏览器中安装 [Tampermonkey](https://www.tampermonkey.net/)，按扩展提示启用用户脚本。
2. 点击上方的「安装 X 助手」，核对脚本来源后确认安装。已安装旧版的用户可通过同一链接更新一次，保留一份启用的脚本即可。
3. 刷新已登录的 [X 页面](https://x.com/home)。打开「关于」可以查看脚本版本。

开启 Tampermonkey 的脚本更新检查后，它会按设定的间隔读取版本信息，发现新版时从本仓库下载脚本。也可以在 Tampermonkey 管理面板手动检查更新。请保留默认更新地址。

## 使用

- **关注管理**　打开自己的「正在关注」页面并开始扫描。可按回关状态和蓝 V 状态筛选账号，查看粉丝数及首次检测时间，或导出筛选结果。
- **白名单**　在账号行的更多菜单中选择「加入白名单」。在关注管理里切换到「白名单」即可查看。点「移出」会保留关注，点「取关」会实际取消关注，核验成功后移出名单。
- **回复统计**　在本人主页采集互动记录。统计受时间范围、可见数据和采集条件影响。
- **时间线**　按互动记录和回复额度调整筛选条件。遇到 X 限流或页面变化时，扫描或采集可能暂时不完整。

## 数据和账号操作

脚本在当前浏览器里保存扫描结果、白名单、互动记录及偏好设置。清除 X 站点数据可能丢失这些记录。脚本会读取当前页面的登录请求信息并向 X 请求数据。取关、拉黑和静音会改变实际账号状态，操作前请核对目标。提交问题时请隐去账号隐私信息、Cookie 和请求头。

## 发布新版

在 `main` 分支更新 `x-assistant.user.js`，递增脚本头的 `@version`，同时补充 `CHANGELOG.md`。文件名和脚本的 `@name`、`@namespace` 需保持稳定，方便已安装的用户接收更新。

GitHub Actions 会校验脚本语法，提取脚本头生成 `x-assistant.meta.js`，并同步「关于」里的版本号。维护者也可在仓库根目录使用 Node.js 本地生成并检查。

```sh
node scripts/sync-meta.mjs
node scripts/sync-meta.mjs --check
```
