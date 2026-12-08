# 变更记录

## v0.2.3 · 2026-12-08 · 登录态弹幕连不上

`getDanmuInfo` 不再返回 `data.uid`，认证包退回 `uid: 0`，跟 SESSDATA 换来的 token 对不上，登录后连接刚建就被剪断。改成从 cookie 的 `DedeUserID` 取 uid；自检也收紧了判定，认证后 3 秒内被剪算失败，不再误报通过。
