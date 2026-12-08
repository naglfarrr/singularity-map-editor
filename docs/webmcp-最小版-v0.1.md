# WebMCP 最小版 v0.1

只做主持端的可行性验证：页面注册 5 个工具，让浏览器里的 AI Agent 直接读地图、改物件。

## 已实现

| 工具 | 类型 | 作用 |
|---|---|---|
| `editor.get_state` | 只读 | 当前世界、模式、活动地图、选区、是否能编辑 |
| `map.list` | 只读 | 列出全部地图的 id、名称、楼层、尺寸和数量 |
| `map.get_summary` | 只读 | 读一张地图的房间、物件摘要、棋子位置，支持 `objectLimit` |
| `object.get` | 只读 | 读一件物件的完整编辑字段，返回 `rev` |
| `object.update` | 写 | 改名称、位置、状态、高度、颜色、备注；必须带 `expectedRev` |

写工具的限制：

- 只在主持端可用；
- 试玩中不可用；
- 只在编辑模式或解锁后可编辑时可用；
- 必须带读取时拿到的 `expectedRev`，主持人的新改动不会被静默覆盖；
- 一次调用走一次 `update()`，所以只占一步撤销；
- 状态改动复用 `objectStateError()`，位置不能超出地图；
- 不返回 `lock.code` 和 `secrets`。

## 本地验证

1. 用 Chromium 系浏览器打开 `about:flags`，搜索 **WebMCP for testing**，启用后重启浏览器。
2. 起主持端：

   ```bash
   npm run dev:host
   ```

   打开 `http://127.0.0.1:5178`（localhost 也算 secure context）。

3. 打开 DevTools Console，确认有：

   ```text
   [webmcp] 5/5 个工具已注册
   ```

   也可以手动检查：

   ```js
   window.__tsWebMCP.tools
   await window.__tsWebMCP.context.getTools()
   ```

4. 用浏览器里的 Agent 试：

   - “列出这个工程的地图。”
   - “读一下《书房》这张图的摘要，告诉我物件都有哪些。”
   - “把书房里叫『木桌』的物件移到 5, 7，先读 rev 再改。”
   - “把它的备注改成『AI 测试：已移动』。”

   改完看顶栏的撤销按钮：应该只回退一步。

## 公网验证

当前公网主持端是 `app.game...`。要验证 WebMCP：

- 站点必须是 HTTPS（已经是）；
- Chrome 149 起需要该 origin 的 Origin Trial token，或测试设备开 flag；
- Edge 走对应的 Origin Trial / 测试开关；
- 玩家端 `play.game...` 不注册工具；
- 单文件 `file://` 版本不是 secure context，WebMCP 会自动关闭。

## 还没做

- 批量事务 `batch.apply`、放置/删除物件、房间/组合模板/流程图工具；
- 工具调用审计、调用频率限制；
- 破坏性操作的 dry-run + 二次确认；
- 外部 MCP 客户端的远程桥接。

## 代码位置

```text
src/webmcp/
  registry.ts   注册、feature detect、AbortSignal、waitForToolsUntil
  tools.ts      5 个工具的定义和实现
  schemas.ts    输入校验
  types.ts      最小 WebMCP 类型
```

入口在 `src/main.tsx`：主持端渲染后调用 `installWebMCP()`；玩家端独立入口 `src/player-main.tsx` 不加载它。
