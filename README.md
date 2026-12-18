# X 助手

X 助手是一款在浏览器中运行的 Tampermonkey 用户脚本，可恢复推文浏览量显示、管理关注和白名单、统计双向回复，并按互动情况筛选首页时间线。

> [!WARNING]
> **免责声明**
>
> 本脚本仅修改浏览器端的 X 网页界面和交互，不修改 X 的服务端程序。取关、拉黑、静音等操作会向 X 发送请求，并实际改变账号状态。操作前请核对目标。
>
> **使用本脚本即表示你已阅读、理解并同意本声明。** 使用风险由你自行承担。在适用法律允许的范围内，作者对因使用本脚本造成的账号受限、数据丢失或其他损失不承担任何责任。

**[安装油猴](https://www.tampermonkey.net/?locale=zh_CN)** · **[安装 X 助手](https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/x-assistant.user.js)** · [安装说明](#安装和更新) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/yangtingxiao/x-assistant/issues) · [作者 Shawn Young](https://x.com/yangtingxiao)

## 功能介绍

### 恢复推文浏览量显示

当 X 网页已加载浏览量数据，但推文操作栏没有显示时，脚本会在点赞按钮右侧补上浏览量。悬停可查看完整数字，点击可打开该推文的分析页面。已有浏览量时不会重复显示，页面未提供数据时留空。

![模拟推文的点赞按钮右侧显示浏览量图标和 1.3 万次浏览](docs/images/view-counts.png)

### 关注与互动

| 功能 | 用法 |
| --- | --- |
| 关注管理 | 在自己的「正在关注」页面开始扫描。按回关或蓝 V 状态筛选账号，查看认证标记、粉丝数和首次检测时间，也可导出筛选结果。 |
| 白名单 | 在账号行的「···」菜单中选择「加入白名单」，让后续扫描跳过该账号。在「关注管理」中切换到「白名单」后，点「移出」会保留关注，点「取关」会取消关注并在核验成功后移出名单。 |
| 回复统计 | 在本人主页采集互动记录，按时间范围查看双方的回复次数和最近活跃日期。推文旁也会显示双向回复次数。 |
| 时间线筛选 | 按近期互动、历史回复次数、回复额度或发帖时间筛选首页推文，也可开启「最新优先」。更改设置后刷新 X 首页生效。 |

统计结果受时间范围和页面可见数据影响。遇到 X 限流或页面变化时，扫描或采集结果可能不完整。

## 界面预览

本页截图均使用模拟账号和互动数据。点击图片可查看大图。

| 关注管理 | 回复统计 |
| :---: | :---: |
| ![关注管理浅色界面，展示回关状态、认证标记、粉丝数和账号操作](docs/images/following.png) | ![回复统计深色界面，展示近 24 小时内双方的回复次数和最近活跃日期](docs/images/replies.png) |
| **白名单** | **时间线筛选** |
| ![白名单按粉丝数降序排列，每行可选择移出或取关](docs/images/whitelist.png) | ![时间线设置示例，按回复额度筛选，查看最近 6 小时的帖子并按最新优先排列](docs/images/timeline.png) |

### 怎么看推文里的「新」「单」和回复次数

![两条模拟推文，石榴与海的蓝 V 旁显示「新」，Mori 造物室的蓝 V 旁显示「单」，账号后分别显示 8-3 条和 2-3 条](docs/images/reply-counts.png)

蓝 V 旁的字表示你和推文作者的关注关系。把鼠标移到标记上，也能看到说明。

| 标记 | 含义 |
| :---: | --- |
| **新** | 你还没有关注对方。即使以前互动过，也可能显示「新」。 |
| **单** | 你已关注对方，但对方没有回关你。加入白名单后，该账号不再显示「单」。 |

这两个标记仅用于蓝 V 账号。互相关注、无法确认对应关系或查看自己的推文时，都不会显示。

账号旁的两个数字依次表示「对方回复我」和「我回复对方」的次数。图中的 `8-3 条` 表示石榴与海回复了我 8 次，我回复了对方 3 次。

## 安装和更新

### 油猴是什么？

[Tampermonkey（篡改猴，常称油猴）](https://www.tampermonkey.net/?locale=zh_CN) 是管理用户脚本的浏览器扩展。它负责安装、运行和更新脚本。X 助手是其中一个脚本，打开 X 网页时，油猴会自动运行它，在页面上显示助手面板。

### 第一步　安装油猴

选择当前浏览器对应的官方商店，安装 Tampermonkey。已安装并启用油猴的用户可以直接跳到第二步。

[Chrome 应用商店](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) · [Microsoft Edge 加载项](https://microsoftedge.microsoft.com/addons/detail/iikmkjmpaadaobahmlepeloendndfphd) · [Firefox 附加组件](https://addons.mozilla.org/firefox/addon/tampermonkey/) · [其他浏览器及官网](https://www.tampermonkey.net/?locale=zh_CN)

如果 Chrome 或 Edge 提示缺少运行权限，请在扩展管理页面打开 Tampermonkey 的「详细信息」，开启「允许用户脚本」。找不到该开关时，请查看[油猴官方权限说明](https://www.tampermonkey.net/faq.php?locale=zh_CN&q=Q209)。

### 第二步　安装 X 助手

1. 点击 **[安装 X 助手](https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/x-assistant.user.js)**，在油猴弹出的安装页面核对脚本名称和来源，确认安装。
2. 打开或刷新已登录的 [X 首页](https://x.com/home)。看到「X 助手」面板后，点击「关于」即可查看版本。

### 更新脚本

已安装旧版的用户可通过上方的安装链接更新一次，保留一份启用的脚本即可。开启油猴的脚本更新检查后，它会按设定的间隔读取版本信息，发现新版时从本仓库下载脚本。也可以在油猴管理面板手动检查更新。请保留默认更新地址。

## 数据与隐私

脚本在当前浏览器里保存扫描结果、白名单、互动记录及偏好设置。清除 X 站点数据可能丢失这些记录。脚本会读取当前页面的登录请求信息并向 X 请求数据。提交问题时请隐去账号隐私信息、Cookie 和请求头。

## 发布新版

在 `main` 分支更新 `x-assistant.user.js`，递增脚本头的 `@version`，同时补充 `CHANGELOG.md`。文件名和脚本的 `@name`、`@namespace` 需保持稳定，方便已安装的用户接收更新。

GitHub Actions 会校验脚本语法，提取脚本头生成 `x-assistant.meta.js`，并同步「关于」里的版本号。维护者也可在仓库根目录使用 Node.js 本地生成并检查。

```sh
node scripts/sync-meta.mjs
node scripts/sync-meta.mjs --check
```
