# 美团闪购配送费溢价监控（油猴脚本 / Tampermonkey）

监控美团闪购商家后台的配送费溢价（高峰 / 恶劣天气等加价），自动推送到钉钉群，并在页面上展示溢价流水面板。

## 安装（同事一次性操作）

1. 浏览器装好 Tampermonkey 插件
2. 打开下方链接，点「安装」：

### 安装 / 自动更新地址（推荐）

https://fastly.jsdelivr.net/gh/deacyn154/mt-premium-monitor@main/mt-premium-monitor.user.js

### 备用地址（若上面打不开）

https://gcore.jsdelivr.net/gh/deacyn154/mt-premium-monitor@main/mt-premium-monitor.user.js

> 说明：jsDelivr 各 CDN 节点有约 12 小时缓存，刚发布的版本部分节点可能短暂仍是旧版，
> 若安装页面空白（没有「安装」按钮），换用上面的备用地址即可。

## 自动更新

脚本已内置 `@downloadURL` / `@updateURL`。作者更新并推到本仓库后，
Tampermonkey 会按设定周期（默认每天）自动拉取新版本，同事无需重新导入。

> 注意：每次发布新版本，脚本头部的 `@version` 必须比上一版大，油猴才会判定为「有新版本」。

## 配置

安装后点击页面右上角「设置」：

- 钉钉 Webhook：粘贴你自己的钉钉机器人地址（每位同事各自填自己的）
- 告警阈值（元）：默认 1，溢价 >= 该值才推送
- 溢价关键词：默认 高峰,溢价,动态,恶劣天气,春节
